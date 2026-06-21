import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const LITERT_PORT = Number(process.env.LITERT_PORT || 9379);
const LITERT_HOST = process.env.LITERT_HOST || "127.0.0.1";
const LITERT_URL = `http://${LITERT_HOST}:${LITERT_PORT}`;
const LITERT_MODEL_ID = process.env.LITERT_MODEL_ID || "gemma4-e2b,cpu";
const LITERT_CLI = process.env.LITERT_CLI || "litert-lm";
const LITERT_HF_REPO =
  process.env.LITERT_HF_REPO ||
  "litert-community/gemma-4-E2B-it-litert-lm";
const LITERT_MODEL_FILE =
  process.env.LITERT_MODEL_FILE || "gemma-4-E2B-it.litertlm";
const LITERT_MODEL_PATH =
  process.env.LITERT_MODEL_PATH || join(__dirname, "gemma-4-E2B-it.litertlm");
const LITERT_REGISTRY_NAME =
  process.env.LITERT_REGISTRY_NAME || "gemma4-e2b";

/** @type {import("node:child_process").ChildProcess | null} */
let litertProcess = null;
let startedAt = null;
let importAttempted = false;
let lastSpawnError = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function probeLitertServer() {
  try {
    const response = await fetch(`${LITERT_URL}/v1/models`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) return null;
    return response.json();
  } catch {
    return null;
  }
}

async function runLitertCli(args, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(LITERT_CLI, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      shell: process.platform === "win32",
    });

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`litert-lm ${args.join(" ")} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      reject(
        new Error(
          `litert-lm ${args.join(" ")} exited with code ${code}: ${stderr || stdout}`,
        ),
      );
    });
  });
}

async function ensureModelRegistered(modelsPayload) {
  const modelIds = modelsPayload?.data?.map((entry) => entry.id) ?? [];
  if (modelIds.includes(LITERT_REGISTRY_NAME)) {
    return { imported: false, modelIds };
  }

  if (importAttempted) {
    return { imported: false, modelIds, warning: "Model import already attempted." };
  }

  importAttempted = true;

  // Check if local model file exists
  const localModelExists = existsSync(LITERT_MODEL_PATH);
  
  if (localModelExists) {
    console.log(
      `[litert] Importing ${LITERT_MODEL_FILE} from local path ${LITERT_MODEL_PATH} as ${LITERT_REGISTRY_NAME}...`,
    );

    try {
      await runLitertCli(
        [
          "import",
          LITERT_MODEL_PATH,
          LITERT_REGISTRY_NAME,
        ],
        600_000,
      );
      return { imported: true, modelIds: [LITERT_REGISTRY_NAME] };
    } catch (error) {
      console.warn("[litert] Local model import failed:", error);
      return {
        imported: false,
        modelIds,
        warning: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // Fall back to HuggingFace download if local file doesn't exist
  console.log(
    `[litert] Local model not found at ${LITERT_MODEL_PATH}. Importing ${LITERT_MODEL_FILE} from ${LITERT_HF_REPO} as ${LITERT_REGISTRY_NAME}...`,
  );

  try {
    await runLitertCli(
      [
        "import",
        `--from-huggingface-repo=${LITERT_HF_REPO}`,
        LITERT_MODEL_FILE,
        LITERT_REGISTRY_NAME,
      ],
      600_000,
    );
    return { imported: true, modelIds: [LITERT_REGISTRY_NAME] };
  } catch (error) {
    console.warn("[litert] Model import failed:", error);
    return {
      imported: false,
      modelIds,
      warning: error instanceof Error ? error.message : String(error),
    };
  }
}

export function getLitertModelId() {
  return LITERT_MODEL_ID;
}

export function getLitertUrl() {
  return LITERT_URL;
}

export async function getLitertHealth() {
  const started = Date.now();
  const modelsPayload = await probeLitertServer();
  const latencyMs = Date.now() - started;

  if (!modelsPayload) {
    return {
      ok: false,
      backend: "litert-lm",
      url: LITERT_URL,
      port: LITERT_PORT,
      modelId: LITERT_MODEL_ID,
      registryName: LITERT_REGISTRY_NAME,
      latencyMs,
      processManaged: litertProcess != null,
      uptimeMs: startedAt ? Date.now() - startedAt : null,
      spawnError: lastSpawnError,
      error: "LiteRT-LM OpenAI server is not reachable.",
    };
  }

  return {
    ok: true,
    backend: "litert-lm",
    url: LITERT_URL,
    port: LITERT_PORT,
    modelId: LITERT_MODEL_ID,
    registryName: LITERT_REGISTRY_NAME,
    latencyMs,
    models: modelsPayload.data?.map((entry) => entry.id) ?? [],
    processManaged: litertProcess != null,
    uptimeMs: startedAt ? Date.now() - startedAt : null,
  };
}

export async function ensureLitertServer() {
  const existing = await probeLitertServer();
  if (existing) {
    await ensureModelRegistered(existing);
    return { ok: true, alreadyRunning: true };
  }

  console.log(
    `[litert] Starting LiteRT-LM Conversation server on ${LITERT_URL}...`,
  );

  litertProcess = spawn(
    LITERT_CLI,
    ["serve", "--host", LITERT_HOST, "--port", String(LITERT_PORT)],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      shell: process.platform === "win32",
    },
  );
  startedAt = Date.now();
  lastSpawnError = null;

  litertProcess.stdout?.on("data", (chunk) => {
    console.log(`[litert] ${String(chunk).trim()}`);
  });
  litertProcess.stderr?.on("data", (chunk) => {
    const message = String(chunk).trim();
    console.error(`[litert] ${message}`);
    lastSpawnError = message;
  });
  litertProcess.on("error", (error) => {
    lastSpawnError = error.message;
    console.error("[litert] Failed to start process:", error.message);
  });
  litertProcess.on("exit", (code, signal) => {
    console.warn(`[litert] Process exited (code=${code}, signal=${signal})`);
    litertProcess = null;
  });

  for (let attempt = 0; attempt < 90; attempt += 1) {
    await sleep(1000);
    if (!litertProcess && lastSpawnError) {
      return {
        ok: false,
        error: lastSpawnError,
      };
    }
    const modelsPayload = await probeLitertServer();
    if (modelsPayload) {
      const importResult = await ensureModelRegistered(modelsPayload);
      return { ok: true, alreadyRunning: false, importResult };
    }
  }

  return {
    ok: false,
    error:
      lastSpawnError ??
      "LiteRT-LM server did not become ready within 90s. Install with: uv tool install litert-lm",
  };
}

export function stopLitertServer() {
  if (litertProcess) {
    litertProcess.kill();
    litertProcess = null;
  }
}
