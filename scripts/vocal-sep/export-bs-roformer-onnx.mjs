#!/usr/bin/env node
/**
 * Wrapper: config.json -> ONNX for BS-RoFormer vocal separation.
 *
 * Requires Python 3.10+ and:
 *   pip install -r scripts/vocal-sep/requirements.txt
 *
 * Usage:
 *   node scripts/vocal-sep/export-bs-roformer-onnx.mjs \
 *     --config path/to/config.json \
 *     --weights path/to/model.safetensors \
 *     --output path/to/bs_roformer.onnx
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pyScript = join(scriptDir, "export_bs_roformer_onnx.py");

function parseArgs(argv) {
  const cleaned = argv[0] === "--" ? argv.slice(1) : argv;
  const args = {
    config: null,
    weights: null,
    output: null,
    hfRepo: null,
    python: process.env.PYTHON ?? "python",
    opset: 17,
    forceCpu: false,
  };

  for (let i = 0; i < cleaned.length; i += 1) {
    const arg = cleaned[i];
    if (arg === "--config" && cleaned[i + 1]) {
      args.config = cleaned[++i];
      continue;
    }
    if (arg === "--weights" && cleaned[i + 1]) {
      args.weights = cleaned[++i];
      continue;
    }
    if (arg === "--output" && cleaned[i + 1]) {
      args.output = cleaned[++i];
      continue;
    }
    if (arg === "--hf-repo" && cleaned[i + 1]) {
      args.hfRepo = cleaned[++i];
      continue;
    }
    if (arg === "--python" && cleaned[i + 1]) {
      args.python = cleaned[++i];
      continue;
    }
    if (arg === "--opset" && cleaned[i + 1]) {
      args.opset = Number(cleaned[++i]);
      continue;
    }
    if (arg === "--force-cpu") {
      args.forceCpu = true;
    }
  }

  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.config || !args.weights || !args.output) {
    console.error(`Usage:
  node scripts/vocal-sep/export-bs-roformer-onnx.mjs \\
    --config path/to/config.json \\
    --weights path/to/model.safetensors \\
    --output path/to/bs_roformer.onnx

Optional:
  --hf-repo org/model-name   fetch HuggingFace model code if .py files are missing
  --python python3
  --opset 17
  --force-cpu`);
    process.exit(1);
  }

  const pyArgs = [
    pyScript,
    "--config",
    resolve(args.config),
    "--weights",
    resolve(args.weights),
    "--output",
    resolve(args.output),
    "--opset",
    String(args.opset),
  ];
  if (args.forceCpu) pyArgs.push("--force-cpu");
  if (args.hfRepo) {
    pyArgs.push("--hf-repo", args.hfRepo);
  }

  const result = spawnSync(args.python, pyArgs, { stdio: "inherit" });
  if (result.error) {
    console.error(`Failed to launch Python: ${result.error.message}`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

main();
