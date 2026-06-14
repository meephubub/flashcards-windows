use std::sync::atomic::{AtomicU64, Ordering};

const RMS_WINDOW: usize = 2048;
const GROWTH_THRESHOLD: f32 = 2.8;
const HIGH_RMS_THRESHOLD: f32 = 0.12;
const COOLDOWN_FRAMES: u32 = 48;

pub struct InterferenceGuard {
    capture_rms: f32,
    prev_capture_rms: f32,
    playback_rms: f32,
    cooldown: u32,
    mute_frames_remaining: u32,
    pub events: AtomicU64,
    growth_streak: u8,
}

impl InterferenceGuard {
    pub fn new() -> Self {
        Self {
            capture_rms: 0.0,
            prev_capture_rms: 0.0,
            playback_rms: 0.0,
            cooldown: 0,
            mute_frames_remaining: 0,
            events: AtomicU64::new(0),
            growth_streak: 0,
        }
    }

    pub fn observe_frame(&mut self, capture: &[f32], playback: &[f32]) -> InterferenceAction {
        if self.mute_frames_remaining > 0 {
            self.mute_frames_remaining -= 1;
            return InterferenceAction::Mute;
        }

        if self.cooldown > 0 {
            self.cooldown -= 1;
        }

        self.prev_capture_rms = self.capture_rms;
        self.capture_rms = rms(capture);
        self.playback_rms = rms(playback);

        if self.cooldown == 0 && self.playback_rms > 0.02 {
            let growing = self.capture_rms > self.prev_capture_rms * GROWTH_THRESHOLD;
            let loud = self.capture_rms > HIGH_RMS_THRESHOLD;
            let coupled = self.capture_rms > self.playback_rms * 1.35;

            if growing && loud && coupled {
                self.growth_streak = self.growth_streak.saturating_add(1);
            } else {
                self.growth_streak = 0;
            }

            if self.growth_streak >= 3 {
                self.growth_streak = 0;
                self.cooldown = COOLDOWN_FRAMES;
                self.mute_frames_remaining = 12;
                self.events.fetch_add(1, Ordering::SeqCst);
                return InterferenceAction::FlushAndMute;
            }
        }

        InterferenceAction::Continue
    }

    pub fn force_refresh(&mut self) {
        self.cooldown = COOLDOWN_FRAMES;
        self.mute_frames_remaining = 12;
        self.growth_streak = 0;
        self.events.fetch_add(1, Ordering::SeqCst);
    }

    pub fn event_count(&self) -> u64 {
        self.events.load(Ordering::SeqCst)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InterferenceAction {
    Continue,
    Mute,
    FlushAndMute,
}

fn rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let take = samples.len().min(RMS_WINDOW);
    let slice = &samples[samples.len() - take..];
    let energy: f32 = slice.iter().map(|s| s * s).sum();
    (energy / take as f32).sqrt()
}
