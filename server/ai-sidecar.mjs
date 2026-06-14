import { createServer } from "node:http";
// Note: createStudyAgent will be dynamically imported after env setup
import { formatWorkspaceContext } from "./mastra/context.mjs";
import { ensureDataDir, loadLocalEnv } from "./mastra/env.mjs";
import {
  handlePlateAiCommand,
  pipeWebResponse,
} from "./plate-ai-command.mjs";
import { Logtail } from "@logtail/node";

loadLocalEnv();

// Debug log for key presence
console.log("[ai-sidecar] Groq API key set:", !!process.env.GROQ_API_KEY);

const PORT = Number(process.env.AI_SIDECAR_PORT || 8788);
const MODEL = process.env.GROQ_MODEL || "llama-3.1-8b-instant";
if (
  !process.env.GROQ_API_KEY &&
  !process.env.GROQ_KEY &&
  !process.env.VITE_GROQ_KEY
) {
  console.error(
    "[ai-sidecar] Error: No Groq API key found in environment variables.",
  );
  process.exit(1);
}
const logger = new Logtail(
  process.env.VITE_BETTERSTACK_SOURCE_TOKEN || "fallback-token",
);
console.log("[ai-sidecar] Groq API key set:", !!process.env.GROQ_API_KEY);
const DEFAULT_THREAD_ID = "flashcards-default-thread";
const DEFAULT_RESOURCE_ID = "flashcards-local-user";

const dataDir = ensureDataDir();
const { createStudyAgent } = await import("./mastra/agent.mjs");
const { studyAgent } = createStudyAgent({ dataDir, modelId: MODEL });

const server = createServer(async (request, response) => {
  setCorsHeaders(response);

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  // Parse URL for pathname and search params
  const parsedUrl = new URL(
    request.url,
    `http://${request.headers.host || "localhost"}`,
  );
  const pathname = parsedUrl.pathname;

  if (pathname === "/health") {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ ok: true, model: MODEL, memory: true }));
    return;
  }

  if (request.method === "POST" && pathname === "/ai/command") {
    try {
      const body = await readJsonBody(request);
      const streamResponse = await handlePlateAiCommand(body);
      await pipeWebResponse(streamResponse, response);
    } catch (error) {
      console.error("[ai-sidecar] /ai/command", error);
      logger.error(
        `AI command error: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "application/json" });
      }
      response.end(JSON.stringify({ error: formatError(error) }));
    }
    return;
  }

  if (request.method !== "POST" || pathname !== "/ai") {
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "Not found" }));
    return;
  }

  try {
    const body = await readJsonBody(request);
    const prompt = String(body.prompt || "").trim();

    if (!prompt) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Prompt is required." }));
      return;
    }

    response.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });

    const contextBlock = formatWorkspaceContext(body.context);
    let streamError;
    let wroteAnyChunk = false;
    const stream = await studyAgent.stream(
      `${contextBlock}\n\nUser request:\n${prompt}`,
      {
        threadId: String(body.threadId || DEFAULT_THREAD_ID),
        resourceId: String(body.resourceId || DEFAULT_RESOURCE_ID),
        onError: ({ error }) => {
          streamError = error;
        },
      },
    );

    for await (const chunk of stream.textStream) {
      wroteAnyChunk = true;
      response.write(chunk);
    }

    if (streamError && !wroteAnyChunk) {
      response.write(`Error: ${formatError(streamError)}`);
    }

    response.end();
  } catch (error) {
    console.error("[ai-sidecar]", error);
    logger.error(
      `AI sidecar error: ${error instanceof Error ? error.message : String(error)}`,
    );
    if (!response.headersSent) {
      response.writeHead(500, { "Content-Type": "application/json" });
    }
    response.end(JSON.stringify({ error: formatError(error) }));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(
    `[ai-sidecar] Mastra agent listening on http://127.0.0.1:${PORT}`,
  );
});

function setCorsHeaders(response) {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS, GET");
  response.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Requested-With",
  );
}

function readJsonBody(request) {
  return new Promise((resolveBody, reject) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 250_000) {
        request.destroy();
        reject(new Error("Request body is too large."));
      }
    });
    request.on("end", () => {
      try {
        resolveBody(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    request.on("error", reject);
  });
}

function formatError(error) {
  if (error instanceof Error) return error.message;

  if (error && typeof error === "object" && "message" in error) {
    return String(error.message);
  }

  return String(error);
}
