use super::audio_util::{self, TARGET_SAMPLE_RATE};
use super::onnx_session::{self, AcceleratorMode};
use super::ort_runtime;
use ndarray::Array4;
use ort::session::Session;
use ort::value::TensorRef;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};
use rubato::{FftFixedIn, Resampler};
use rustfft::num_complex::Complex;
use std::path::{Path, PathBuf};

/// UVR MDX-Net (ConvTDFNet) defaults — matches `UVR_MDXNET_3_9662.onnx`.
#[derive(Clone, Debug)]
pub struct MdxNetConfig {
    pub sample_rate: u32,
    pub dim_f: usize,
    pub dim_t: usize,
    pub n_fft: usize,
    pub hop_length: usize,
    pub chunk_size: usize,
    pub compensation: f32,
    pub denoise: bool,
    pub num_overlap: usize,
    pub primary_stem: String,
    /// UVR zeroes the lowest frequency bins before inference.
    pub zero_low_bins: usize,
}

impl Default for MdxNetConfig {
    fn default() -> Self {
        let dim_t = 256;
        let hop = 1024;
        Self {
            sample_rate: TARGET_SAMPLE_RATE,
            dim_f: 2048,
            dim_t,
            n_fft: 6144,
            hop_length: hop,
            chunk_size: hop * (dim_t - 1),
            compensation: 1.035,
            denoise: true,
            num_overlap: 2,
            primary_stem: "vocals".to_string(),
            zero_low_bins: 3,
        }
    }
}

fn preprocess_mix_spec(spec: &mut Array4<f32>, zero_bins: usize) {
    if zero_bins == 0 {
        return;
    }
    let bins = spec.shape()[2].min(zero_bins);
    for c in 0..spec.shape()[1] {
        for f in 0..bins {
            for t in 0..spec.shape()[3] {
                spec[[0, c, f, t]] = 0.0;
            }
        }
    }
}

fn normalize_output_spec(
    spec: Array4<f32>,
    dim_f: usize,
    dim_t: usize,
) -> Result<Array4<f32>, String> {
    let shape = spec.shape();
    if shape.len() != 4 {
        return Err(format!("Unexpected MDX-Net output rank: {shape:?}"));
    }
    if shape[2] == dim_t && shape[3] == dim_f {
        Ok(spec.permuted_axes((0, 1, 3, 2)))
    } else if shape[2] == dim_f && shape[3] == dim_t {
        Ok(spec)
    } else {
        Err(format!(
            "Unexpected MDX-Net output shape {shape:?}; expected [1, 4, {dim_f}, {dim_t}]"
        ))
    }
}

fn extract_output_spec(
    outputs: ort::session::SessionOutputs<'_>,
    dim_f: usize,
    dim_t: usize,
) -> Result<Array4<f32>, String> {
    let (_out_name, out_value) = outputs
        .iter()
        .next()
        .ok_or_else(|| "ONNX model returned no outputs".to_string())?;
    let (shape, data) = out_value
        .try_extract_tensor::<f32>()
        .map_err(|e: ort::Error| e.to_string())?;
    let dims: Vec<usize> = shape.iter().map(|&d| d as usize).collect();
    let spec = Array4::from_shape_vec((dims[0], dims[1], dims[2], dims[3]), data.to_vec())
        .map_err(|e| e.to_string())?;
    normalize_output_spec(spec, dim_f, dim_t)
}

fn sanitize_yaml(text: &str) -> String {
    text.lines()
        .map(|line| {
            line.replace("!!python/tuple", "")
                .replace("False", "false")
                .replace("True", "true")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn load_config(path: Option<&Path>) -> MdxNetConfig {
    let Some(path) = path.filter(|p| p.exists()) else {
        return MdxNetConfig::default();
    };

    let Ok(text) = std::fs::read_to_string(path) else {
        return MdxNetConfig::default();
    };

    #[derive(serde::Deserialize)]
    struct Root {
        audio: Option<AudioSection>,
        model: Option<ModelSection>,
        inference: Option<InferenceSection>,
    }
    #[derive(serde::Deserialize)]
    struct AudioSection {
        sample_rate: Option<u32>,
        chunk_size: Option<usize>,
    }
    #[derive(serde::Deserialize)]
    struct ModelSection {
        dim_f: Option<usize>,
        dim_t: Option<usize>,
        n_fft: Option<usize>,
        hop_length: Option<usize>,
        compensation: Option<f32>,
        primary_stem: Option<String>,
    }
    #[derive(serde::Deserialize)]
    struct InferenceSection {
        num_overlap: Option<usize>,
        denoise: Option<bool>,
    }

    let parsed: Root = if path.extension().is_some_and(|ext| ext == "json") {
        serde_json::from_str(&text).unwrap_or(Root {
            audio: None,
            model: None,
            inference: None,
        })
    } else {
        let sanitized = sanitize_yaml(&text);
        serde_yaml::from_str(&sanitized).unwrap_or(Root {
            audio: None,
            model: None,
            inference: None,
        })
    };

    let mut cfg = MdxNetConfig::default();
    if let Some(audio) = parsed.audio {
        if let Some(sr) = audio.sample_rate {
            cfg.sample_rate = sr;
        }
        if let Some(chunk) = audio.chunk_size {
            if chunk < 1_000_000 {
                cfg.chunk_size = chunk;
            }
        }
    }
    if let Some(model) = parsed.model {
        if let Some(v) = model.dim_f {
            cfg.dim_f = v;
        }
        if let Some(v) = model.dim_t {
            cfg.dim_t = v;
        }
        if let Some(v) = model.n_fft {
            cfg.n_fft = v;
        }
        if let Some(v) = model.hop_length {
            cfg.hop_length = v;
        }
        if let Some(v) = model.compensation {
            cfg.compensation = v;
        }
        if let Some(stem) = model.primary_stem {
            cfg.primary_stem = stem;
        }
    }
    if let Some(inf) = parsed.inference {
        if let Some(v) = inf.num_overlap {
            cfg.num_overlap = v.max(1);
        }
        if let Some(v) = inf.denoise {
            cfg.denoise = v;
        }
    }
    cfg.chunk_size = cfg.hop_length * (cfg.dim_t - 1);
    cfg
}

pub fn looks_like_mdx_model(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    name.contains("mdx")
        || name.contains("kim_vocal")
        || name.contains("kuielab")
}

pub fn resolve_config_path() -> Option<PathBuf> {
    std::env::var("VOCAL_SEP_CONFIG_PATH")
        .or_else(|_| std::env::var("VITE_VOCAL_SEP_CONFIG_PATH"))
        .ok()
        .map(PathBuf::from)
        .filter(|p| p.exists())
}

struct StereoResampler {
    left: FftFixedIn<f32>,
    right: FftFixedIn<f32>,
}

impl StereoResampler {
    fn new(input_rate: u32, output_rate: u32) -> Result<Self, String> {
        let left = FftFixedIn::<f32>::new(input_rate as usize, output_rate as usize, 1024, 1, 1)
            .map_err(|e| e.to_string())?;
        let right = FftFixedIn::<f32>::new(input_rate as usize, output_rate as usize, 1024, 1, 1)
            .map_err(|e| e.to_string())?;
        Ok(Self { left, right })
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

struct MdxStft {
    n_fft: usize,
    hop: usize,
    window: Vec<f32>,
    forward: std::sync::Arc<dyn RealToComplex<f32>>,
    inverse: std::sync::Arc<dyn ComplexToReal<f32>>,
    scratch_forward: Vec<Complex<f32>>,
    scratch_inverse: Vec<f32>,
    spectrum: Vec<Complex<f32>>,
}

fn prepare_rfft_spectrum(bins: &mut [Complex<f32>]) {
    if bins.is_empty() {
        return;
    }
    // realfft inverse requires DC and Nyquist bins to be purely real (matches PyTorch irfft).
    bins[0].im = 0.0;
    bins[bins.len() - 1].im = 0.0;
}

impl MdxStft {
    fn new(n_fft: usize, hop: usize) -> Self {
        let mut planner = RealFftPlanner::<f32>::new();
        let forward = planner.plan_fft_forward(n_fft);
        let inverse = planner.plan_fft_inverse(n_fft);
        let mut window = vec![0.0f32; n_fft];
        for (i, w) in window.iter_mut().enumerate() {
            *w = 0.5 * (1.0 - (2.0 * std::f32::consts::PI * i as f32 / n_fft as f32).cos());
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

    fn forward_channel(&mut self, audio: &[f32], frames: usize) -> Result<Vec<Vec<[f32; 2]>>, String> {
        let bins = self.n_fft / 2 + 1;
        let pad = self.n_fft / 2;
        let mut spec = vec![vec![[0.0f32; 2]; bins]; frames];
        for (frame_idx, frame) in spec.iter_mut().enumerate() {
            let center = frame_idx * self.hop;
            self.scratch_inverse.fill(0.0);
            for i in 0..self.n_fft {
                let src = center as isize + i as isize - pad as isize;
                let sample = reflect_pad_sample(audio, src);
                self.scratch_inverse[i] = sample * self.window[i];
            }
            self.forward
                .process_with_scratch(
                    &mut self.scratch_inverse,
                    &mut self.scratch_forward,
                    &mut self.spectrum,
                )
                .map_err(|e| format!("MDX STFT forward failed: {e}"))?;
            for b in 0..bins {
                frame[b] = [self.scratch_forward[b].re, self.scratch_forward[b].im];
            }
        }
        Ok(spec)
    }

    fn forward_stereo(
        &mut self,
        left: &[f32],
        right: &[f32],
        dim_t: usize,
        dim_f: usize,
    ) -> Result<Array4<f32>, String> {
        let frames = dim_t;
        let left_spec = self.forward_channel(left, frames)?;
        let right_spec = self.forward_channel(right, frames)?;
        let dim_f = dim_f.min(left_spec[0].len()).min(right_spec[0].len());
        let mut out = Array4::<f32>::zeros((1, 4, dim_f, frames));
        for t in 0..frames {
            for f in 0..dim_f {
                out[[0, 0, f, t]] = left_spec[t][f][0];
                out[[0, 1, f, t]] = left_spec[t][f][1];
                out[[0, 2, f, t]] = right_spec[t][f][0];
                out[[0, 3, f, t]] = right_spec[t][f][1];
            }
        }
        Ok(out)
    }

    fn inverse_channel(&mut self, spec: &[Vec<[f32; 2]>], out_len: usize) -> Result<Vec<f32>, String> {
        let bins = self.n_fft / 2 + 1;
        let pad = self.n_fft / 2;
        let mut out = vec![0.0f32; out_len];
        let mut window_sum = vec![0.0f32; out_len];
        for (frame_idx, frame) in spec.iter().enumerate() {
            self.scratch_forward.fill(Complex::new(0.0, 0.0));
            for (b, bin) in frame.iter().enumerate().take(bins) {
                self.scratch_forward[b] = Complex::new(bin[0], bin[1]);
            }
            prepare_rfft_spectrum(&mut self.scratch_forward);
            self.inverse
                .process_with_scratch(
                    &mut self.scratch_forward,
                    &mut self.scratch_inverse,
                    &mut self.spectrum,
                )
                .map_err(|e| format!("MDX STFT inverse failed: {e}"))?;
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
                *sample /= norm;
            }
        }
        Ok(out)
    }

    fn inverse_stereo(&mut self, spec: &Array4<f32>, out_len: usize) -> Result<(Vec<f32>, Vec<f32>), String> {
        let frames = spec.shape()[3];
        let dim_f = spec.shape()[2];
        let bins = self.n_fft / 2 + 1;
        let mut left_spec = vec![vec![[0.0f32; 2]; bins]; frames];
        let mut right_spec = vec![vec![[0.0f32; 2]; bins]; frames];
        for t in 0..frames {
            for f in 0..dim_f.min(bins) {
                left_spec[t][f] = [spec[[0, 0, f, t]], spec[[0, 1, f, t]]];
                right_spec[t][f] = [spec[[0, 2, f, t]], spec[[0, 3, f, t]]];
            }
        }
        let left = self.inverse_channel(&left_spec, out_len)?;
        let right = self.inverse_channel(&right_spec, out_len)?;
        Ok((left, right))
    }
}

use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

enum MdxNetCommand {
    Push {
        interleaved: Vec<f32>,
        channels: usize,
    },
    Reset,
    Shutdown,
}

struct MdxNetEngine {
    session: Session,
    model_path: PathBuf,
    accelerator_mode: AcceleratorMode,
    config: MdxNetConfig,
    input_name: String,
    stft: MdxStft,
    gen_size: usize,
    stream_left: Vec<f32>,
    stream_right: Vec<f32>,
    stream_primed: bool,
    pending_left: Vec<f32>,
    pending_right: Vec<f32>,
    resampler: Option<StereoResampler>,
    input_sample_rate: u32,
    accelerator: String,
    vocals_output: bool,
}

impl MdxNetEngine {
    fn new(
        model_path: &Path,
        config_path: Option<&Path>,
        input_sample_rate: u32,
    ) -> Result<Self, String> {
        ort_runtime::ensure_initialized()?;

        let config = load_config(config_path);
        let accelerator_mode = onnx_session::accelerator_mode_from_env();
        let initial_mode = match accelerator_mode {
            AcceleratorMode::Cpu => AcceleratorMode::Cpu,
            AcceleratorMode::Dml | AcceleratorMode::Auto => AcceleratorMode::Dml,
        };
        let (session, accelerator) =
            onnx_session::build_onnx_session(model_path, initial_mode, "MDX-Net")?;

        let input_name = session
            .inputs()
            .first()
            .map(|input| input.name().to_string())
            .unwrap_or_else(|| "input".to_string());

        let stem = config.primary_stem.to_ascii_lowercase();
        let vocals_output = stem.contains("vocal");

        let chunk_size = config.chunk_size;
        let trim = config.n_fft / 2;
        let gen_size = chunk_size.saturating_sub(2 * trim);
        let n_fft = config.n_fft;
        let hop_length = config.hop_length;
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
            stft: MdxStft::new(n_fft, hop_length),
            gen_size,
            stream_left: Vec::new(),
            stream_right: Vec::new(),
            stream_primed: false,
            pending_left: Vec::new(),
            pending_right: Vec::new(),
            resampler,
            input_sample_rate,
            accelerator,
            vocals_output,
        })
    }

    fn fallback_to_cpu(&mut self) -> Result<(), String> {
        if self.accelerator == "CPU" {
            return Ok(());
        }
        let (session, accelerator) = onnx_session::build_onnx_session(
            &self.model_path,
            AcceleratorMode::Cpu,
            "MDX-Net",
        )?;
        self.session = session;
        self.accelerator = accelerator;
        Ok(())
    }

    fn run_session(
        &mut self,
        spec: &Array4<f32>,
    ) -> Result<ort::session::SessionOutputs<'_>, String> {
        let input_tensor = TensorRef::from_array_view(spec.view())
            .map_err(|e| e.to_string())?;
        self.session
            .run(ort::inputs![self.input_name.as_str() => input_tensor])
            .map_err(|e| format!("MDX-Net inference failed: {e}"))
    }

    fn infer_spec(&mut self, spec: &Array4<f32>) -> Result<Array4<f32>, String> {
        let use_dml = self.accelerator == "DirectML";
        let auto_fallback = self.accelerator_mode == AcceleratorMode::Auto;
        let dim_f = self.config.dim_f;
        let dim_t = self.config.dim_t;

        let first_err = match self.run_session(spec) {
            Ok(outputs) => {
                return extract_output_spec(outputs, dim_f, dim_t);
            }
            Err(err) => err,
        };

        if use_dml && auto_fallback && onnx_session::is_oom_error(&first_err) {
            self.fallback_to_cpu()?;
            return match self.run_session(spec) {
                Ok(outputs) => extract_output_spec(outputs, dim_f, dim_t),
                Err(cpu_err) => Err(if onnx_session::is_oom_error(&cpu_err) {
                    format!("{cpu_err}\n{}", onnx_session::oom_hint("MDX-Net"))
                } else {
                    cpu_err
                }),
            };
        }

        Err(if onnx_session::is_oom_error(&first_err) {
            format!("{first_err}\n{}", onnx_session::oom_hint("MDX-Net"))
        } else {
            first_err
        })
    }

    fn predict_spec(&mut self, mix_spec: &Array4<f32>) -> Result<Array4<f32>, String> {
        if self.config.denoise {
            let mut neg = mix_spec.clone();
            for v in neg.iter_mut() {
                *v = -*v;
            }
            let pos = self.infer_spec(mix_spec)?;
            let neg_out = self.infer_spec(&neg)?;
            let mut out = pos.clone();
            for (dst, (&p, &n)) in out.iter_mut().zip(pos.iter().zip(neg_out.iter())) {
                *dst = p * 0.5 - n * 0.5;
            }
            Ok(out)
        } else {
            self.infer_spec(mix_spec)
        }
    }

    fn reset_stream(&mut self) {
        self.stream_left.clear();
        self.stream_right.clear();
        self.stream_primed = false;
        self.pending_left.clear();
        self.pending_right.clear();
    }

    fn push_interleaved(&mut self, interleaved: &[f32], channels: usize) -> Result<Vec<f32>, String> {
        let (mut left, mut right) = audio_util::deinterleave(interleaved, channels);
        if let Some(resampler) = &mut self.resampler {
            (left, right) = resampler.process(&left, &right)?;
        } else if self.input_sample_rate != TARGET_SAMPLE_RATE && channels > 0 {
            let ratio = TARGET_SAMPLE_RATE as f32 / self.input_sample_rate as f32;
            left = audio_util::resample_linear(&left, ratio);
            right = audio_util::resample_linear(&right, ratio);
        }

        self.stream_left.extend_from_slice(&left);
        self.stream_right.extend_from_slice(&right);
        if !self.stream_primed {
            let trim = self.config.n_fft / 2;
            self.stream_left.splice(0..0, std::iter::repeat(0.0).take(trim));
            self.stream_right.splice(0..0, std::iter::repeat(0.0).take(trim));
            self.stream_primed = true;
        }

        let mut emitted = Vec::new();
        while self.stream_left.len() >= self.config.chunk_size {
            let chunk_l = self.stream_left[..self.config.chunk_size].to_vec();
            let chunk_r = self.stream_right[..self.config.chunk_size].to_vec();
            let (out_l, out_r) = self.process_chunk(&chunk_l, &chunk_r)?;
            self.pending_left.extend_from_slice(&out_l);
            self.pending_right.extend_from_slice(&out_r);
            self.stream_left.drain(..self.gen_size);
            self.stream_right.drain(..self.gen_size);
        }

        if !self.pending_left.is_empty() {
            let out_l = std::mem::take(&mut self.pending_left);
            let out_r = std::mem::take(&mut self.pending_right);
            emitted.extend(audio_util::interleave(&out_l, &out_r));
        }

        Ok(emitted)
    }

    fn process_chunk(&mut self, left: &[f32], right: &[f32]) -> Result<(Vec<f32>, Vec<f32>), String> {
        let mut mix_spec = self.stft.forward_stereo(
            left,
            right,
            self.config.dim_t,
            self.config.dim_f,
        )?;
        preprocess_mix_spec(&mut mix_spec, self.config.zero_low_bins);
        let stem_spec = self.predict_spec(&mix_spec)?;

        let (stem_l, stem_r) = self
            .stft
            .inverse_stereo(&stem_spec, left.len())?;

        let comp = self.config.compensation;
        let (inst_l, inst_r) = if self.vocals_output {
            let mut il = vec![0.0f32; left.len()];
            let mut ir = vec![0.0f32; right.len()];
            for i in 0..left.len() {
                il[i] = left[i] - stem_l[i] * comp;
                ir[i] = right[i] - stem_r[i] * comp;
            }
            (il, ir)
        } else {
            let mut il = stem_l;
            let mut ir = stem_r;
            for i in 0..left.len() {
                il[i] *= comp;
                ir[i] *= comp;
            }
            (il, ir)
        };

        let trim = self.config.n_fft / 2;
        let end = left.len().saturating_sub(trim);
        let out_l = inst_l[trim..end].to_vec();
        let out_r = inst_r[trim..end].to_vec();
        Ok((out_l, out_r))
    }
}

pub struct MdxNetProcessor {
    cmd_tx: SyncSender<MdxNetCommand>,
    out_rx: Receiver<Vec<f32>>,
    err_rx: Receiver<String>,
    accelerator: Arc<Mutex<String>>,
    infer_thread: Option<JoinHandle<()>>,
}

impl MdxNetProcessor {
    pub fn new(
        model_path: &Path,
        config_path: Option<&Path>,
        input_sample_rate: u32,
    ) -> Result<Self, String> {
        let engine = MdxNetEngine::new(model_path, config_path, input_sample_rate)?;
        let accelerator = Arc::new(Mutex::new(engine.accelerator.clone()));
        let (cmd_tx, cmd_rx) = mpsc::sync_channel(8);
        let (out_tx, out_rx) = mpsc::channel();
        let (err_tx, err_rx) = mpsc::channel();
        let accel_for_thread = Arc::clone(&accelerator);

        let infer_thread = thread::Builder::new()
            .name("mdx-net-infer".into())
            .spawn(move || {
                let mut engine = engine;
                while let Ok(cmd) = cmd_rx.recv() {
                    match cmd {
                        MdxNetCommand::Push {
                            interleaved,
                            channels,
                        } => match engine.push_interleaved(&interleaved, channels) {
                            Ok(emitted) => {
                                if !emitted.is_empty() {
                                    let _ = out_tx.send(emitted);
                                }
                                *accel_for_thread.lock().unwrap() = engine.accelerator.clone();
                            }
                            Err(err) => {
                                *accel_for_thread.lock().unwrap() = engine.accelerator.clone();
                                let _ = err_tx.send(err);
                            }
                        },
                        MdxNetCommand::Reset => engine.reset_stream(),
                        MdxNetCommand::Shutdown => break,
                    }
                }
            })
            .map_err(|e| e.to_string())?;

        Ok(Self {
            cmd_tx,
            out_rx,
            err_rx,
            accelerator,
            infer_thread: Some(infer_thread),
        })
    }

    pub fn accelerator(&self) -> String {
        self.accelerator.lock().unwrap().clone()
    }

    pub fn gpu_accelerated(&self) -> bool {
        self.accelerator.lock().unwrap().as_str() == "DirectML"
    }

    pub fn reset_stream(&mut self) {
        let _ = self.cmd_tx.send(MdxNetCommand::Reset);
        while self.out_rx.try_recv().is_ok() {}
    }

    pub fn push_interleaved(&mut self, interleaved: &[f32], channels: usize) -> Result<Vec<f32>, String> {
        self.cmd_tx
            .send(MdxNetCommand::Push {
                interleaved: interleaved.to_vec(),
                channels,
            })
            .map_err(|e| e.to_string())?;

        if let Ok(err) = self.err_rx.try_recv() {
            return Err(err);
        }

        let mut emitted = Vec::new();
        while let Ok(chunk) = self.out_rx.try_recv() {
            emitted.extend(chunk);
        }
        Ok(emitted)
    }
}

impl Drop for MdxNetProcessor {
    fn drop(&mut self) {
        let _ = self.cmd_tx.send(MdxNetCommand::Shutdown);
        if let Some(handle) = self.infer_thread.take() {
            let _ = handle.join();
        }
    }
}
