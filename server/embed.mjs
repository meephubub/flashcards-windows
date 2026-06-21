/**
 * embed.mjs
 * Local BGE embedding pipeline using @huggingface/transformers (ONNX).
 * Model: Xenova/bge-base-en-v1.5 — 768-dimensional CLS embeddings.
 *
 * The pipeline is a singleton that loads once on first call.
 * Subsequent calls are instant (model stays in memory).
 */

import { pipeline, env } from "@huggingface/transformers";

// Never try to resolve models from the project's local filesystem.
// All models come from the HuggingFace Hub and are cached in
// ~/.cache/huggingface on first download.
env.allowLocalModels = false;
env.useBrowserCache = false;

const MODEL_ID = "Xenova/bge-base-en-v1.5";

/** @type {import("@huggingface/transformers").FeatureExtractionPipeline | null} */
let _pipe = null;
/** @type {Promise<import("@huggingface/transformers").FeatureExtractionPipeline> | null} */
let _pipePromise = null;

async function getPipeline() {
  if (_pipe) return _pipe;
  if (_pipePromise) return _pipePromise;

  console.log(`[embed] Loading ${MODEL_ID} (quantized ONNX)…`);
  _pipePromise = pipeline("feature-extraction", MODEL_ID, {
    quantized: true,
    dtype: "fp32",
  }).then((p) => {
    _pipe = p;
    _pipePromise = null;
    console.log("[embed] BGE model ready");
    return p;
  });

  return _pipePromise;
}

/**
 * Embed a single string.
 * Uses CLS-pooling + L2-normalisation, which is the recommended
 * inference setting for bge-base-en-v1.5.
 *
 * @param {string} text
 * @returns {Promise<number[]>}  768-dimensional unit vector
 */
export async function embedText(text) {
  const pipe = await getPipeline();
  const output = await pipe(text, { pooling: "cls", normalize: true });
  return Array.from(output.data);
}

/**
 * Embed multiple strings concurrently.
 *
 * @param {string[]} texts
 * @returns {Promise<number[][]>}
 */
export async function embedBatch(texts) {
  const pipe = await getPipeline();
  return Promise.all(
    texts.map((t) =>
      pipe(t, { pooling: "cls", normalize: true }).then((o) =>
        Array.from(o.data),
      ),
    ),
  );
}

/**
 * Warm up the pipeline (optional, call at sidecar startup).
 * Resolves once the model weights are loaded into memory.
 */
export async function warmupEmbedPipeline() {
  try {
    await getPipeline();
  } catch (err) {
    console.warn("[embed] Warmup failed (non-fatal):", err?.message ?? err);
  }
}
