# BS-RoFormer vocal separation tooling

Convert a HuggingFace / MSS-style `config.json` + `model.safetensors` into ONNX for the Flashcards vocal remover.

## Config formats

### HuggingFace (`model_type: bs_roformer`) — **your format**

Your `config.json` is a HuggingFace Transformers checkpoint (`BSRoformerForMaskedEstimation`), **not** the lucidrains/MSS yaml layout.

You need the Python model code alongside weights:

```
models/
  config.json
  model.safetensors
  configuration_bs_roformer.py   ← required
  modeling_bs_roformer.py        ← required
```

Download the full repo from HuggingFace, or pass `--hf-repo org/model-name` to fetch the `.py` files.

```bash
pip install -r scripts/vocal-sep/requirements.txt

pnpm vocal-sep:export-onnx -- \
  --config models/config.json \
  --weights models/model.safetensors \
  --output models/bs_roformer.onnx \
  --hf-repo YOUR_ORG/YOUR_MODEL_REPO
```

### MSS / lucidrains (nested `audio` / `model` / `inference`)

Uses the `bs-roformer` pip package directly. No `--hf-repo` needed.

## Quick start

```bash
# 1) Python deps (once)
pip install -r scripts/vocal-sep/requirements.txt

# 2) Export ONNX (mask network only — STFT stays in the Rust app)
node scripts/vocal-sep/export-bs-roformer-onnx.mjs \
  --config path/to/config.json \
  --weights path/to/model.safetensors \
  --output path/to/bs_roformer.onnx

# 3) Optional: generate a slim runtime YAML (not required anymore)
node scripts/vocal-sep/config-to-yaml.mjs path/to/config.json
```

Add to `.env`:

```env
VITE_VOCAL_SEP_MODEL_PATH=C:\path\to\bs_roformer.onnx
VITE_VOCAL_SEP_CONFIG_PATH=C:\path\to\config.json
```

The app accepts **either** `config.json` or `vocal-sep.yaml` for runtime STFT/chunk settings.

## Do I need to create a YAML?

**No.** Point `VITE_VOCAL_SEP_CONFIG_PATH` at your existing `config.json`.

The YAML is only a trimmed view of these fields:

| App field | Usually in `config.json` |
|-----------|--------------------------|
| `audio.sample_rate` | `audio.sample_rate` |
| `audio.chunk_size` / `inference.chunk_size` | `audio.chunk_size` or `inference.chunk_size` |
| `model.stft_n_fft` | `model.stft_n_fft` or `audio.n_fft` |
| `model.stft_hop_length` | `model.stft_hop_length` or `audio.hop_length` |
| `model.stft_win_length` | `model.stft_win_length` (defaults to `n_fft`) |
| `model.stereo` | `model.stereo` |
| `inference.num_overlap` | `inference.num_overlap` (default 4 in app) |

Generate YAML manually or with:

```bash
node scripts/vocal-sep/config-to-yaml.mjs path/to/config.json
```

Example output:

```yaml
audio:
  sample_rate: 44100
  chunk_size: 352800
model:
  stereo: true
  stft_n_fft: 2048
  stft_hop_length: 441
  stft_win_length: 2048
inference:
  chunk_size: 352800
  num_overlap: 2
```

## Why Python for ONNX?

Safetensors → ONNX requires PyTorch model code (`bs-roformer` package). Pure Node/Rust cannot reconstruct the architecture from weights alone.

The export script:

1. Builds `BSRoformer` from `config.json` → `model` section
2. Loads `model.safetensors`
3. Exports **mask head only** with input `stft_features` shaped `(batch, time, freq*channels*2)`
4. Matches the Rust runtime (STFT + mask + iSTFT outside ONNX)

## Troubleshooting

- **`Missing bs-roformer`**: `pip install -r scripts/vocal-sep/requirements.txt`
- **Missing / unexpected state dict keys**: re-run without `--strict` (default). Some checkpoints use slightly different key prefixes.
- **Wrong hop length**: viperx-style models often use `441`, not `512`. Ensure `model.stft_hop_length` is correct in `config.json`.
- **Large chunk sizes**: `audio.chunk_size: 352800` is ~8 s at 44.1 kHz — real-time latency will be high unless you reduce overlap/chunk in config.

## Alternative: ZFTurbo MSS_ONNX_TensorRT

If you already use [MSS_ONNX_TensorRT](https://github.com/ZFTurbo/MSS_ONNX_TensorRT), its exporter also produces mask-only ONNX graphs compatible with external STFT. Convert checkpoint to `.pth` first if needed.
