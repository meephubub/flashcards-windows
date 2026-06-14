mod audio_util;
mod bs_roformer;
mod devices;
mod engine;
mod interference;
mod mdx_net;
mod onnx_session;
mod ort_runtime;

use engine::{EngineConfig, VocalSepEngine};
use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, State};

pub use devices::AudioDeviceInfo;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VocalSepStats {
    pub running: bool,
    pub latency_ms: f64,
    pub chunks_processed: u64,
    pub input_sample_rate: u32,
    pub output_sample_rate: u32,
    pub gpu_accelerated: bool,
    pub accelerator: String,
    pub processing_mode: String,
    pub instrumental_mix: f32,
    pub interference_events: u64,
    pub error: Option<String>,
}

pub struct VocalSepState {
    pub engine: Mutex<VocalSepEngine>,
}

impl Default for VocalSepState {
    fn default() -> Self {
        Self {
            engine: Mutex::new(VocalSepEngine::new()),
        }
    }
}

#[tauri::command]
pub fn vocal_sep_list_devices() -> Result<Vec<AudioDeviceInfo>, String> {
    devices::list_devices()
}

#[tauri::command]
pub fn vocal_sep_get_status(state: State<'_, VocalSepState>) -> Result<VocalSepStats, String> {
    let engine = state.inner().engine.lock().map_err(|e| e.to_string())?;
    Ok(engine.stats())
}

#[tauri::command]
pub fn vocal_sep_set_mix(state: State<'_, VocalSepState>, mix: f32) -> Result<(), String> {
    let engine = state.inner().engine.lock().map_err(|e| e.to_string())?;
    engine.set_instrumental_mix(mix);
    Ok(())
}

fn resolve_path(
    runtime_key: &str,
    vite_key: &str,
    invoke_arg: Option<String>,
) -> Option<String> {
    std::env::var(runtime_key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|p| !p.is_empty())
        .or_else(|| {
            std::env::var(vite_key)
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|p| !p.is_empty())
        })
        .or_else(|| {
            invoke_arg
                .map(|s| s.trim().to_string())
                .filter(|p| !p.is_empty())
        })
}

#[tauri::command]
pub fn vocal_sep_start(
    app: AppHandle,
    state: State<'_, VocalSepState>,
    input_device_id: Option<String>,
    output_device_id: Option<String>,
    instrumental_mix: Option<f32>,
    model_path: Option<String>,
    config_path: Option<String>,
) -> Result<(), String> {
    let model_path = resolve_path(
        "VOCAL_SEP_MODEL_PATH",
        "VITE_VOCAL_SEP_MODEL_PATH",
        model_path,
    );

    let chunk_size = std::env::var("VOCAL_SEP_CHUNK_SIZE")
        .or_else(|_| std::env::var("VITE_VOCAL_SEP_CHUNK_SIZE"))
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4096);

    let config_path = resolve_path(
        "VOCAL_SEP_CONFIG_PATH",
        "VITE_VOCAL_SEP_CONFIG_PATH",
        config_path,
    );

    let config = EngineConfig {
        input_device_id,
        output_device_id,
        model_path,
        config_path,
        chunk_size,
        instrumental_mix: instrumental_mix.unwrap_or(1.0).clamp(0.0, 1.0),
    };

    let engine = state.inner().engine.lock().map_err(|e| e.to_string())?;
    let app_handle = app.clone();
    engine.start(config, move |stats| {
        let _ = app_handle.emit("vocal-sep-stats", stats);
    })
}

#[tauri::command]
pub fn vocal_sep_stop(state: State<'_, VocalSepState>) -> Result<(), String> {
    let engine = state.inner().engine.lock().map_err(|e| e.to_string())?;
    engine.stop();
    Ok(())
}
