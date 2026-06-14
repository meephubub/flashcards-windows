#!/usr/bin/env node
/**
 * Convert BS-RoFormer config.json (MSS / HuggingFace style) into:
 * 1) vocal-sep.yaml — minimal runtime config for the Tauri app
 * 2) optional copy as config.yaml for Python export tooling
 *
 * Usage:
 *   node scripts/vocal-sep/config-to-yaml.mjs path/to/config.json
 *   node scripts/vocal-sep/config-to-yaml.mjs path/to/config.json --out vocal-sep.yaml
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function parseArgs(argv) {
  const positional = [];
  let out = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out" && argv[i + 1]) {
      out = argv[i + 1];
      i += 1;
      continue;
    }
    positional.push(argv[i]);
  }
  return { configPath: positional[0], out };
}

function pick(obj, ...keys) {
  for (const key of keys) {
    const value = obj?.[key];
    if (value !== undefined && value !== null) {
      return value;
    }
  }
  return undefined;
}

function toYaml(value, indent = 0) {
  const pad = "  ".repeat(indent);
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return value.map((item) => `${pad}- ${toYaml(item, indent + 1).trimStart()}`).join("\n");
  }
  const lines = Object.entries(value).map(
    ([key, val]) => `${pad}${key}: ${toYaml(val, indent + 1).replace(/^\s+/, "")}`,
  );
  return lines.join("\n");
}

function buildRuntimeConfig(raw) {
  const audio = raw.audio ?? {};
  const model = raw.model ?? raw;
  const inference = raw.inference ?? {};
  const isHf = raw.model_type === "bs_roformer";

  const stftNFFT =
    pick(model, "stft_n_fft", "n_fft") ??
    pick(raw, "stft_n_fft") ??
    pick(audio, "n_fft") ??
    2048;
  const stftHop =
    pick(model, "stft_hop_length", "hop_length") ??
    pick(raw, "stft_hop_length") ??
    pick(audio, "hop_length") ??
    512;
  const stftWin =
    pick(model, "stft_win_length", "win_length") ??
    pick(raw, "stft_win_length") ??
    stftNFFT;
  const sampleRate =
    pick(audio, "sample_rate", "samplerate") ??
    pick(raw, "wave_sample_rate") ??
    44100;
  const chunkSize =
    pick(inference, "chunk_size") ??
    pick(audio, "chunk_size") ??
    pick(raw, "wave_chunk_size") ??
    Math.round(sampleRate * 2);
  const numOverlap = pick(inference, "num_overlap") ?? 4;
  const stereo =
    pick(model, "stereo") ??
    (pick(raw, "num_input_channels") === 2) ??
    (pick(audio, "num_channels") === 2) ??
    true;

  return {
    audio: {
      sample_rate: sampleRate,
      chunk_size: chunkSize,
    },
    model: {
      stereo,
      stft_n_fft: stftNFFT,
      stft_hop_length: stftHop,
      stft_win_length: stftWin,
    },
    inference: {
      chunk_size: chunkSize,
      num_overlap: numOverlap,
    },
  };
}

function main() {
  const { configPath, out } = parseArgs(process.argv.slice(2));
  if (!configPath) {
    console.error(`Usage: node scripts/vocal-sep/config-to-yaml.mjs <config.json> [--out vocal-sep.yaml]`);
    process.exit(1);
  }

  const absConfig = resolve(configPath);
  const raw = JSON.parse(readFileSync(absConfig, "utf8"));
  const runtime = buildRuntimeConfig(raw);
  const yaml = `${toYaml(runtime)}\n`;

  const defaultOut = join(dirname(absConfig), "vocal-sep.yaml");
  const outPath = resolve(out ?? defaultOut);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, yaml, "utf8");

  console.log(`Wrote runtime config: ${outPath}`);
  console.log("");
  console.log("You can point the app at either file:");
  console.log(`  VITE_VOCAL_SEP_CONFIG_PATH=${absConfig}`);
  console.log(`  VITE_VOCAL_SEP_CONFIG_PATH=${outPath}`);
  console.log("");
  console.log("Important fields for this app:");
  console.log(`  sample_rate=${runtime.audio.sample_rate}`);
  console.log(`  chunk_size=${runtime.inference.chunk_size}`);
  console.log(`  stft_hop_length=${runtime.model.stft_hop_length}`);
  console.log(`  num_overlap=${runtime.inference.num_overlap}`);
}

main();
