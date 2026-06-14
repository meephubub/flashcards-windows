use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AcceleratorMode {
    Cpu,
    Dml,
    /// Try DirectML first; fall back to CPU when inference runs out of memory.
    Auto,
}

pub fn accelerator_mode_from_env() -> AcceleratorMode {
    let raw = std::env::var("VOCAL_SEP_ACCELERATOR")
        .or_else(|_| std::env::var("VITE_VOCAL_SEP_ACCELERATOR"))
        .unwrap_or_else(|_| "auto".to_string());
    match raw.trim().to_ascii_lowercase().as_str() {
        "cpu" => AcceleratorMode::Cpu,
        "dml" | "gpu" | "directml" => AcceleratorMode::Dml,
        _ => AcceleratorMode::Auto,
    }
}

pub fn is_oom_error(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    m.contains("not enough memory")
        || m.contains("8007000e")
        || m.contains("dmlfusednode")
        || m.contains("out of memory")
        || m.contains("failed to allocate")
        || m.contains("cuda error")
}

pub fn oom_hint(model_name: &str) -> String {
    format!(
        "{model_name} ran out of memory. Close other apps, set VOCAL_SEP_ACCELERATOR=cpu in .env, \
         or remove the model path to use stereo-center mode."
    )
}

pub fn build_onnx_session(
    model_path: &Path,
    mode: AcceleratorMode,
    model_label: &str,
) -> Result<(Session, String), String> {
    let use_dml = matches!(mode, AcceleratorMode::Dml | AcceleratorMode::Auto);

    let mut builder = Session::builder().map_err(|e| e.to_string())?;
    builder = builder
        .with_optimization_level(GraphOptimizationLevel::Level1)
        .map_err(|e| e.to_string())?;
    builder = builder
        .with_memory_pattern(false)
        .map_err(|e| e.to_string())?;
    builder = builder.with_intra_threads(1).map_err(|e| e.to_string())?;

    #[cfg(target_os = "windows")]
    if use_dml {
        use ort::ep::directml::PerformancePreference;
        use ort::execution_providers::{CPUExecutionProvider, DirectMLExecutionProvider};

        let dml = DirectMLExecutionProvider::default()
            .with_performance_preference(PerformancePreference::MinimumPower)
            .build();
        let cpu = CPUExecutionProvider::default()
            .with_arena_allocator(false)
            .build();
        builder = builder
            .with_execution_providers([dml, cpu])
            .map_err(|e| e.to_string())?;
    } else {
        use ort::execution_providers::CPUExecutionProvider;

        let cpu = CPUExecutionProvider::default()
            .with_arena_allocator(false)
            .build();
        builder = builder
            .with_execution_providers([cpu])
            .map_err(|e| e.to_string())?;
    }

    #[cfg(not(target_os = "windows"))]
    {
        use ort::execution_providers::CPUExecutionProvider;

        let cpu = CPUExecutionProvider::default()
            .with_arena_allocator(false)
            .build();
        builder = builder
            .with_execution_providers([cpu])
            .map_err(|e| e.to_string())?;
    }

    let session = builder.commit_from_file(model_path).map_err(|e| {
        format!("Failed to load {model_label} ONNX model: {e}")
    })?;

    let accelerator = if use_dml && cfg!(target_os = "windows") {
        "DirectML"
    } else {
        "CPU"
    };
    Ok((session, accelerator.to_string()))
}
