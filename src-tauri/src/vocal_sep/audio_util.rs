pub const TARGET_SAMPLE_RATE: u32 = 44100;

pub fn deinterleave(interleaved: &[f32], channels: usize) -> (Vec<f32>, Vec<f32>) {
    let ch = channels.max(1);
    let frames = interleaved.len() / ch;
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    for frame in 0..frames {
        let base = frame * ch;
        left.push(interleaved[base]);
        right.push(if ch >= 2 {
            interleaved[base + 1]
        } else {
            interleaved[base]
        });
    }
    (left, right)
}

pub fn interleave(left: &[f32], right: &[f32]) -> Vec<f32> {
    let len = left.len().min(right.len());
    let mut out = Vec::with_capacity(len * 2);
    for i in 0..len {
        out.push(left[i]);
        out.push(right[i]);
    }
    out
}

pub fn resample_linear(input: &[f32], ratio: f32) -> Vec<f32> {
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
