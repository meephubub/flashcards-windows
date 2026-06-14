use super::bs_roformer::{self, BsRoformerProcessor};
use super::devices::resolve_device;
use super::mdx_net::{self, MdxNetProcessor};
use super::interference::{InterferenceAction, InterferenceGuard};
use super::VocalSepStats;
use cpal::traits::{DeviceTrait, StreamTrait};
use cpal::{Sample, SampleFormat};
use ringbuf::{
    traits::{Consumer, Producer, Split},
    HeapRb,
};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Instant;

const RING_CAPACITY: usize = 48_000 * 16;
const MAX_CAPTURE_LAG_SAMPLES: usize = 48_000 * 90;

pub struct EngineConfig {
    pub input_device_id: Option<String>,
    pub output_device_id: Option<String>,
    pub model_path: Option<String>,
    pub config_path: Option<String>,
    pub chunk_size: usize,
    pub instrumental_mix: f32,
}

enum ProcessingBackend {
    StereoCenter,
    BsRoformer(BsRoformerProcessor),
    MdxNet(MdxNetProcessor),
}

enum SeparatorKind {
    MdxNet,
    BsRoformer,
}

fn separator_kind_from_env() -> Option<SeparatorKind> {
    let raw = std::env::var("VOCAL_SEP_BACKEND")
        .or_else(|_| std::env::var("VITE_VOCAL_SEP_BACKEND"))
        .ok()?;
    match raw.trim().to_ascii_lowercase().as_str() {
        "mdx" | "mdx-net" | "mdxnet" => Some(SeparatorKind::MdxNet),
        "bs-roformer" | "roformer" | "bs_roformer" => Some(SeparatorKind::BsRoformer),
        _ => None,
    }
}

fn looks_like_bs_roformer_model(path: &std::path::Path) -> bool {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    name.contains("roformer") || name.contains("bs_roformer")
}

fn detect_separator_kind(model_path: &std::path::Path, config_path: Option<&std::path::Path>) -> SeparatorKind {
    if let Some(kind) = separator_kind_from_env() {
        return kind;
    }

    if mdx_net::looks_like_mdx_model(model_path) {
        return SeparatorKind::MdxNet;
    }
    if looks_like_bs_roformer_model(model_path) {
        return SeparatorKind::BsRoformer;
    }

    if let Some(path) = config_path.filter(|p| p.exists()) {
        if let Ok(text) = std::fs::read_to_string(path) {
            let lower = text.to_ascii_lowercase();
            if lower.contains("dim_f:") || lower.contains("primary_stem:") {
                return SeparatorKind::MdxNet;
            }
            if lower.contains("bs_roformer") || lower.contains("stft_n_fft:") {
                return SeparatorKind::BsRoformer;
            }
        }
    }

    SeparatorKind::MdxNet
}

fn config_matches_model(model_path: &std::path::Path, config_path: &std::path::Path) -> bool {
    let Ok(text) = std::fs::read_to_string(config_path) else {
        return false;
    };
    let lower = text.to_ascii_lowercase();
    if mdx_net::looks_like_mdx_model(model_path) {
        return lower.contains("dim_f:") || lower.contains("primary_stem:");
    }
    if looks_like_bs_roformer_model(model_path) {
        return lower.contains("stft_n_fft:") || lower.contains("bs_roformer");
    }
    true
}

fn resolve_separator_config(
    model_path: &std::path::Path,
    explicit: Option<&std::path::Path>,
) -> Option<PathBuf> {
    if let Some(path) = explicit.filter(|p| p.exists()) {
        if config_matches_model(model_path, path) {
            return Some(path.to_path_buf());
        }
    }
    if mdx_net::looks_like_mdx_model(model_path) {
        return mdx_net::resolve_config_path();
    }
    bs_roformer::resolve_config_path()
}

struct SharedStats {
    running: AtomicBool,
    latency_ms: Mutex<f64>,
    chunks_processed: AtomicU64,
    input_sample_rate: Mutex<u32>,
    output_sample_rate: Mutex<u32>,
    instrumental_mix: Mutex<f32>,
    error: Mutex<Option<String>>,
    processing_mode: Mutex<String>,
    accelerator: Mutex<String>,
    gpu_accelerated: Mutex<bool>,
    interference_events: AtomicU64,
}

impl SharedStats {
    fn new(instrumental_mix: f32) -> Self {
        Self {
            running: AtomicBool::new(false),
            latency_ms: Mutex::new(0.0),
            chunks_processed: AtomicU64::new(0),
            input_sample_rate: Mutex::new(0),
            output_sample_rate: Mutex::new(0),
            instrumental_mix: Mutex::new(instrumental_mix),
            error: Mutex::new(None),
            processing_mode: Mutex::new("stereo-center".to_string()),
            accelerator: Mutex::new("CPU".to_string()),
            gpu_accelerated: Mutex::new(false),
            interference_events: AtomicU64::new(0),
        }
    }

    fn snapshot(&self) -> VocalSepStats {
        VocalSepStats {
            running: self.running.load(Ordering::SeqCst),
            latency_ms: *self.latency_ms.lock().unwrap(),
            chunks_processed: self.chunks_processed.load(Ordering::SeqCst),
            input_sample_rate: *self.input_sample_rate.lock().unwrap(),
            output_sample_rate: *self.output_sample_rate.lock().unwrap(),
            gpu_accelerated: *self.gpu_accelerated.lock().unwrap(),
            accelerator: self.accelerator.lock().unwrap().clone(),
            processing_mode: self.processing_mode.lock().unwrap().clone(),
            instrumental_mix: *self.instrumental_mix.lock().unwrap(),
            interference_events: self.interference_events.load(Ordering::SeqCst),
            error: self.error.lock().unwrap().clone(),
        }
    }
}

enum EngineCommand {
    Start(EngineConfig),
    Stop,
}

pub struct VocalSepEngine {
    stats: Arc<SharedStats>,
    command_tx: Sender<EngineCommand>,
    audio_thread: Mutex<Option<JoinHandle<()>>>,
}

impl VocalSepEngine {
    pub fn new() -> Self {
        let stats = Arc::new(SharedStats::new(1.0));
        let (command_tx, command_rx) = mpsc::channel();
        let thread_stats = Arc::clone(&stats);

        let audio_thread = thread::spawn(move || {
            audio_thread_main(command_rx, thread_stats);
        });

        Self {
            stats,
            command_tx,
            audio_thread: Mutex::new(Some(audio_thread)),
        }
    }

    pub fn stats(&self) -> VocalSepStats {
        self.stats.snapshot()
    }

    pub fn set_instrumental_mix(&self, mix: f32) {
        *self.stats.instrumental_mix.lock().unwrap() = mix.clamp(0.0, 1.0);
    }

    pub fn stop(&self) {
        let _ = self.command_tx.send(EngineCommand::Stop);
        self.stats.running.store(false, Ordering::SeqCst);
    }

    pub fn start<F>(&self, config: EngineConfig, on_stats: F) -> Result<(), String>
    where
        F: Fn(VocalSepStats) + Send + Sync + 'static,
    {
        self.stop();
        thread::sleep(std::time::Duration::from_millis(80));
        *self.stats.instrumental_mix.lock().unwrap() = config.instrumental_mix;

        self.command_tx
            .send(EngineCommand::Start(config))
            .map_err(|e| e.to_string())?;

        let stats_cb = Arc::clone(&self.stats);
        thread::spawn(move || {
            loop {
                if !stats_cb.running.load(Ordering::SeqCst) {
                    thread::sleep(std::time::Duration::from_millis(250));
                    continue;
                }
                on_stats(stats_cb.snapshot());
                thread::sleep(std::time::Duration::from_millis(200));
            }
        });

        Ok(())
    }
}

fn audio_thread_main(command_rx: Receiver<EngineCommand>, stats: Arc<SharedStats>) {
    let mut active: Option<ActiveSession> = None;

    while let Ok(command) = command_rx.recv() {
        match command {
            EngineCommand::Stop => {
                drop(active.take());
                stats.running.store(false, Ordering::SeqCst);
            }
            EngineCommand::Start(config) => {
                drop(active.take());
                match start_session(&config, Arc::clone(&stats)) {
                    Ok(session) => {
                        stats.running.store(true, Ordering::SeqCst);
                        *stats.error.lock().unwrap() = None;
                        active = Some(session);
                    }
                    Err(err) => {
                        stats.running.store(false, Ordering::SeqCst);
                        *stats.error.lock().unwrap() = Some(err);
                    }
                }
            }
        }
    }
}

struct ActiveSession {
    _input: cpal::Stream,
    _output: cpal::Stream,
    _worker: Option<JoinHandle<()>>,
    stop_flag: Arc<AtomicBool>,
}

impl Drop for ActiveSession {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        if let Some(worker) = self._worker.take() {
            let _ = worker.join();
        }
    }
}

fn start_session(config: &EngineConfig, stats: Arc<SharedStats>) -> Result<ActiveSession, String> {
    let input_is_loopback = config
        .input_device_id
        .as_deref()
        .map(|id| id.starts_with("loopback:"))
        .unwrap_or(true);

    let capture_device = resolve_device(
        config.input_device_id.as_deref(),
        input_is_loopback,
        true,
    )?;

    let playback_device = resolve_device(
        config.output_device_id.as_deref(),
        false,
        false,
    )?;

    let capture_config = if input_is_loopback {
        capture_device
            .default_output_config()
            .map_err(|e| e.to_string())?
    } else {
        capture_device
            .default_input_config()
            .map_err(|e| e.to_string())?
    };

    let playback_config = playback_device
        .default_output_config()
        .map_err(|e| e.to_string())?;

    let input_rate = capture_config.sample_rate().0;
    let output_rate = playback_config.sample_rate().0;
    let channels = capture_config.channels() as usize;
    let output_channels = playback_config.channels() as usize;

    *stats.input_sample_rate.lock().unwrap() = input_rate;
    *stats.output_sample_rate.lock().unwrap() = output_rate;

    let backend = build_backend(config, input_rate)?;

    match &backend {
        ProcessingBackend::BsRoformer(processor) => {
            *stats.processing_mode.lock().unwrap() = "bs-roformer".to_string();
            *stats.accelerator.lock().unwrap() = processor.accelerator().to_string();
            *stats.gpu_accelerated.lock().unwrap() = processor.gpu_accelerated();
        }
        ProcessingBackend::MdxNet(processor) => {
            *stats.processing_mode.lock().unwrap() = "mdx-net".to_string();
            *stats.accelerator.lock().unwrap() = processor.accelerator().to_string();
            *stats.gpu_accelerated.lock().unwrap() = processor.gpu_accelerated();
        }
        ProcessingBackend::StereoCenter => {
            *stats.processing_mode.lock().unwrap() = "stereo-center".to_string();
            *stats.accelerator.lock().unwrap() = "CPU".to_string();
            *stats.gpu_accelerated.lock().unwrap() = false;
        }
    }

    let rb = HeapRb::<f32>::new(RING_CAPACITY);
    let (capture_prod, capture_cons) = rb.split();
    let out_rb = HeapRb::<f32>::new(RING_CAPACITY);
    let (playback_prod, playback_cons) = out_rb.split();

    let stop_flag = Arc::new(AtomicBool::new(false));
    let chunk_size = config.chunk_size.clamp(512, 2048);
    let worker_stats = Arc::clone(&stats);
    let worker_stop = Arc::clone(&stop_flag);
    let flush_flag = Arc::new(AtomicBool::new(false));
    let playback_flush = Arc::new(AtomicBool::new(false));

    let flush_for_worker = Arc::clone(&flush_flag);
    let playback_flush_worker = Arc::clone(&playback_flush);
    let worker = thread::spawn(move || {
        processing_worker(
            capture_cons,
            playback_prod,
            worker_stats,
            worker_stop,
            flush_for_worker,
            playback_flush_worker,
            backend,
            chunk_size,
            channels,
            output_channels,
        );
    });

    let capture_prod = Arc::new(Mutex::new(capture_prod));
    let flush_capture = Arc::clone(&flush_flag);
    let stats_capture = Arc::clone(&stats);
    let input_stream = build_input_stream(
        &capture_device,
        &capture_config,
        Arc::clone(&capture_prod),
        flush_capture,
        stats_capture,
    )?;

    let playback_cons = Arc::new(Mutex::new(playback_cons));
    let stats_playback = Arc::clone(&stats);
    let output_stream = build_output_stream(
        &playback_device,
        &playback_config,
        Arc::clone(&playback_cons),
        Arc::clone(&playback_flush),
        stats_playback,
    )?;

    input_stream.play().map_err(|e| e.to_string())?;
    output_stream.play().map_err(|e| e.to_string())?;

    Ok(ActiveSession {
        _input: input_stream,
        _output: output_stream,
        _worker: Some(worker),
        stop_flag,
    })
}

fn build_backend(config: &EngineConfig, input_rate: u32) -> Result<ProcessingBackend, String> {
    let Some(path) = config
        .model_path
        .as_deref()
        .filter(|p| !p.trim().is_empty())
    else {
        return Ok(ProcessingBackend::StereoCenter);
    };

    let model_path = PathBuf::from(path);
    if !model_path.exists() {
        return Err(format!(
            "VOCAL_SEP_MODEL_PATH does not exist: {}",
            model_path.display()
        ));
    }

    let config_path = resolve_separator_config(
        &model_path,
        config
            .config_path
            .as_deref()
            .map(PathBuf::from)
            .as_deref(),
    );

    let kind = detect_separator_kind(&model_path, config_path.as_deref());

    match kind {
        SeparatorKind::BsRoformer => {
            let processor =
                BsRoformerProcessor::new(&model_path, config_path.as_deref(), input_rate)?;
            Ok(ProcessingBackend::BsRoformer(processor))
        }
        SeparatorKind::MdxNet => {
            let processor =
                MdxNetProcessor::new(&model_path, config_path.as_deref(), input_rate)?;
            Ok(ProcessingBackend::MdxNet(processor))
        }
    }
}

fn processing_worker<C, P>(
    mut capture_cons: C,
    mut playback_prod: P,
    stats: Arc<SharedStats>,
    stop_flag: Arc<AtomicBool>,
    flush_flag: Arc<AtomicBool>,
    playback_flush: Arc<AtomicBool>,
    mut backend: ProcessingBackend,
    chunk_size: usize,
    input_channels: usize,
    output_channels: usize,
) where
    C: Consumer<Item = f32>,
    P: Producer<Item = f32>,
{
    let mut scratch = Vec::with_capacity(chunk_size * output_channels.max(2));
    let mut dry_scratch = Vec::with_capacity(chunk_size * input_channels.max(2));
    let mut interference = InterferenceGuard::new();
    let mut last_playback = vec![0.0f32; chunk_size * output_channels.max(2)];

    while !stop_flag.load(Ordering::SeqCst) {
        if flush_flag.swap(false, Ordering::SeqCst) {
            drain_capture(&mut capture_cons);
            playback_flush.store(true, Ordering::SeqCst);
            reset_separator_stream(&mut backend);
            *stats.error.lock().unwrap() =
                Some("Interference detected — audio buffers refreshed".to_string());
            stats
                .interference_events
                .store(interference.event_count(), Ordering::SeqCst);
            thread::sleep(std::time::Duration::from_millis(120));
            continue;
        }

        if capture_cons.occupied_len() > MAX_CAPTURE_LAG_SAMPLES {
            drain_capture(&mut capture_cons);
            interference.force_refresh();
            flush_flag.store(true, Ordering::SeqCst);
            continue;
        }

        let needed = chunk_size * input_channels.max(1);
        if capture_cons.occupied_len() < needed {
            thread::sleep(std::time::Duration::from_millis(2));
            continue;
        }

        dry_scratch.clear();
        dry_scratch.reserve(needed);
        for _ in 0..needed {
            if let Some(sample) = capture_cons.try_pop() {
                dry_scratch.push(sample);
            }
        }

        if dry_scratch.len() < input_channels.max(1) * 2 {
            continue;
        }

        let mix = *stats.instrumental_mix.lock().unwrap();
        scratch.clear();

        update_separator_stats(&backend, &stats);

        match &mut backend {
            ProcessingBackend::BsRoformer(processor) => {
                match processor.push_interleaved(&dry_scratch, input_channels) {
                    Ok(mut instrumental) => {
                        apply_mix(&dry_scratch, &mut instrumental, mix);
                        match interference.observe_frame(&dry_scratch, &instrumental) {
                            InterferenceAction::FlushAndMute => {
                                flush_flag.store(true, Ordering::SeqCst);
                                continue;
                            }
                            InterferenceAction::Mute => {
                                instrumental.fill(0.0);
                            }
                            InterferenceAction::Continue => {}
                        }
                        extend_to_output_channels(&instrumental, output_channels, &mut scratch);
                        last_playback.clone_from(&instrumental);
                    }
                    Err(err) => {
                        *stats.error.lock().unwrap() = Some(err);
                        apply_stereo_center_removal(
                            &dry_scratch,
                            input_channels,
                            output_channels,
                            mix,
                            &mut scratch,
                        );
                    }
                }
            }
            ProcessingBackend::MdxNet(processor) => {
                match processor.push_interleaved(&dry_scratch, input_channels) {
                    Ok(mut instrumental) => {
                        if instrumental.is_empty() {
                            // MDX needs ~6 s of audio before the first separated output.
                            continue;
                        }
                        apply_mix(
                            &dry_scratch[..instrumental.len().min(dry_scratch.len())],
                            &mut instrumental,
                            mix,
                        );
                        match interference.observe_frame(&dry_scratch, &instrumental) {
                            InterferenceAction::FlushAndMute => {
                                flush_flag.store(true, Ordering::SeqCst);
                                continue;
                            }
                            InterferenceAction::Mute => {
                                instrumental.fill(0.0);
                            }
                            InterferenceAction::Continue => {}
                        }
                        extend_to_output_channels(&instrumental, output_channels, &mut scratch);
                        last_playback.clone_from(&instrumental);
                    }
                    Err(err) => {
                        *stats.error.lock().unwrap() = Some(err);
                        apply_stereo_center_removal(
                            &dry_scratch,
                            input_channels,
                            output_channels,
                            mix,
                            &mut scratch,
                        );
                    }
                }
            }
            ProcessingBackend::StereoCenter => {
                apply_stereo_center_removal(
                    &dry_scratch,
                    input_channels,
                    output_channels,
                    mix,
                    &mut scratch,
                );
                match interference.observe_frame(&dry_scratch, &scratch) {
                    InterferenceAction::FlushAndMute => {
                        flush_flag.store(true, Ordering::SeqCst);
                        continue;
                    }
                    InterferenceAction::Mute => scratch.fill(0.0),
                    InterferenceAction::Continue => {}
                }
                let _ = last_playback;
            }
        }

        for sample in scratch.drain(..) {
            let _ = playback_prod.try_push(sample);
        }

        stats.chunks_processed.fetch_add(1, Ordering::SeqCst);
        stats
            .interference_events
            .store(interference.event_count(), Ordering::SeqCst);
    }
}

fn reset_separator_stream(backend: &mut ProcessingBackend) {
    match backend {
        ProcessingBackend::BsRoformer(processor) => processor.reset_stream(),
        ProcessingBackend::MdxNet(processor) => processor.reset_stream(),
        ProcessingBackend::StereoCenter => {}
    }
}

fn update_separator_stats(backend: &ProcessingBackend, stats: &Arc<SharedStats>) {
    match backend {
        ProcessingBackend::BsRoformer(processor) => {
            *stats.accelerator.lock().unwrap() = processor.accelerator().to_string();
            *stats.gpu_accelerated.lock().unwrap() = processor.gpu_accelerated();
        }
        ProcessingBackend::MdxNet(processor) => {
            *stats.accelerator.lock().unwrap() = processor.accelerator().to_string();
            *stats.gpu_accelerated.lock().unwrap() = processor.gpu_accelerated();
        }
        ProcessingBackend::StereoCenter => {}
    }
}

fn drain_capture<C: Consumer<Item = f32>>(consumer: &mut C) {
    while consumer.try_pop().is_some() {}
}

fn apply_mix(dry: &[f32], wet: &mut [f32], instrumental_mix: f32) {
    let vocal_mix = 1.0 - instrumental_mix;
    for (out, &src) in wet.iter_mut().zip(dry.iter()) {
        *out = (*out * instrumental_mix + src * vocal_mix).clamp(-1.0, 1.0);
    }
}

fn extend_to_output_channels(input: &[f32], output_channels: usize, output: &mut Vec<f32>) {
    let in_ch = 2;
    let out_ch = output_channels.max(1);
    let frames = input.len() / in_ch;
    for frame in 0..frames {
        let base = frame * in_ch;
        let left = input[base];
        let right = input.get(base + 1).copied().unwrap_or(left);
        if out_ch >= 2 {
            output.push(left);
            output.push(right);
            for _ in 2..out_ch {
                output.push(0.0);
            }
        } else {
            output.push((left + right) * 0.5);
        }
    }
}

fn apply_stereo_center_removal(
    input: &[f32],
    input_channels: usize,
    output_channels: usize,
    instrumental_mix: f32,
    output: &mut Vec<f32>,
) {
    let vocal_mix = 1.0 - instrumental_mix;
    let in_ch = input_channels.max(1);
    let out_ch = output_channels.max(1);
    let frames = input.len() / in_ch;

    for frame in 0..frames {
        let base = frame * in_ch;
        let left = input[base];
        let right = if in_ch >= 2 { input[base + 1] } else { left };
        let center = (left + right) * 0.5;
        let inst_left = left - center;
        let inst_right = right - center;
        let out_left = inst_left * instrumental_mix + left * vocal_mix;
        let out_right = inst_right * instrumental_mix + right * vocal_mix;

        if out_ch >= 2 {
            output.push(out_left);
            output.push(out_right);
            for ch in 2..out_ch {
                let src = if ch < in_ch { input[base + ch] } else { 0.0 };
                output.push(src);
            }
        } else {
            output.push((out_left + out_right) * 0.5);
        }
    }
}

fn build_input_stream(
    device: &cpal::Device,
    config: &cpal::SupportedStreamConfig,
    capture_prod: Arc<Mutex<ringbuf::HeapProd<f32>>>,
    flush_flag: Arc<AtomicBool>,
    stats: Arc<SharedStats>,
) -> Result<cpal::Stream, String> {
    let stream_config: cpal::StreamConfig = config.clone().into();
    match config.sample_format() {
        SampleFormat::F32 => device
            .build_input_stream(
                &stream_config,
                move |data: &[f32], _| {
                    if flush_flag.load(Ordering::SeqCst) {
                        return;
                    }
                    push_capture_samples(data, &capture_prod, &stats);
                },
                stream_error_fn,
                None,
            )
            .map_err(|e| e.to_string()),
        SampleFormat::I16 => device
            .build_input_stream(
                &stream_config,
                move |data: &[i16], _| {
                    if flush_flag.load(Ordering::SeqCst) {
                        return;
                    }
                    let converted: Vec<f32> =
                        data.iter().map(|s| Sample::from_sample(*s)).collect();
                    push_capture_samples(&converted, &capture_prod, &stats);
                },
                stream_error_fn,
                None,
            )
            .map_err(|e| e.to_string()),
        SampleFormat::U16 => device
            .build_input_stream(
                &stream_config,
                move |data: &[u16], _| {
                    if flush_flag.load(Ordering::SeqCst) {
                        return;
                    }
                    let converted: Vec<f32> =
                        data.iter().map(|s| Sample::from_sample(*s)).collect();
                    push_capture_samples(&converted, &capture_prod, &stats);
                },
                stream_error_fn,
                None,
            )
            .map_err(|e| e.to_string()),
        other => Err(format!("Unsupported capture sample format: {other:?}")),
    }
}

fn push_capture_samples(
    data: &[f32],
    capture_prod: &Arc<Mutex<ringbuf::HeapProd<f32>>>,
    stats: &Arc<SharedStats>,
) {
    let started = Instant::now();
    if let Ok(mut prod) = capture_prod.lock() {
        for sample in data {
            let _ = prod.try_push(*sample);
        }
    }
    let elapsed = started.elapsed().as_secs_f64() * 1000.0;
    if let Ok(mut latency) = stats.latency_ms.lock() {
        *latency = (*latency * 0.9) + (elapsed * 0.1);
    }
}

fn build_output_stream(
    device: &cpal::Device,
    config: &cpal::SupportedStreamConfig,
    playback_cons: Arc<Mutex<ringbuf::HeapCons<f32>>>,
    playback_flush: Arc<AtomicBool>,
    stats: Arc<SharedStats>,
) -> Result<cpal::Stream, String> {
    let stream_config: cpal::StreamConfig = config.clone().into();
    match config.sample_format() {
        SampleFormat::F32 => device
            .build_output_stream(
                &stream_config,
                move |data: &mut [f32], _| {
                    pull_playback_samples(data, &playback_cons, &playback_flush, &stats);
                },
                stream_error_fn,
                None,
            )
            .map_err(|e| e.to_string()),
        SampleFormat::I16 => device
            .build_output_stream(
                &stream_config,
                move |data: &mut [i16], _| {
                    let mut f32_buf = vec![0.0f32; data.len()];
                    pull_playback_samples(&mut f32_buf, &playback_cons, &playback_flush, &stats);
                    for (out, sample) in data.iter_mut().zip(f32_buf.iter()) {
                        *out = i16::from_sample(*sample);
                    }
                },
                stream_error_fn,
                None,
            )
            .map_err(|e| e.to_string()),
        SampleFormat::U16 => device
            .build_output_stream(
                &stream_config,
                move |data: &mut [u16], _| {
                    let mut f32_buf = vec![0.0f32; data.len()];
                    pull_playback_samples(&mut f32_buf, &playback_cons, &playback_flush, &stats);
                    for (out, sample) in data.iter_mut().zip(f32_buf.iter()) {
                        *out = u16::from_sample(*sample);
                    }
                },
                stream_error_fn,
                None,
            )
            .map_err(|e| e.to_string()),
        other => Err(format!("Unsupported playback sample format: {other:?}")),
    }
}

fn pull_playback_samples(
    data: &mut [f32],
    playback_cons: &Arc<Mutex<ringbuf::HeapCons<f32>>>,
    playback_flush: &Arc<AtomicBool>,
    stats: &Arc<SharedStats>,
) {
    if playback_flush.swap(false, Ordering::SeqCst) {
        if let Ok(mut cons) = playback_cons.lock() {
            while cons.try_pop().is_some() {}
        }
        data.fill(0.0);
        return;
    }
    if let Ok(mut cons) = playback_cons.lock() {
        for sample in data.iter_mut() {
            *sample = cons.try_pop().unwrap_or(0.0);
        }
    }
    stats.chunks_processed.fetch_add(1, Ordering::SeqCst);
}

fn stream_error_fn(err: cpal::StreamError) {
    eprintln!("[vocal-sep] stream error: {err}");
}
