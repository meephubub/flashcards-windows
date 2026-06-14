#!/usr/bin/env python3
"""
Export BS-RoFormer safetensors to ONNX (mask network only).

Supports:
- HuggingFace Transformers checkpoints (config.json with model_type=bs_roformer)
- MSS / lucidrains bs-roformer checkpoints (nested audio/model/inference yaml/json)

Example:
  python scripts/vocal-sep/export_bs_roformer_onnx.py \
    --config models/config.json \
    --weights models/model.safetensors \
    --output models/bs_roformer.onnx \
    --hf-repo your-org/your-bs-roformer-model
"""

from __future__ import annotations

import argparse
import inspect
import json
from pathlib import Path
from typing import Any

import torch
import torch.nn as nn
from einops import rearrange, pack, unpack

DEFAULT_FREQS_PER_BANDS = (
    2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
    2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
    2, 2, 2, 2,
    4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4,
    12, 12, 12, 12, 12, 12, 12, 12,
    24, 24, 24, 24, 24, 24, 24, 24,
    48, 48, 48, 48, 48, 48, 48, 48,
    128, 129,
)


def load_config(path: Path) -> dict[str, Any]:
    text = path.read_text(encoding="utf-8")
    if path.suffix.lower() == ".json":
        return json.loads(text)
    try:
        import yaml  # type: ignore
    except ImportError as exc:  # pragma: no cover
        raise SystemExit("PyYAML required for .yaml configs: pip install pyyaml") from exc
    return yaml.safe_load(text)


def pick(section: dict[str, Any] | None, *keys: str, default=None):
    if not section:
        return default
    for key in keys:
        if key in section and section[key] is not None:
            return section[key]
    return default


def is_hf_config(config: dict[str, Any]) -> bool:
    if config.get("model_type") == "bs_roformer":
        return True
    architectures = config.get("architectures") or []
    return any("BSRoformer" in str(name) for name in architectures)


def normalize_output_path(path: Path) -> Path:
    if path.suffix.lower() != ".onnx":
        return path.with_suffix(path.suffix + ".onnx" if path.suffix else ".onnx")
    return path


def ensure_hf_sources(model_dir: Path, hf_repo: str | None) -> None:
    needed = ("configuration_bs_roformer.py", "modeling_bs_roformer.py")
    if all((model_dir / name).exists() for name in needed):
        return
    if not hf_repo:
        raise SystemExit(
            "HuggingFace BS-RoFormer config detected, but custom model code is missing.\n"
            f"Expected in: {model_dir}\n"
            "  - configuration_bs_roformer.py\n"
            "  - modeling_bs_roformer.py\n\n"
            "Fix: download the full model repo from HuggingFace (not just config + weights),\n"
            "or pass --hf-repo org/model-name to fetch the Python files automatically."
        )
    try:
        from huggingface_hub import snapshot_download
    except ImportError as exc:  # pragma: no cover
        raise SystemExit("Install huggingface_hub: pip install huggingface_hub") from exc

    print(f"Fetching model code from HuggingFace repo: {hf_repo}")
    snapshot_download(
        repo_id=hf_repo,
        local_dir=str(model_dir),
        allow_patterns=["*.py", "config.json", "*.safetensors", "*.json"],
        local_dir_use_symlinks=False,
    )


def hf_feature_width(config: dict[str, Any]) -> int:
    freqs = config.get("freqs_per_bands") or DEFAULT_FREQS_PER_BANDS
    channels = int(
        pick(config, "num_input_channels", "num_input_channel", default=2)
    )
    return sum(int(f) * 2 * channels for f in freqs)


def hf_time_frames(chunk_size: int, n_fft: int, hop_length: int) -> int:
    dummy = torch.zeros(chunk_size)
    spec = torch.stft(
        dummy,
        n_fft=n_fft,
        hop_length=hop_length,
        win_length=n_fft,
        return_complex=True,
        center=True,
    )
    return int(spec.shape[-1])


def resolve_chunk_size(config: dict[str, Any]) -> int:
    audio = config.get("audio", {})
    inference = config.get("inference", {})
    return int(
        pick(inference, "chunk_size")
        or pick(audio, "chunk_size")
        or pick(config, "wave_chunk_size")
        or 88200
    )


def resolve_stft_n_fft(config: dict[str, Any]) -> int:
    model_cfg = config.get("model", config)
    return int(pick(model_cfg, "stft_n_fft", "n_fft", default=2048))


def resolve_stft_hop(config: dict[str, Any]) -> int:
    model_cfg = config.get("model", config)
    return int(pick(model_cfg, "stft_hop_length", "hop_length", default=512))


class HfBsRoformerMaskOnnx(nn.Module):
    def __init__(self, full_model: nn.Module):
        super().__init__()
        self.core = full_model.model
        self.mask_estimators = full_model.mask_estimators
        cfg = full_model.config
        self.channels = int(
            getattr(cfg, "num_input_channels", None)
            or getattr(cfg, "num_input_channel", 2)
        )

    def forward(self, stft_features: torch.Tensor) -> torch.Tensor:
        hidden = self.core(stft_features)
        mask = torch.stack([fn(hidden) for fn in self.mask_estimators], dim=1)
        return rearrange(mask, "b n t (f c T) -> b n c f t T", T=2, c=self.channels)


def export_hf_onnx(
    config_path: Path,
    output_path: Path,
    opset: int,
    force_cpu: bool,
    hf_repo: str | None,
) -> None:
    config = load_config(config_path)
    model_dir = config_path.parent
    ensure_hf_sources(model_dir, hf_repo)

    try:
        from transformers import AutoModel
    except ImportError as exc:  # pragma: no cover
        raise SystemExit(
            "HuggingFace export requires transformers:\n"
            "  pip install -r scripts/vocal-sep/requirements.txt"
        ) from exc

    device = torch.device("cpu" if force_cpu or not torch.cuda.is_available() else "cuda")
    print(f"Format: HuggingFace Transformers")
    print(f"Using device: {device}")

    model = AutoModel.from_pretrained(
        str(model_dir),
        trust_remote_code=True,
        torch_dtype=torch.float32,
    )
    model.to(device)
    model.eval()

    export_model = HfBsRoformerMaskOnnx(model).to(device).eval()

    chunk_size = resolve_chunk_size(config)
    n_fft = resolve_stft_n_fft(config)
    hop = resolve_stft_hop(config)
    time_frames = hf_time_frames(chunk_size, n_fft, hop)
    width = hf_feature_width(config)

    dummy = torch.randn(1, time_frames, width, device=device)
    print(f"Export input shape: (1, {time_frames}, {width})")
    print(f"Chunk size from config: {chunk_size}")
    print(f"STFT: n_fft={n_fft}, hop={hop}, stems={config.get('num_stems', 1)}")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with torch.no_grad():
        torch.onnx.export(
            export_model,
            dummy,
            str(output_path),
            export_params=True,
            opset_version=opset,
            do_constant_folding=True,
            input_names=["stft_features"],
            output_names=["mask"],
            dynamic_axes={
                "stft_features": {0: "batch", 1: "time"},
                "mask": {0: "batch", 3: "time"},
            },
        )

    try:
        import onnx

        onnx.checker.check_model(onnx.load(str(output_path)))
        print("ONNX checker: OK")
    except ImportError:
        print("Install onnx package to run graph validation (optional).")

    print(f"Exported: {output_path}")


def default_value(value, fallback):
    return fallback if value is None else value


def build_mss_model_kwargs(config: dict[str, Any]) -> dict[str, Any]:
    from bs_roformer import BSRoformer

    model_cfg = config.get("model", config)
    freqs = model_cfg.get("freqs_per_bands", DEFAULT_FREQS_PER_BANDS)
    if isinstance(freqs, list):
        freqs = tuple(int(x) for x in freqs)

    kwargs = {
        "dim": int(pick(model_cfg, "dim", default=512)),
        "depth": int(pick(model_cfg, "depth", default=12)),
        "stereo": bool(pick(model_cfg, "stereo", default=True)),
        "num_stems": int(pick(model_cfg, "num_stems", default=1)),
        "time_transformer_depth": int(pick(model_cfg, "time_transformer_depth", default=1)),
        "freq_transformer_depth": int(pick(model_cfg, "freq_transformer_depth", default=1)),
        "freqs_per_bands": freqs,
        "dim_head": int(pick(model_cfg, "dim_head", default=64)),
        "heads": int(pick(model_cfg, "heads", default=8)),
        "attn_dropout": float(pick(model_cfg, "attn_dropout", default=0.1)),
        "ff_dropout": float(pick(model_cfg, "ff_dropout", default=0.1)),
        "flash_attn": bool(pick(model_cfg, "flash_attn", default=True)),
        "dim_freqs_in": int(pick(model_cfg, "dim_freqs_in", default=1025)),
        "stft_n_fft": int(pick(model_cfg, "stft_n_fft", "n_fft", default=2048)),
        "stft_hop_length": int(
            pick(model_cfg, "stft_hop_length", "hop_length", default=512)
        ),
        "stft_win_length": int(
            pick(
                model_cfg,
                "stft_win_length",
                "win_length",
                default=pick(model_cfg, "stft_n_fft", "n_fft", default=2048),
            )
        ),
        "stft_normalized": bool(pick(model_cfg, "stft_normalized", default=False)),
        "mask_estimator_depth": int(pick(model_cfg, "mask_estimator_depth", default=2)),
    }

    optional_keys = (
        "multi_stft_resolution_loss_weight",
        "multi_stft_resolutions_window_sizes",
        "multi_stft_hop_size",
        "multi_stft_normalized",
        "mlp_expansion_factor",
        "use_torch_checkpoint",
        "skip_connection",
    )
    for key in optional_keys:
        if key in model_cfg and model_cfg[key] is not None:
            kwargs[key] = model_cfg[key]

    sig = inspect.signature(BSRoformer.__init__)
    return {k: v for k, v in kwargs.items() if k in sig.parameters}


class MssBsRoformerMaskOnnx(nn.Module):
    def __init__(self, model: nn.Module):
        super().__init__()
        self.model = model

    def forward(self, stft_features: torch.Tensor) -> torch.Tensor:
        x = self.model.band_split(stft_features)
        time_v_residual = None
        freq_v_residual = None
        x = self.model.expand_stream(x)

        for time_transformer, freq_transformer in self.model.layers:
            x = rearrange(x, "b t f d -> b f t d")
            x, ps = pack([x], "* t d")
            x, next_time_v_residual = time_transformer(
                x, value_residual=time_v_residual
            )
            time_v_residual = default_value(time_v_residual, next_time_v_residual)
            x, = unpack(x, ps, "* t d")
            x = rearrange(x, "b f t d -> b t f d")
            x, ps = pack([x], "* f d")
            x, next_freq_v_residual = freq_transformer(
                x, value_residual=freq_v_residual
            )
            freq_v_residual = default_value(freq_v_residual, next_freq_v_residual)
            x, = unpack(x, ps, "* f d")

        x = self.model.reduce_stream(x)
        x = self.model.final_norm(x)
        mask = torch.stack([fn(x) for fn in self.model.mask_estimators], dim=1)
        return rearrange(mask, "b n t (f c) -> b n f t c", c=2)


def export_mss_onnx(
    config_path: Path,
    weights_path: Path,
    output_path: Path,
    opset: int,
    force_cpu: bool,
    strict: bool,
) -> None:
    from bs_roformer import BSRoformer
    from safetensors.torch import load_file

    config = load_config(config_path)
    model_kwargs = build_mss_model_kwargs(config)
    chunk_size = resolve_chunk_size(config)

    device = torch.device("cpu" if force_cpu or not torch.cuda.is_available() else "cuda")
    print("Format: MSS / lucidrains bs-roformer")
    print(f"Using device: {device}")

    base_model = BSRoformer(**model_kwargs)
    state = load_file(str(weights_path))
    missing, unexpected = base_model.load_state_dict(state, strict=strict)
    if missing:
        print(f"Warning: missing keys ({len(missing)}): {missing[:5]}...")
    if unexpected:
        print(f"Warning: unexpected keys ({len(unexpected)}): {unexpected[:5]}...")
    base_model.to(device)
    base_model.eval()

    export_model = MssBsRoformerMaskOnnx(base_model).to(device).eval()

    hop = int(model_kwargs["stft_hop_length"])
    n_fft = int(model_kwargs["stft_n_fft"])
    time_frames = max(1, 1 + (chunk_size - n_fft) // hop)
    width = sum(base_model.band_split.dim_inputs)

    dummy = torch.randn(1, time_frames, width, device=device)
    print(f"Export input shape: (1, {time_frames}, {width})")
    print(f"Chunk size from config: {chunk_size}")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with torch.no_grad():
        torch.onnx.export(
            export_model,
            dummy,
            str(output_path),
            export_params=True,
            opset_version=opset,
            do_constant_folding=True,
            input_names=["stft_features"],
            output_names=["mask"],
            dynamic_axes={
                "stft_features": {0: "batch", 1: "time"},
                "mask": {0: "batch", 3: "time"},
            },
        )

    try:
        import onnx

        onnx.checker.check_model(onnx.load(str(output_path)))
        print("ONNX checker: OK")
    except ImportError:
        print("Install onnx package to run graph validation (optional).")

    print(f"Exported: {output_path}")


def export_onnx(
    config_path: Path,
    weights_path: Path,
    output_path: Path,
    opset: int,
    force_cpu: bool,
    strict: bool,
    hf_repo: str | None,
) -> None:
    config = load_config(config_path)
    output_path = normalize_output_path(output_path)

    if is_hf_config(config):
        export_hf_onnx(config_path, output_path, opset, force_cpu, hf_repo)
    else:
        export_mss_onnx(
            config_path, weights_path, output_path, opset, force_cpu, strict
        )


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Export BS-RoFormer safetensors to ONNX")
    parser.add_argument("--config", required=True, help="config.json or config.yaml")
    parser.add_argument("--weights", required=True, help="model.safetensors path")
    parser.add_argument("--output", required=True, help="output .onnx path")
    parser.add_argument(
        "--hf-repo",
        help="HuggingFace repo id (org/model) to fetch modeling_bs_roformer.py if missing",
    )
    parser.add_argument("--opset", type=int, default=17)
    parser.add_argument("--force-cpu", action="store_true")
    parser.add_argument("--strict", action="store_true", help="strict state_dict load")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    export_onnx(
        config_path=Path(args.config),
        weights_path=Path(args.weights),
        output_path=Path(args.output),
        opset=args.opset,
        force_cpu=args.force_cpu,
        strict=args.strict,
        hf_repo=args.hf_repo,
    )


if __name__ == "__main__":
    main()
