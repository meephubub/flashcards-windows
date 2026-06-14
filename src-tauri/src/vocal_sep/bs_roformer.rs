use super::ort_runtime;
use ndarray::{Array3, IxDyn};
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::TensorRef;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};
use rubato::{FftFixedIn, Resampler};
use rustfft::num_complex::Complex;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const TARGET_SAMPLE_RATE: u32 = 44100;

#[derive(Clone, Debug)]
pub struct BsRoformerConfig {
    pub sample_rate: u32,
    pub stft_n_fft: usize,
    pub stft_hop_length: usize,
    pub stft_win_length: usize,
    pub chunk_size: usize,
    pub num_overlap: usize,
    pub stereo: bool,
    /// ONNX time dimension (e.g. inference.dim_t = 801 for viperx).
    pub time_frames: Option<usize>,
}

impl Default for BsRoformerConfig {
    fn default() -> Self {
        Self {
            sample_rate: TARGET_SAMPLE_RATE,
            stft_n_fft: 2048,
            stft_hop_length: 512,
            stft_win_length: 2048,
            chunk_size: 88_200,
            num_overlap: 4,
            stereo: true,
            time_frames: None,
        }
    }
}

fn pytorch_stft_frames(len: usize, hop: usize) -> usize {
    if len == 0 {
        0
    } else {
        1 + len / hop
    }
}

fn reflect_pad_sample(audio: &[f32], idx: isize) -> f32 {
    let len = audio.len();
    if len == 0 {
        return 0.0;
    }
    if idx >= 0 && (idx as usize) < len {
        return audio[idx as usize];
    }
    if idx < 0 {
        let idx = (-idx) as usize;
        return audio[idx.min(len - 1)];
    }
    let over = (idx as usize).saturating_sub(len - 1);
    let reflect = len.saturating_sub(1 + over);
    audio[reflect.min(len - 1)]
}

fn sanitize_mss_yaml(text: &str) -> String {
    text.lines()
        .map(|line| {
            line.replace("!!python/tuple", "")
                .replace("False", "false")
                .replace("True", "true")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn load_config(path: Option<&Path>) -> BsRoformerConfig {
    let Some(path) = path.filter(|p| p.exists()) else {
        return BsRoformerConfig::default();
    };

    let Ok(text) = std::fs::read_to_string(path) else {
        return BsRoformerConfig::default();
    };

    #[derive(serde::Deserialize)]
    struct Root {
        audio: Option<AudioSection>,
        model: Option<ModelSection>,
        inference: Option<InferenceSection>,
        #[serde(default)]
        model_type: Option<String>,
        wave_sample_rate: Option<u32>,
        wave_chunk_size: Option<usize>,
        stft_n_fft: Option<usize>,
        stft_hop_length: Option<usize>,
        stft_win_length: Option<usize>,
        num_input_channels: Option<u32>,
    }
    #[derive(serde::Deserialize)]
    struct AudioSection {
        sample_rate: Option<u32>,
        chunk_size: Option<usize>,
        n_fft: Option<usize>,
        hop_length: Option<usize>,
        dim_t: Option<usize>,
    }
    #[derive(serde::Deserialize)]
    struct ModelSection {
        stereo: Option<bool>,
        stft_n_fft: Option<usize>,
        stft_hop_length: Option<usize>,
        stft_win_length: Option<usize>,
    }
    #[derive(serde::Deserialize)]
    struct InferenceSection {
        chunk_size: Option<usize>,
        num_overlap: Option<usize>,
        dim_t: Option<usize>,
    }

    let empty = Root {
        audio: None,
        model: None,
        inference: None,
        model_type: None,
        wave_sample_rate: None,
        wave_chunk_size: None,
        stft_n_fft: None,
        stft_hop_length: None,
        stft_win_length: None,
        num_input_channels: None,
    };

    let parsed: Root = if path.extension().is_some_and(|ext| ext == "json") {
        serde_json::from_str(&text).unwrap_or(empty)
    } else {
        let sanitized = sanitize_mss_yaml(&text);
        serde_yaml::from_str(&sanitized).unwrap_or(empty)
    };

    let mut cfg = BsRoformerConfig::default();
    if let Some(audio) = parsed.audio {
        if let Some(sr) = audio.sample_rate {
            cfg.sample_rate = sr;
        }
        if let Some(chunk) = audio.chunk_size {
            cfg.chunk_size = chunk;
        }
        if let Some(v) = audio.n_fft {
            cfg.stft_n_fft = v;
        }
        if let Some(v) = audio.hop_length {
            cfg.stft_hop_length = v;
        }
        if let Some(dim_t) = audio.dim_t {
            cfg.time_frames = Some(dim_t);
        }
        if cfg.stft_win_length == BsRoformerConfig::default().stft_win_length {
            if let Some(v) = audio.n_fft {
                cfg.stft_win_length = v;
            }
        }
    }
    if let Some(model) = parsed.model {
        if let Some(stereo) = model.stereo {
            cfg.stereo = stereo;
        }
        if let Some(v) = model.stft_n_fft {
            cfg.stft_n_fft = v;
        }
        if let Some(v) = model.stft_hop_length {
            cfg.stft_hop_length = v;
        }
        if let Some(v) = model.stft_win_length {
            cfg.stft_win_length = v;
        }
    }
    if let Some(inf) = parsed.inference {
        if let Some(chunk) = inf.chunk_size {
            cfg.chunk_size = chunk;
        }
        if let Some(overlap) = inf.num_overlap {
            cfg.num_overlap = overlap.max(1);
        }
        if let Some(dim_t) = inf.dim_t {
            cfg.time_frames = Some(dim_t);
        }
    }
    if cfg.time_frames.is_none() {
        cfg.time_frames = Some(pytorch_stft_frames(cfg.chunk_size, cfg.stft_hop_length));
    }
    if parsed.model_type.as_deref() == Some("bs_roformer") {
        if let Some(sr) = parsed.wave_sample_rate {
            cfg.sample_rate = sr;
        }
        if let Some(chunk) = parsed.wave_chunk_size {
            cfg.chunk_size = chunk;
        }
        if let Some(v) = parsed.stft_n_fft {
            cfg.stft_n_fft = v;
        }
        if let Some(v) = parsed.stft_hop_length {
            cfg.stft_hop_length = v;
        }
        if let Some(v) = parsed.stft_win_length {
            cfg.stft_win_length = v;
        } else if let Some(v) = parsed.stft_n_fft {
            cfg.stft_win_length = v;
        }
        if let Some(ch) = parsed.num_input_channels {
            cfg.stereo = ch >= 2;
        }
    }
    cfg
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AcceleratorMode {
    Cpu,
    Dml,
    /// Try DirectML first; fall back to CPU when inference runs out of memory.
    Auto,
}

fn accelerator_mode_from_env() -> AcceleratorMode {
    let raw = std::env::var("VOCAL_SEP_ACCELERATOR")
        .or_else(|_| std::env::var("VITE_VOCAL_SEP_ACCELERATOR"))
        .unwrap_or_else(|_| "auto".to_string());
    match raw.trim().to_ascii_lowercase().as_str() {
        "cpu" => AcceleratorMode::Cpu,
        "dml" | "gpu" | "directml" => AcceleratorMode::Dml,
        _ => AcceleratorMode::Auto,
    }
}

fn is_oom_error(message: &str) -> bool {
    let m = message.to_ascii_lowercase();
    m.contains("not enough memory")
        || m.contains("8007000e")
        || m.contains("dmlfusednode")
        || m.contains("out of memory")
        || m.contains("failed to allocate")
        || m.contains("cuda error")
}

fn oom_hint() -> &'static str {
    "BS-RoFormer needs several GB of free RAM for this 8s chunk model. \
     Close other apps, set VOCAL_SEP_ACCELERATOR=cpu in .env, or remove the model path to use stereo-center mode."
}

fn build_onnx_session(model_path: &Path, mode: AcceleratorMode) -> Result<(Session, String), String> {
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
        use ort::execution_providers::{CPUExecutionProvider, DirectMLExecutionProvider};
        use ort::ep::directml::PerformancePreference;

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

    let session = builder
        .commit_from_file(model_path)
        .map_err(|e| format!("Failed to load BS-RoFormer ONNX model: {e}"))?;

    let accelerator = if use_dml && cfg!(target_os = "windows") {
        "DirectML"
    } else {
        "CPU"
    };
    Ok((session, accelerator.to_string()))
}

pub struct BsRoformerProcessor {
    session: Session,
    model_path: PathBuf,
    accelerator_mode: AcceleratorMode,
    config: BsRoformerConfig,
    input_name: String,
    stft: StftEngine,
    step: usize,
    stream_left: Vec<f32>,
    stream_right: Vec<f32>,
    overlap_left: Vec<f32>,
    overlap_right: Vec<f32>,
    overlap_count: Vec<f32>,
    pending_left: Vec<f32>,
    pending_right: Vec<f32>,
    resampler: Option<StereoResampler>,
    input_sample_rate: u32,
    accelerator: String,
}

struct StereoResampler {
    left: FftFixedIn<f32>,
    right: FftFixedIn<f32>,
    input_rate: u32,
}

impl StereoResampler {
    fn new(input_rate: u32, output_rate: u32) -> Result<Self, String> {
        let left = FftFixedIn::<f32>::new(input_rate as usize, output_rate as usize, 1024, 1, 1)
            .map_err(|e| e.to_string())?;
        let right = FftFixedIn::<f32>::new(input_rate as usize, output_rate as usize, 1024, 1, 1)
            .map_err(|e| e.to_string())?;
        Ok(Self {
            left,
            right,
            input_rate,
        })
    }

    fn process(&mut self, left: &[f32], right: &[f32]) -> Result<(Vec<f32>, Vec<f32>), String> {
        let out_l = self
            .left
            .process(&[left.to_vec()], None)
            .map_err(|e| e.to_string())?;
        let out_r = self
            .right
            .process(&[right.to_vec()], None)
            .map_err(|e| e.to_string())?;
        Ok((out_l[0].clone(), out_r[0].clone()))
    }

    fn input_rate(&self) -> u32 {
        self.input_rate
    }
}

struct StftEngine {
    n_fft: usize,
    hop: usize,
    window: Vec<f32>,
    forward: Arc<dyn RealToComplex<f32>>,
    inverse: Arc<dyn ComplexToReal<f32>>,
    scratch_forward: Vec<Complex<f32>>,
    scratch_inverse: Vec<f32>,
    spectrum: Vec<Complex<f32>>,
}

impl StftEngine {
    fn new(n_fft: usize, hop: usize, win_length: usize) -> Self {
        let mut planner = RealFftPlanner::<f32>::new();
        let forward = planner.plan_fft_forward(n_fft);
        let inverse = planner.plan_fft_inverse(n_fft);
        let mut window = vec![0.0f32; n_fft];
        for (i, w) in window.iter_mut().enumerate().take(win_length) {
            *w = 0.5 * (1.0 - (2.0 * std::f32::consts::PI * i as f32 / win_length as f32).cos());
        }
        let spectrum_len = n_fft / 2 + 1;
        Self {
            n_fft,
            hop,
            window,
            forward,
            inverse,
            scratch_forward: vec![Complex::new(0.0, 0.0); spectrum_len],
            scratch_inverse: vec![0.0; n_fft],
            spectrum: vec![Complex::new(0.0, 0.0); spectrum_len],
        }
    }

    fn num_frames(&self, len: usize) -> usize {
        pytorch_stft_frames(len, self.hop)
    }

    fn forward_stereo(
        &mut self,
        left: &[f32],
        right: &[f32],
    ) -> (Vec<Vec<[f32; 2]>>, Vec<Vec<[f32; 2]>>) {
        let frames = self.num_frames(left.len());
        let bins = self.n_fft / 2 + 1;
        let mut left_spec = vec![vec![[0.0f32; 2]; bins]; frames];
        let mut right_spec = vec![vec![[0.0f32; 2]; bins]; frames];
        self.forward_channel(left, &mut left_spec);
        self.forward_channel(right, &mut right_spec);
        (left_spec, right_spec)
    }

    fn forward_channel(&mut self, audio: &[f32], out: &mut [Vec<[f32; 2]>]) {
        let bins = self.n_fft / 2 + 1;
        let pad = self.n_fft / 2;
        for (frame_idx, frame) in out.iter_mut().enumerate() {
            let center = frame_idx * self.hop;
            self.scratch_inverse.fill(0.0);
            for i in 0..self.n_fft {
                let src = center as isize + i as isize - pad as isize;
                let sample = reflect_pad_sample(audio, src);
                self.scratch_inverse[i] = sample * self.window[i];
            }
            self.forward
                .process_with_scratch(&mut self.scratch_inverse, &mut self.scratch_forward, &mut self.spectrum)
                .expect("fft forward");
            for b in 0..bins {
                frame[b] = [self.scratch_forward[b].re, self.scratch_forward[b].im];
            }
        }
    }

    fn inverse_stereo(
        &mut self,
        left_spec: &[Vec<[f32; 2]>],
        right_spec: &[Vec<[f32; 2]>],
        out_len: usize,
    ) -> (Vec<f32>, Vec<f32>) {
        let mut left = vec![0.0f32; out_len];
        let mut right = vec![0.0f32; out_len];
        self.inverse_channel(left_spec, &mut left);
        self.inverse_channel(right_spec, &mut right);
        (left, right)
    }

    fn inverse_channel(&mut self, spec: &[Vec<[f32; 2]>], out: &mut [f32]) {
        let bins = self.n_fft / 2 + 1;
        let pad = self.n_fft / 2;
        let mut window_sum = vec![0.0f32; out.len()];
        for (frame_idx, frame) in spec.iter().enumerate() {
            for (b, bin) in frame.iter().enumerate().take(bins) {
                self.scratch_forward[b] = Complex::new(bin[0], bin[1]);
            }
            self.inverse
                .process_with_scratch(
                    &mut self.scratch_forward,
                    &mut self.scratch_inverse,
                    &mut self.spectrum,
                )
                .expect("fft inverse");
            let center = frame_idx * self.hop;
            for i in 0..self.n_fft {
                let out_idx = center + i - pad;
                if out_idx >= out.len() {
                    continue;
                }
                let w = self.window[i];
                out[out_idx] += self.scratch_inverse[i] * w;
                window_sum[out_idx] += w * w;
            }
        }
        for (sample, norm) in out.iter_mut().zip(window_sum.iter()) {
            if *norm > 1e-8 {
                *sample /= *norm;
            }
        }
    }
}

impl BsRoformerProcessor {
    pub fn new(
        model_path: &Path,
        config_path: Option<&Path>,
        input_sample_rate: u32,
    ) -> Result<Self, String> {
        ort_runtime::ensure_initialized()?;

        let config = load_config(config_path);
        let accelerator_mode = accelerator_mode_from_env();
        let initial_mode = match accelerator_mode {
            AcceleratorMode::Cpu => AcceleratorMode::Cpu,
            AcceleratorMode::Dml | AcceleratorMode::Auto => AcceleratorMode::Dml,
        };
        let (session, accelerator) = build_onnx_session(model_path, initial_mode)?;

        let input_name = session
            .inputs()
            .first()
            .ok_or_else(|| "ONNX model has no inputs".to_string())?
            .name()
            .to_string();

        let chunk_size = config.chunk_size;
        let step = chunk_size / config.num_overlap.max(1);
        let stft_n_fft = config.stft_n_fft;
        let stft_hop = config.stft_hop_length;
        let stft_win = config.stft_win_length;
        let resampler = if input_sample_rate != TARGET_SAMPLE_RATE {
            Some(StereoResampler::new(input_sample_rate, TARGET_SAMPLE_RATE)?)
        } else {
            None
        };

        Ok(Self {
            session,
            model_path: model_path.to_path_buf(),
            accelerator_mode,
            config,
            input_name,
            stft: StftEngine::new(stft_n_fft, stft_hop, stft_win),
            step,
            stream_left: Vec::new(),
            stream_right: Vec::new(),
            overlap_left: vec![0.0; chunk_size],
            overlap_right: vec![0.0; chunk_size],
            overlap_count: vec![0.0; chunk_size],
            pending_left: Vec::new(),
            pending_right: Vec::new(),
            resampler,
            input_sample_rate,
            accelerator,
        })
    }

    pub fn accelerator(&self) -> &str {
        &self.accelerator
    }

    pub fn gpu_accelerated(&self) -> bool {
        self.accelerator == "DirectML"
    }

    fn fallback_to_cpu(&mut self) -> Result<(), String> {
        if self.accelerator == "CPU" {
            return Ok(());
        }
        let (session, accelerator) =
            build_onnx_session(&self.model_path, AcceleratorMode::Cpu)?;
        self.session = session;
        self.accelerator = accelerator;
        Ok(())
    }

    fn run_inference(
        &mut self,
        features: &Array3<f32>,
    ) -> Result<ort::session::SessionOutputs<'_>, String> {
        let input_tensor = TensorRef::from_array_view(features.view())
            .map_err(|e| e.to_string())?;
        self.session
            .run(ort::inputs![self.input_name.as_str() => input_tensor])
            .map_err(|e| format!("BS-RoFormer inference failed: {e}"))
    }

    fn extract_mask(outputs: ort::session::SessionOutputs<'_>) -> Result<(Vec<usize>, Vec<f32>), String> {
        let (_out_name, out_value) = outputs
            .iter()
            .next()
            .ok_or_else(|| "ONNX model returned no outputs".to_string())?;
        let (mask_shape, mask_data) = out_value
            .try_extract_tensor::<f32>()
            .map_err(|e: ort::Error| e.to_string())?;
        let mask_dims: Vec<usize> = mask_shape.iter().map(|&d| d as usize).collect();
        Ok((mask_dims, mask_data.to_vec()))
    }

    fn infer_mask(&mut self, features: &Array3<f32>) -> Result<(Vec<usize>, Vec<f32>), String> {
        let use_dml = self.accelerator == "DirectML";
        let auto_fallback = self.accelerator_mode == AcceleratorMode::Auto;

        let first_err = match self.run_inference(features) {
            Ok(outputs) => return Self::extract_mask(outputs),
            Err(err) => err,
        };

        if use_dml && auto_fallback && is_oom_error(&first_err) {
            self.fallback_to_cpu()?;
            return match self.run_inference(features) {
                Ok(outputs) => Self::extract_mask(outputs),
                Err(cpu_err) => Err(if is_oom_error(&cpu_err) {
                    format!("{cpu_err}\n{}", oom_hint())
                } else {
                    cpu_err
                }),
            };
        }

        Err(if is_oom_error(&first_err) {
            format!("{first_err}\n{}", oom_hint())
        } else {
            first_err
        })
    }

    pub fn reset_stream(&mut self) {
        self.stream_left.clear();
        self.stream_right.clear();
        self.pending_left.clear();
        self.pending_right.clear();
        self.overlap_left.fill(0.0);
        self.overlap_right.fill(0.0);
        self.overlap_count.fill(0.0);
    }

    pub fn push_interleaved(&mut self, interleaved: &[f32], channels: usize) -> Result<Vec<f32>, String> {
        let (mut left, mut right) = deinterleave(interleaved, channels);
        if let Some(resampler) = &mut self.resampler {
            (left, right) = resampler.process(&left, &right)?;
        } else if self.input_sample_rate != TARGET_SAMPLE_RATE && channels > 0 {
            let ratio = TARGET_SAMPLE_RATE as f32 / self.input_sample_rate as f32;
            left = resample_linear(&left, ratio);
            right = resample_linear(&right, ratio);
        }

        self.stream_left.extend_from_slice(&left);
        self.stream_right.extend_from_slice(&right);

        let mut emitted = Vec::new();
        while self.stream_left.len() >= self.config.chunk_size {
            let chunk_l: Vec<f32> = self.stream_left.drain(..self.config.chunk_size).collect();
            let chunk_r: Vec<f32> = self.stream_right.drain(..self.config.chunk_size).collect();
            let instrumental = self.process_chunk(&chunk_l, &chunk_r)?;
            self.pending_left.extend_from_slice(&instrumental.0);
            self.pending_right.extend_from_slice(&instrumental.1);
        }

        while self.pending_left.len() >= self.step {
            let out_l: Vec<f32> = self.pending_left.drain(..self.step).collect();
            let out_r: Vec<f32> = self.pending_right.drain(..self.step).collect();
            emitted.extend(interleave(&out_l, &out_r));
        }

        Ok(emitted)
    }

    fn process_chunk(&mut self, left: &[f32], right: &[f32]) -> Result<(Vec<f32>, Vec<f32>), String> {
        let (mut left_spec, mut right_spec) = self.stft.forward_stereo(left, right);
        let bins = self.config.stft_n_fft / 2 + 1;
        let expected_frames = self
            .config
            .time_frames
            .unwrap_or_else(|| pytorch_stft_frames(left.len(), self.config.stft_hop_length));

        if left_spec.len() != expected_frames {
            left_spec = pad_or_truncate_spec(left_spec, expected_frames, bins);
            right_spec = pad_or_truncate_spec(right_spec, expected_frames, bins);
        }

        let frames = expected_frames;
        let combined_bins = bins * 2;

        let mut features = Array3::<f32>::zeros((1, frames, combined_bins * 2));
        for t in 0..frames {
            let mut idx = 0;
            for f in 0..bins {
                for ch_spec in [&left_spec[t], &right_spec[t]] {
                    features[[0, t, idx]] = ch_spec[f][0];
                    features[[0, t, idx + 1]] = ch_spec[f][1];
                    idx += 2;
                }
            }
        }

        let (mask_dims, mask_data) = self.infer_mask(&features)?;
        let mask_view = ndarray::ArrayViewD::from_shape(IxDyn(&mask_dims), &mask_data)
            .map_err(|e| e.to_string())?;
        let vocals_spec = apply_mask(&left_spec, &right_spec, mask_view, bins)?;

        let (mut vocals_l, mut vocals_r) = self
            .stft
            .inverse_stereo(&vocals_spec.0, &vocals_spec.1, left.len());

        for i in 0..left.len() {
            vocals_l[i] = vocals_l[i].clamp(-1.0, 1.0);
            vocals_r[i] = vocals_r[i].clamp(-1.0, 1.0);
        }

        let mut inst_l = vec![0.0f32; left.len()];
        let mut inst_r = vec![0.0f32; right.len()];
        for i in 0..left.len() {
            inst_l[i] = (left[i] - vocals_l[i]).clamp(-1.0, 1.0);
            inst_r[i] = (right[i] - vocals_r[i]).clamp(-1.0, 1.0);
        }

        for i in 0..left.len() {
            self.overlap_left[i] += inst_l[i];
            self.overlap_right[i] += inst_r[i];
            self.overlap_count[i] += 1.0;
        }

        let mut out_l = vec![0.0f32; self.step];
        let mut out_r = vec![0.0f32; self.step];
        for i in 0..self.step {
            let count = self.overlap_count[i].max(1.0);
            out_l[i] = (self.overlap_left[i] / count).clamp(-1.0, 1.0);
            out_r[i] = (self.overlap_right[i] / count).clamp(-1.0, 1.0);
        }

        let shift = self.step;
        for i in 0..(self.config.chunk_size - shift) {
            self.overlap_left[i] = self.overlap_left[i + shift];
            self.overlap_right[i] = self.overlap_right[i + shift];
            self.overlap_count[i] = self.overlap_count[i + shift];
        }
        let tail = self.config.chunk_size - shift;
        for i in tail..self.config.chunk_size {
            self.overlap_left[i] = 0.0;
            self.overlap_right[i] = 0.0;
            self.overlap_count[i] = 0.0;
        }

        Ok((out_l, out_r))
    }
}

fn pad_or_truncate_spec(
    spec: Vec<Vec<[f32; 2]>>,
    target_frames: usize,
    bins: usize,
) -> Vec<Vec<[f32; 2]>> {
    let zero_bin = [0.0f32; 2];
    if spec.len() == target_frames {
        return spec;
    }
    if spec.len() > target_frames {
        return spec.into_iter().take(target_frames).collect();
    }
    let mut out = spec;
    out.resize(target_frames, vec![zero_bin; bins]);
    out
}

fn apply_mask(
    left_spec: &[Vec<[f32; 2]>],
    right_spec: &[Vec<[f32; 2]>],
    mask: ndarray::ArrayViewD<f32>,
    bins: usize,
) -> Result<(Vec<Vec<[f32; 2]>>, Vec<Vec<[f32; 2]>>), String> {
    let frames = left_spec.len();
    let mut out_l = left_spec.to_vec();
    let mut out_r = right_spec.to_vec();

    if mask.ndim() == 5 && mask.shape()[2] == bins * 2 {
        for t in 0..frames {
            for f in 0..bins {
                for (ch_out, ch_in) in [(&mut out_l, 0), (&mut out_r, 1)] {
                    let ml = mask[[0, 0, f * 2 + ch_in, t, 0]];
                    let mr = mask[[0, 0, f * 2 + ch_in, t, 1]];
                    let re = ch_out[t][f][0];
                    let im = ch_out[t][f][1];
                    ch_out[t][f][0] = re * ml - im * mr;
                    ch_out[t][f][1] = re * mr + im * ml;
                }
            }
        }
        return Ok((out_l, out_r));
    }

    if mask.ndim() == 4 {
        for t in 0..frames.min(mask.shape()[3]) {
            for f in 0..bins.min(mask.shape()[2] / 2) {
                let ml = mask[[0, f * 2, t, 0]];
                let mr = mask[[0, f * 2, t, 1]];
                for ch_out in [&mut out_l[t][f], &mut out_r[t][f]] {
                    let re = ch_out[0];
                    let im = ch_out[1];
                    ch_out[0] = re * ml - im * mr;
                    ch_out[1] = re * mr + im * ml;
                }
            }
        }
        return Ok((out_l, out_r));
    }

    Err(format!(
        "Unsupported BS-RoFormer mask shape: {:?}",
        mask.shape()
    ))
}

fn deinterleave(interleaved: &[f32], channels: usize) -> (Vec<f32>, Vec<f32>) {
    let ch = channels.max(1);
    let frames = interleaved.len() / ch;
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    for frame in 0..frames {
        let base = frame * ch;
        left.push(interleaved[base]);
        right.push(if ch >= 2 { interleaved[base + 1] } else { interleaved[base] });
    }
    (left, right)
}

fn interleave(left: &[f32], right: &[f32]) -> Vec<f32> {
    let len = left.len().min(right.len());
    let mut out = Vec::with_capacity(len * 2);
    for i in 0..len {
        out.push(left[i]);
        out.push(right[i]);
    }
    out
}

fn resample_linear(input: &[f32], ratio: f32) -> Vec<f32> {
    if ratio <= 0.0 || input.is_empty() {
        return Vec::new();
    }
    let out_len = ((input.len() as f32) * ratio).ceil() as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src = i as f32 / ratio;
        let idx = src.floor() as usize;
        let frac = src - idx as f32;
        let a = input[idx.min(input.len() - 1)];
        let b = input[(idx + 1).min(input.len() - 1)];
        out.push(a + (b - a) * frac);
    }
    out
}

pub fn resolve_config_path() -> Option<PathBuf> {
    std::env::var("VOCAL_SEP_CONFIG_PATH")
        .or_else(|_| std::env::var("VITE_VOCAL_SEP_CONFIG_PATH"))
        .ok()
        .map(PathBuf::from)
        .filter(|p| p.exists())
}
