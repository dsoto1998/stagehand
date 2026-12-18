//! Track loudness (EBU R128 / ITU-R BS.1770 integrated loudness) and the
//! per-track gain stage the engine uses to play every song at an even level.

use rodio::Source;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// One biquad section (direct form I), coefficients normalised so a0 = 1.
#[derive(Clone, Copy)]
struct Biquad {
    b: [f64; 3],
    a: [f64; 3],
    x: [f64; 2],
    y: [f64; 2],
}

impl Biquad {
    fn new(b: [f64; 3], a: [f64; 3]) -> Self {
        Self { b, a, x: [0.0; 2], y: [0.0; 2] }
    }
    fn run(&mut self, x0: f64) -> f64 {
        let y0 = self.b[0] * x0 + self.b[1] * self.x[0] + self.b[2] * self.x[1]
            - self.a[1] * self.y[0] - self.a[2] * self.y[1];
        self.x = [x0, self.x[0]];
        self.y = [y0, self.y[0]];
        y0
    }
}

/// BS.1770 K-weighting (high-shelf pre-filter + RLB high-pass) for any sample
/// rate, using the analog prototypes from libebur128.
fn k_weighting(rate: f64) -> (Biquad, Biquad) {
    let (f0, g, q) = (1681.974450955533, 3.999843853973347, 0.7071752369554196);
    let k = (std::f64::consts::PI * f0 / rate).tan();
    let vh = 10f64.powf(g / 20.0);
    let vb = vh.powf(0.4996667741545416);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Biquad::new(
        [(vh + vb * k / q + k * k) / a0, 2.0 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0],
        [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
    );
    let (f0, q) = (38.13547087602444, 0.5003270373238773);
    let k = (std::f64::consts::PI * f0 / rate).tan();
    let a0 = 1.0 + k / q + k * k;
    let hp = Biquad::new([1.0, -2.0, 1.0], [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0]);
    (shelf, hp)
}

/// Integrated loudness in LUFS of interleaved samples, or `None` when the audio
/// is silent (every 400 ms block below the -70 LUFS absolute gate). Channels
/// beyond the first two are weighted 1.0 too (surround weights don't apply to
/// music files here).
pub fn integrated_lufs(samples: &[f32], channels: usize, sample_rate: u32) -> Option<f64> {
    if channels == 0 || sample_rate == 0 { return None; }
    let frames = samples.len() / channels;
    let rate = sample_rate as f64;
    let mut filters: Vec<(Biquad, Biquad)> = (0..channels).map(|_| k_weighting(rate)).collect();
    // Mean square per 100 ms step, summed over channels.
    let step = (rate * 0.1).round() as usize;
    if step == 0 || frames < step * 4 { return None; }
    let mut steps = Vec::with_capacity(frames / step + 1);
    let mut acc = 0.0f64;
    let mut n = 0usize;
    for f in 0..frames {
        let base = f * channels;
        for (c, (shelf, hp)) in filters.iter_mut().enumerate() {
            let y = hp.run(shelf.run(samples[base + c] as f64));
            acc += y * y;
        }
        n += 1;
        if n == step {
            steps.push(acc / step as f64);
            acc = 0.0;
            n = 0;
        }
    }
    // 400 ms blocks with 75 % overlap = 4 consecutive 100 ms steps.
    let blocks: Vec<f64> = steps.windows(4).map(|w| w.iter().sum::<f64>() / 4.0).collect();
    let lufs = |ms: f64| -0.691 + 10.0 * ms.log10();
    let above_abs: Vec<f64> = blocks.iter().copied().filter(|&ms| ms > 0.0 && lufs(ms) > -70.0).collect();
    if above_abs.is_empty() { return None; }
    let rel_gate = lufs(above_abs.iter().sum::<f64>() / above_abs.len() as f64) - 10.0;
    let gated: Vec<f64> = above_abs.into_iter().filter(|&ms| lufs(ms) > rel_gate).collect();
    if gated.is_empty() { return None; }
    Some(lufs(gated.iter().sum::<f64>() / gated.len() as f64))
}

/// Largest absolute sample value (0.0..).
pub fn sample_peak(samples: &[f32]) -> f32 {
    samples.iter().fold(0.0f32, |m, s| m.max(s.abs()))
}

/// Multiplies a source by the engine's current track gain (f32 bits in an
/// atomic, set per song). The gain is read after the inner sample so a segue
/// source can switch it in `on_start` and apply it from its very first sample;
/// a fresh wrapper snaps to the gain, later changes ramp (~20 ms) to avoid clicks.
pub struct TrackGain<S: Source<Item = f32>> {
    inner: S,
    gain: Arc<AtomicU32>,
    cur: Option<f32>,
}

impl<S: Source<Item = f32>> TrackGain<S> {
    pub fn new(inner: S, gain: Arc<AtomicU32>) -> Self {
        Self { inner, gain, cur: None }
    }
}

impl<S: Source<Item = f32>> Iterator for TrackGain<S> {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        let s = self.inner.next()?;
        let target = f32::from_bits(self.gain.load(Ordering::Relaxed));
        let g = match self.cur {
            None => target,
            Some(c) => c + (target - c) * 0.0012,
        };
        self.cur = Some(g);
        Some(s * g)
    }
}

impl<S: Source<Item = f32>> Source for TrackGain<S> {
    fn current_frame_len(&self) -> Option<usize> { self.inner.current_frame_len() }
    fn channels(&self) -> u16 { self.inner.channels() }
    fn sample_rate(&self) -> u32 { self.inner.sample_rate() }
    fn total_duration(&self) -> Option<Duration> { self.inner.total_duration() }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(freq: f64, amp: f32, secs: f64, rate: u32, channels: usize) -> Vec<f32> {
        let n = (secs * rate as f64) as usize;
        let mut out = Vec::with_capacity(n * channels);
        for i in 0..n {
            let v = amp * (2.0 * std::f64::consts::PI * freq * i as f64 / rate as f64).sin() as f32;
            for _ in 0..channels { out.push(v); }
        }
        out
    }

    #[test]
    fn full_scale_1k_sine_in_one_channel_reads_minus_3_lufs() {
        // BS.1770 reference: a 0 dBFS 997 Hz sine in one channel reads -3.01 LUFS;
        // in both channels of a stereo pair it reads ~0 LUFS.
        for rate in [44100u32, 48000, 96000] {
            let both = sine(997.0, 1.0, 5.0, rate, 2);
            let left: Vec<f32> = both.iter().enumerate().map(|(i, &v)| if i % 2 == 0 { v } else { 0.0 }).collect();
            let l = integrated_lufs(&left, 2, rate).unwrap();
            assert!((l - -3.01).abs() < 0.1, "rate {rate} left only: {l}");
            let b = integrated_lufs(&both, 2, rate).unwrap();
            assert!(b.abs() < 0.1, "rate {rate} both: {b}");
        }
    }

    #[test]
    fn minus_20_db_reads_20_lower() {
        let a = integrated_lufs(&sine(997.0, 1.0, 5.0, 48000, 2), 2, 48000).unwrap();
        let b = integrated_lufs(&sine(997.0, 0.1, 5.0, 48000, 2), 2, 48000).unwrap();
        assert!(((a - b) - 20.0).abs() < 0.05, "{a} vs {b}");
    }

    #[test]
    fn silence_has_no_loudness_and_gating_ignores_it() {
        assert!(integrated_lufs(&vec![0.0; 48000 * 2 * 5], 2, 48000).is_none());
        // Loud tone followed by an equal length of silence: gating keeps the tone's level.
        let mut s = sine(997.0, 1.0, 5.0, 48000, 2);
        let tone = integrated_lufs(&s, 2, 48000).unwrap();
        s.extend(std::iter::repeat(0.0).take(48000 * 2 * 5));
        let both = integrated_lufs(&s, 2, 48000).unwrap();
        // Only the blocks straddling the edge pull it down a little; plain
        // averaging would read 3 dB lower.
        assert!((tone - both).abs() < 0.3, "{tone} vs {both}");
    }

    /// Manual check against real files: set STAGEHAND_LUFS_FILES to `;`-separated
    /// paths, run with `--ignored --nocapture`, compare with ffmpeg's ebur128 filter.
    #[test]
    #[ignore]
    fn print_real_file_loudness() {
        let list = std::env::var("STAGEHAND_LUFS_FILES").unwrap_or_default();
        for p in list.split(';').filter(|p| !p.is_empty()) {
            let t = std::time::Instant::now();
            let a = crate::audio::decode_file_audio(p).unwrap();
            let l = integrated_lufs(&a.samples, a.channels as usize, a.sample_rate);
            println!("{:?} LUFS  peak {:.3}  {} ms  {}", l, sample_peak(&a.samples), t.elapsed().as_millis(), p);
        }
    }

    #[test]
    fn track_gain_snaps_then_ramps() {
        let g = Arc::new(AtomicU32::new(0.5f32.to_bits()));
        let src = rodio::buffer::SamplesBuffer::new(1, 48000, vec![1.0f32; 48000]);
        let mut tg = TrackGain::new(src, g.clone());
        assert_eq!(tg.next(), Some(0.5));
        g.store(1.0f32.to_bits(), Ordering::Relaxed);
        let second = tg.next().unwrap();
        assert!(second > 0.5 && second < 0.51, "ramps, no step: {second}");
        let last = tg.by_ref().take(4800).last().unwrap();
        assert!((last - 1.0).abs() < 0.01, "reaches target in ~100 ms: {last}");
    }
}
