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
import { embedText, warmupEmbedPipeline } from "./embed.mjs";
import {
  upsertEmbedding,
  searchEmbeddings,
} from "./vector-search.mjs";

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

// Start warming up the BGE embedding model in the background.
// It caches to disk after first download so subsequent starts are fast.
warmupEmbedPipeline();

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

  // ── Vector / embedding routes ─────────────────────────────────────────

  // POST /ai/embed — return a 768-dim embedding for one text string
  if (request.method === "POST" && pathname === "/ai/embed") {
    try {
      const body = await readJsonBody(request);
      const text = String(body.text || "").trim();
      if (!text) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "text is required" }));
        return;
      }
      const embedding = await embedText(text);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ embedding }));
    } catch (err) {
      console.error("[ai-sidecar] /ai/embed", err);
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "application/json" });
      }
      response.end(JSON.stringify({ error: formatError(err) }));
    }
    return;
  }

  // POST /ai/search — semantic search for a user
  if (request.method === "POST" && pathname === "/ai/search") {
    try {
      const body = await readJsonBody(request);
      const { userId, query, limit = 10, threshold = 0.45 } = body;
      if (!userId || !query) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({ error: "userId and query are required" }),
        );
        return;
      }
      const queryEmbedding = await embedText(String(query));
      const results = await searchEmbeddings({
        userId,
        queryEmbedding,
        limit: Number(limit),
        threshold: Number(threshold),
      });
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ results }));
    } catch (err) {
      console.error("[ai-sidecar] /ai/search", err);
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "application/json" });
      }
      response.end(JSON.stringify({ error: formatError(err) }));
    }
    return;
  }

  // POST /ai/index — embed and upsert a single item
  if (request.method === "POST" && pathname === "/ai/index") {
    try {
      const body = await readJsonBody(request);
      const { userId, sourceType, sourceId, content } = body;
      if (!userId || !sourceType || !sourceId || !content) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            error: "userId, sourceType, sourceId, content are required",
          }),
        );
        return;
      }
      const embedding = await embedText(String(content));
      await upsertEmbedding({
        userId,
        sourceType,
        sourceId: String(sourceId),
        content: String(content),
        embedding,
      });
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    } catch (err) {
      console.error("[ai-sidecar] /ai/index", err);
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "application/json" });
      }
      response.end(JSON.stringify({ error: formatError(err) }));
    }
    return;
  }

  // POST /ai/index/all — bulk embed + upsert with NDJSON progress streaming
  if (request.method === "POST" && pathname === "/ai/index/all") {
    try {
      const body = await readJsonBody(request);
      const { userId, items } = body;
      if (!userId || !Array.isArray(items) || items.length === 0) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({ error: "userId and items[] are required" }),
        );
        return;
      }

      response.writeHead(200, {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      });

      let done = 0;
      const total = items.length;

      for (const item of items) {
        const { sourceType, sourceId, content } = item;
        try {
          const embedding = await embedText(String(content || ""));
          await upsertEmbedding({
            userId,
            sourceType,
            sourceId: String(sourceId),
            content: String(content),
            embedding,
          });
          done++;
          response.write(
            JSON.stringify({ done, total, sourceType, sourceId }) + "\n",
          );
        } catch (itemErr) {
          response.write(
            JSON.stringify({
              done,
              total,
              sourceType,
              sourceId,
              error: formatError(itemErr),
            }) + "\n",
          );
        }
      }

      response.write(JSON.stringify({ done: total, total, finished: true }) + "\n");
      response.end();
    } catch (err) {
      console.error("[ai-sidecar] /ai/index/all", err);
      if (!response.headersSent) {
        response.writeHead(500, { "Content-Type": "application/json" });
      }
      response.end(JSON.stringify({ error: formatError(err) }));
    }
    return;
  }

  // ─────────────────────────────────────────────────────────────────────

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
