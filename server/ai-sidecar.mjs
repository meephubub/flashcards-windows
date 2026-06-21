import { createServer } from "node:http";
import { ensureDataDir, loadLocalEnv } from "./env.mjs";
import {
  handlePlateAiCommand,
  pipeWebResponse,
} from "./plate-ai-command.mjs";
import {
  ensureLitertServer,
  getLitertHealth,
  getLitertModelId,
  stopLitertServer,
} from "./litert-runtime.mjs";
import { Logtail } from "@logtail/node";

loadLocalEnv();

const PORT = Number(process.env.AI_SIDECAR_PORT || 8788);
const MODEL = getLitertModelId();
const sidecarStartedAt = Date.now();

const logger = new Logtail(
  process.env.VITE_BETTERSTACK_SOURCE_TOKEN || "fallback-token",
);

console.log("[ai-sidecar] Starting local LiteRT-LM backend...");
const litertStart = await ensureLitertServer();
if (!litertStart.ok) {
  console.warn(
    "[ai-sidecar] LiteRT-LM is not ready yet:",
    litertStart.error ?? "unknown error",
  );
} else {
  console.log(
    `[ai-sidecar] LiteRT-LM ready (${litertStart.alreadyRunning ? "external" : "spawned"})`,
  );
}

const DEFAULT_THREAD_ID = "flashcards-default-thread";
const DEFAULT_RESOURCE_ID = "flashcards-local-user";

const dataDir = ensureDataDir();
const { runStudyAgent } = await import("./agent-runner.mjs");

const server = createServer(async (request, response) => {
  setCorsHeaders(response);

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  const parsedUrl = new URL(
    request.url,
    `http://${request.headers.host || "localhost"}`,
  );
  const pathname = parsedUrl.pathname;

  if (pathname === "/health") {
    const litert = await getLitertHealth();
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        ok: litert.ok,
        backend: "litert-lm",
        model: MODEL,
        port: PORT,
        uptimeMs: Date.now() - sidecarStartedAt,
        memory: true,
        litert,
      }),
    );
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
    const litert = await getLitertHealth();
    if (!litert.ok) {
      response.writeHead(503, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          error:
            "LiteRT-LM is not ready. Install litert-lm and ensure the 2B model is imported.",
          litert,
        }),
      );
      return;
    }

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

    try {
      const result = await runStudyAgent({
        dataDir,
        modelId: MODEL,
        threadId: String(body.threadId || DEFAULT_THREAD_ID),
        context: body.context,
        prompt,
      });

      response.write(result.text);
      response.end();
    } catch (error) {
      console.error("[ai-sidecar] Agent generation error:", error);
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "application/json" });
      }
      response.end(JSON.stringify({ error: formatError(error) }));
    }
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
    `[ai-sidecar] Local study agent listening on http://127.0.0.1:${PORT}`,
  );
});

process.on("SIGINT", () => {
  stopLitertServer();
  server.close(() => process.exit(0));
});

process.on("SIGTERM", () => {
  stopLitertServer();
  server.close(() => process.exit(0));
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
