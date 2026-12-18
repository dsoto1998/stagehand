use std::io::Cursor;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::Duration;
use parking_lot::Mutex;
use rodio::{OutputStream, OutputStreamHandle, Sink, Source};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use crate::vst_host::VstHost; // chain element type stored in vst_chain
use crate::loudness::TrackGain;

// ── !Send OutputStream wrapper ───────────────────────────────────────────────
struct SendStream { _stream: OutputStream }
unsafe impl Send for SendStream {}
unsafe impl Sync for SendStream {}

// ── Rubberband C FFI ─────────────────────────────────────────────────────────
#[repr(C)]
struct RbOpaque {
    _private: [u8; 0],
}

extern "C" {
    fn rubberband_new(
        sample_rate: u32, channels: u32, options: i32,
        time_ratio: f64, pitch_scale: f64,
    ) -> *mut RbOpaque;
    fn rubberband_delete(state: *mut RbOpaque);
    fn rubberband_reset(state: *mut RbOpaque);
    fn rubberband_get_samples_required(state: *const RbOpaque) -> u32;
    fn rubberband_process(
        state: *mut RbOpaque, input: *const *const f32,
        samples: u32, r#final: i32,
    );
    fn rubberband_available(state: *const RbOpaque) -> i32;
    fn rubberband_retrieve(
        state: *const RbOpaque, output: *const *mut f32,
        samples: u32,
    ) -> u32;
}

const RB_OPT_REALTIME: i32 = 0x00000001;
const RB_OPT_THREADING_NEVER: i32 = 0x00010000;

struct RbHandle(*mut RbOpaque);
unsafe impl Send for RbHandle {}
impl Drop for RbHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { rubberband_delete(self.0); }
        }
    }
}

// ── Shared loop state (lock-free for audio thread) ───────────────────────────
pub struct LoopState {
    pub enabled: AtomicBool,
    pub start_us: AtomicU64,
    pub end_us: AtomicU64,
}

impl LoopState {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            enabled: AtomicBool::new(false),
            start_us: AtomicU64::new(0),
            end_us: AtomicU64::new(0),
        })
    }
}

// ── Pre-decoded audio buffer ─────────────────────────────────────────────────
pub(crate) struct DecodedAudio {
    pub samples: Vec<f32>,   // interleaved, all channels
    pub channels: u16,
    pub sample_rate: u32,
}

// ── Prefetch cache entry ──────────────────────────────────────────────────────
pub struct PrefetchEntry {
    pub track_id: String,
    pub raw_bytes: Arc<[u8]>,
    pub(crate) audio: Arc<DecodedAudio>,
    pub peaks: Vec<f32>,
    pub duration: f64,
}

impl PrefetchEntry {
    pub fn new(
        track_id: String,
        raw_bytes: Vec<u8>,
        samples: Vec<f32>,
        channels: u16,
        sample_rate: u32,
        peaks: Vec<f32>,
        duration: f64,
    ) -> Self {
        Self {
            track_id,
            raw_bytes: raw_bytes.into(),
            audio: Arc::new(DecodedAudio { samples, channels, sample_rate }),
            peaks,
            duration,
        }
    }

    /// Approximate resident size: decoded f32 PCM plus the raw file bytes.
    pub fn size_bytes(&self) -> usize {
        self.audio.samples.len() * std::mem::size_of::<f32>() + self.raw_bytes.len()
    }
}

/// Byte budget for decoded songs kept in memory. A 4-minute 44.1 kHz stereo
/// track is ~85 MB of f32 PCM (+ its file bytes), so 1 GiB holds roughly a
/// full 8-song set. Oldest-used songs are evicted first once over budget.
pub const DECODE_CACHE_BUDGET_BYTES: usize = 1024 * 1024 * 1024;

/// Releases a track's in-flight decode claim when the decode thread ends,
/// whether it finished, errored or bailed early.
struct InflightGuard {
    cache: Arc<Mutex<DecodeCache>>,
    track_id: Option<String>,
    active: bool,
}
impl Drop for InflightGuard {
    fn drop(&mut self) {
        if self.active {
            if let Some(t) = &self.track_id { self.cache.lock().end_decode(t); }
        }
    }
}

/// LRU cache of fully decoded tracks, bounded by bytes rather than count (song
/// sizes vary ~10x between a 3-minute MP3 and a 10-minute 96 kHz WAV).
/// `entries` is ordered least- to most-recently used. The newest entry is always
/// kept, even if it alone exceeds the budget. Evicted entries that are still
/// playing stay alive through their `Arc` until playback moves on.
pub struct DecodeCache {
    entries: Vec<Arc<PrefetchEntry>>,
    /// Track ids with a decode currently running, so a prefetch and a load of
    /// the same song don't both hold a full decode in memory at once.
    inflight: Vec<String>,
    budget: usize,
}

impl DecodeCache {
    pub fn new(budget: usize) -> Self {
        Self { entries: Vec::new(), inflight: Vec::new(), budget }
    }

    pub fn contains(&self, track_id: &str) -> bool {
        self.entries.iter().any(|e| e.track_id == track_id)
    }

    /// Look up a track and mark it most-recently used.
    pub fn get(&mut self, track_id: &str) -> Option<Arc<PrefetchEntry>> {
        let idx = self.entries.iter().position(|e| e.track_id == track_id)?;
        let entry = self.entries.remove(idx);
        self.entries.push(Arc::clone(&entry));
        Some(entry)
    }

    pub fn insert(&mut self, entry: Arc<PrefetchEntry>) {
        self.entries.retain(|e| e.track_id != entry.track_id);
        self.entries.push(entry);
        while self.entries.len() > 1 && self.total_bytes() > self.budget {
            let evicted = self.entries.remove(0);
            log::info!("[stagehand] decode cache: evicted {} ({} MB)", evicted.track_id, evicted.size_bytes() / (1024 * 1024));
        }
    }

    /// Drop a track's decode (file replaced/relocated/deleted).
    pub fn remove(&mut self, track_id: &str) {
        self.entries.retain(|e| e.track_id != track_id);
    }

    /// Claim a decode slot for `track_id`; false if one is already running.
    pub fn begin_decode(&mut self, track_id: &str) -> bool {
        if self.inflight.iter().any(|t| t == track_id) { return false; }
        self.inflight.push(track_id.to_string());
        true
    }

    pub fn end_decode(&mut self, track_id: &str) {
        self.inflight.retain(|t| t != track_id);
    }

    pub fn total_bytes(&self) -> usize {
        self.entries.iter().map(|e| e.size_bytes()).sum()
    }
}

/// A separated track ready to play: everything-but-guitar, the guitar stem, peaks of the full mix.
pub struct PreparedStems {
    pub(crate) rest: Arc<DecodedAudio>,
    pub(crate) guitar: Arc<DecodedAudio>,
    pub peaks: Vec<f32>,
    pub duration: f64,
}

struct StemsMemo {
    key: String,
    prepared: PreparedStems,
}

// ── Public API types ─────────────────────────────────────────────────────────
#[derive(Debug, Clone, Serialize)]
pub struct LoadResult {
    pub duration: f64,
    pub sample_rate: u32,
    pub peaks: Vec<f32>,
}

// ── StreamingSource — symphonia-based immediate playback (no full pre-decode) ──
// Item = f32; works for all formats including M4A/AAC (rodio::Decoder panics on those).
struct StreamingSource {
    raw: Arc<[u8]>,
    format: Box<dyn symphonia::core::formats::FormatReader>,
    decoder: Box<dyn symphonia::core::codecs::Decoder>,
    track_id: u32,
    channels: u16,
    sample_rate: u32,
    sample_buf: Vec<f32>,
    buf_pos: usize,
    current_frame: u64,
    frame_counter: Arc<AtomicU64>,
    ended: Arc<AtomicBool>,
    loop_state: Arc<LoopState>,
    inside_loop_region: bool,
}

unsafe impl Send for StreamingSource {}

impl StreamingSource {
    fn new(
        raw: Arc<[u8]>,
        offset_secs: f64,
        sample_rate: u32,
        channels: u16,
        loop_state: Arc<LoopState>,
        frame_counter: Arc<AtomicU64>,
        ended: Arc<AtomicBool>,
    ) -> Result<Self, String> {
        use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
        use symphonia::core::formats::FormatOptions;
        use symphonia::core::io::MediaSourceStream;
        use symphonia::core::meta::MetadataOptions;

        let hint = make_hint(&raw);
        let mss = MediaSourceStream::new(
            Box::new(Cursor::new((*raw).to_vec())),
            Default::default(),
        );
        let mut probed = symphonia::default::get_probe()
            .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
            .map_err(|e| format!("Probe failed: {e}"))?;

        let track = probed.format.tracks()
            .iter()
            .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
            .ok_or("No audio track found")?;

        let track_id = track.id;
        let sr = track.codec_params.sample_rate.unwrap_or(sample_rate);
        let ch = track.codec_params.channels.map(|c| c.count() as u16).unwrap_or(channels);

        let mut decoder = symphonia::default::get_codecs()
            .make(&track.codec_params, &DecoderOptions::default())
            .map_err(|e| format!("Codec init failed: {e}"))?;

        let start_frame = (offset_secs * sr as f64) as u64;
        if offset_secs > 0.0 {
            use symphonia::core::formats::{SeekMode, SeekTo};
            use symphonia::core::units::Time;
            let time = Time { seconds: offset_secs as u64, frac: offset_secs.fract() };
            let _ = probed.format.seek(SeekMode::Accurate, SeekTo::Time { time, track_id: None });
            decoder.reset();
        }

        frame_counter.store(start_frame, Ordering::SeqCst);
        ended.store(false, Ordering::SeqCst);

        Ok(Self {
            raw,
            format: probed.format,
            decoder,
            track_id,
            channels: ch,
            sample_rate: sr,
            sample_buf: Vec::new(),
            buf_pos: 0,
            current_frame: start_frame,
            frame_counter,
            ended,
            loop_state,
            inside_loop_region: false,
        })
    }

    fn seek_to(&mut self, secs: f64) {
        use symphonia::core::formats::{SeekMode, SeekTo};
        use symphonia::core::units::Time;
        let secs = secs.max(0.0);
        let time = Time { seconds: secs as u64, frac: secs.fract() };
        if self.format.seek(SeekMode::Accurate, SeekTo::Time { time, track_id: None }).is_ok() {
            self.decoder.reset();
        } else {
            // Rebuild reader from raw bytes (formats without a seek index)
            use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
            use symphonia::core::formats::FormatOptions;
            use symphonia::core::io::MediaSourceStream;
            use symphonia::core::meta::MetadataOptions;
            let hint = make_hint(&self.raw);
            let mss = MediaSourceStream::new(
                Box::new(Cursor::new((*self.raw).to_vec())),
                Default::default(),
            );
            if let Ok(mut probed) = symphonia::default::get_probe()
                .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
            {
                if let Some(track) = probed.format.tracks()
                    .iter()
                    .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
                {
                    if let Ok(dec) = symphonia::default::get_codecs()
                        .make(&track.codec_params, &DecoderOptions::default())
                    {
                        let _ = probed.format.seek(SeekMode::Accurate, SeekTo::Time { time, track_id: None });
                        self.format = probed.format;
                        self.decoder = dec;
                    }
                }
            }
        }
        self.sample_buf.clear();
        self.buf_pos = 0;
        self.current_frame = (secs * self.sample_rate as f64) as u64;
        self.frame_counter.store(self.current_frame, Ordering::SeqCst);
        self.inside_loop_region = false;
    }

    fn fill_buf(&mut self) -> bool {
        use symphonia::core::audio::SampleBuffer;
        use symphonia::core::errors::Error as SE;
        loop {
            let packet = match self.format.next_packet() {
                Ok(p) => p,
                Err(SE::IoError(ref e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                    return false;
                }
                Err(SE::ResetRequired) => { self.decoder.reset(); continue; }
                Err(_) => return false,
            };
            if packet.track_id() != self.track_id { continue; }
            match self.decoder.decode(&packet) {
                Ok(decoded) => {
                    let spec = *decoded.spec();
                    let mut buf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
                    buf.copy_interleaved_ref(decoded);
                    self.sample_buf = buf.samples().to_vec();
                    self.buf_pos = 0;
                    return true;
                }
                Err(SE::DecodeError(_)) => continue,
                Err(_) => return false,
            }
        }
    }
}

impl Iterator for StreamingSource {
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        // Loop boundary check
        if self.loop_state.enabled.load(Ordering::Relaxed) {
            let end_us = self.loop_state.end_us.load(Ordering::Relaxed);
            let end_frame = (end_us as f64 / 1_000_000.0 * self.sample_rate as f64) as u64;
            if end_frame > 0 {
                if self.current_frame < end_frame {
                    self.inside_loop_region = true;
                } else if self.inside_loop_region {
                    let start_us = self.loop_state.start_us.load(Ordering::Relaxed);
                    self.seek_to(start_us as f64 / 1_000_000.0);
                }
            }
        }

        // Refill buffer if exhausted
        if self.buf_pos >= self.sample_buf.len() {
            if !self.fill_buf() {
                if self.loop_state.enabled.load(Ordering::Relaxed) {
                    let start_us = self.loop_state.start_us.load(Ordering::Relaxed);
                    self.seek_to(start_us as f64 / 1_000_000.0);
                    self.inside_loop_region = false;
                    if !self.fill_buf() {
                        self.ended.store(true, Ordering::SeqCst);
                        return None;
                    }
                } else {
                    self.ended.store(true, Ordering::SeqCst);
                    return None;
                }
            }
        }

        let sample = self.sample_buf[self.buf_pos];
        self.buf_pos += 1;
        if self.channels > 0 && self.buf_pos % self.channels as usize == 0 {
            self.current_frame += 1;
            self.frame_counter.store(self.current_frame, Ordering::Relaxed);
        }
        Some(sample)
    }
}

impl Source for StreamingSource {
    fn current_frame_len(&self) -> Option<usize> { None }
    fn channels(&self) -> u16 { self.channels }
    fn sample_rate(&self) -> u32 { self.sample_rate }
    fn total_duration(&self) -> Option<Duration> { None }
}

// ── RubberbandSource — used when pitch/speed ≠ default, or after background decode ──
pub struct RubberbandSource {
    audio: Arc<DecodedAudio>,
    /// Optional second stem mixed in live: output = audio + gain * guitar.
    /// Used for guitar removal/blend (`audio` = everything but guitar).
    guitar: Option<Arc<DecodedAudio>>,
    guitar_gain: Arc<AtomicU32>,
    /// Smoothed copy of the target gain; ramps toward it so moving the slider
    /// doesn't click (zipper noise) on a loud stem.
    gain_cur: f32,
    read_pos: usize,

    rb: Option<RbHandle>,
    input_done: bool,
    output_buf: Vec<f32>,
    out_pos: usize,

    loop_state: Arc<LoopState>,
    frame_counter: Arc<AtomicU64>,
    ended: Arc<AtomicBool>,
    inside_loop_region: bool,
}

unsafe impl Send for RubberbandSource {}

impl RubberbandSource {
    fn new(
        audio: Arc<DecodedAudio>,
        guitar: Option<Arc<DecodedAudio>>,
        guitar_gain: Arc<AtomicU32>,
        start_frame: usize,
        semitones: i32,
        cents: f64,
        speed: f64,
        loop_state: Arc<LoopState>,
        frame_counter: Arc<AtomicU64>,
        ended: Arc<AtomicBool>,
    ) -> Self {
        let ch = audio.channels as usize;
        let read_pos = (start_frame * ch).min(audio.samples.len());
        frame_counter.store(start_frame as u64, Ordering::SeqCst);
        ended.store(false, Ordering::SeqCst);

        let rb = if semitones != 0 || cents.abs() > 1e-4 || (speed - 1.0).abs() > 1e-4 {
            let pitch_scale = 2f64.powf((semitones as f64 + cents / 100.0) / 12.0);
            let time_ratio = 1.0 / speed;
            let options = RB_OPT_REALTIME | RB_OPT_THREADING_NEVER;
            let ptr = unsafe {
                rubberband_new(audio.sample_rate, audio.channels as u32,
                               options, time_ratio, pitch_scale)
            };
            if ptr.is_null() { None } else { Some(RbHandle(ptr)) }
        } else {
            None
        };

        let gain_cur = f32::from_bits(guitar_gain.load(Ordering::Relaxed));
        Self {
            audio,
            guitar,
            guitar_gain,
            gain_cur,
            read_pos,
            rb,
            input_done: false,
            output_buf: Vec::new(),
            out_pos: 0,
            loop_state,
            frame_counter,
            ended,
            inside_loop_region: false,
        }
    }

    /// One interleaved sample at `idx`, with the guitar stem mixed in when present.
    #[inline]
    fn sample_at(&mut self, idx: usize) -> f32 {
        let base = self.audio.samples[idx];
        match &self.guitar {
            Some(g) => {
                let target = f32::from_bits(self.guitar_gain.load(Ordering::Relaxed));
                // one-pole ramp, ~8 ms time constant at 44.1 kHz stereo
                self.gain_cur += (target - self.gain_cur) * 0.0015;
                base + self.gain_cur * g.samples.get(idx).copied().unwrap_or(0.0)
            }
            None => base,
        }
    }

    fn check_loop(&mut self) {
        if !self.loop_state.enabled.load(Ordering::Relaxed) { return; }
        let sr = self.audio.sample_rate as f64;
        let ch = (self.audio.channels as usize).max(1);
        let end_us = self.loop_state.end_us.load(Ordering::Relaxed);
        let end_sample = (end_us as f64 / 1_000_000.0 * sr) as usize * ch;
        if end_sample == 0 { return; }

        if self.read_pos < end_sample {
            self.inside_loop_region = true;
            return;
        }

        if !self.inside_loop_region { return; }

        let start_us = self.loop_state.start_us.load(Ordering::Relaxed);
        let start_sample = (start_us as f64 / 1_000_000.0 * sr) as usize * ch;
        self.read_pos = start_sample.min(self.audio.samples.len());
        let start_frame = start_sample / ch;
        self.frame_counter.store(start_frame as u64, Ordering::SeqCst);
        self.inside_loop_region = false;
        self.rb_reset();
    }

    fn rb_reset(&mut self) {
        if let Some(rb) = &self.rb {
            unsafe { rubberband_reset(rb.0); }
        }
        self.input_done = false;
        self.output_buf.clear();
        self.out_pos = 0;
    }

    fn handle_end(&mut self) {
        if self.loop_state.enabled.load(Ordering::Relaxed) {
            let sr = self.audio.sample_rate as f64;
            let ch = (self.audio.channels as usize).max(1);
            let start_us = self.loop_state.start_us.load(Ordering::Relaxed);
            let start_sample = (start_us as f64 / 1_000_000.0 * sr) as usize * ch;
            self.read_pos = start_sample.min(self.audio.samples.len());
            let start_frame = start_sample / ch;
            self.frame_counter.store(start_frame as u64, Ordering::SeqCst);
            self.rb_reset();
        } else {
            self.ended.store(true, Ordering::SeqCst);
        }
    }

    fn process_block(&mut self) {
        let rb_ptr = match &self.rb {
            Some(r) => r.0,
            None => return,
        };
        let ch = (self.audio.channels as usize).max(1);

        self.check_loop();

        if !self.input_done {
            let required = unsafe { rubberband_get_samples_required(rb_ptr) } as usize;
            let total = self.audio.samples.len();
            let avail_frames = total.saturating_sub(self.read_pos) / ch;

            if required == 0 && avail_frames > 0 {
                // RB has enough buffered; just retrieve
            } else {
                let feed_frames = required.min(avail_frames);
                let is_final = avail_frames <= required;

                if feed_frames > 0 {
                    let mut ch_bufs: Vec<Vec<f32>> = (0..ch).map(|_| Vec::with_capacity(feed_frames)).collect();
                    for f in 0..feed_frames {
                        for c in 0..ch {
                            let v = self.sample_at(self.read_pos + f * ch + c);
                            ch_bufs[c].push(v);
                        }
                    }
                    self.read_pos += feed_frames * ch;
                    // Track source position (not output frames) so position/fraction
                    // are correct at any playback speed.
                    self.frame_counter.store((self.read_pos / ch) as u64, Ordering::Relaxed);
                    let ptrs: Vec<*const f32> = ch_bufs.iter().map(|b| b.as_ptr()).collect();
                    unsafe {
                        rubberband_process(
                            rb_ptr, ptrs.as_ptr(), feed_frames as u32, is_final as i32,
                        );
                    }
                } else if is_final && avail_frames == 0 {
                    unsafe { rubberband_process(rb_ptr, std::ptr::null(), 0, 1); }
                }

                if is_final { self.input_done = true; }
            }
        }

        let avail = unsafe { rubberband_available(rb_ptr) };
        if avail > 0 {
            let avail = avail as usize;
            let mut out_bufs: Vec<Vec<f32>> = (0..ch).map(|_| vec![0.0f32; avail]).collect();
            let out_ptrs: Vec<*mut f32> = out_bufs.iter_mut().map(|b| b.as_mut_ptr()).collect();
            let got = unsafe {
                rubberband_retrieve(rb_ptr, out_ptrs.as_ptr(), avail as u32)
            } as usize;
            self.output_buf.clear();
            self.output_buf.reserve(got * ch);
            for f in 0..got {
                for c in 0..ch {
                    self.output_buf.push(out_bufs[c][f]);
                }
            }
            self.out_pos = 0;
        }
    }
}

impl Iterator for RubberbandSource {
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        let ch = (self.audio.channels as usize).max(1);

        if self.rb.is_some() {
            for _ in 0..256u16 {
                if self.out_pos < self.output_buf.len() {
                    let sample = self.output_buf[self.out_pos];
                    self.out_pos += 1;
                    return Some(sample);
                }
                let rb_ptr = self.rb.as_ref().unwrap().0;
                if self.input_done && unsafe { rubberband_available(rb_ptr) } <= 0 {
                    self.handle_end();
                    if self.ended.load(Ordering::SeqCst) {
                        return None;
                    }
                }
                self.process_block();
            }
            None
        } else {
            loop {
                self.check_loop();
                if self.read_pos < self.audio.samples.len() { break; }
                self.handle_end();
                if self.ended.load(Ordering::SeqCst) { return None; }
            }
            let sample = self.sample_at(self.read_pos);
            self.read_pos += 1;
            if self.read_pos % ch == 0 {
                self.frame_counter.fetch_add(1, Ordering::Relaxed);
            }
            Some(sample)
        }
    }
}

impl Source for RubberbandSource {
    fn current_frame_len(&self) -> Option<usize> { None }
    fn channels(&self) -> u16 { self.audio.channels }
    fn sample_rate(&self) -> u32 { self.audio.sample_rate }
    fn total_duration(&self) -> Option<Duration> { None }
}

// ── Gapless segue ─────────────────────────────────────────────────────────────
/// The next song for a gapless segue (already decoded).
pub struct QueuedTrack {
    pub track_id: String,
    pub(crate) audio: Arc<DecodedAudio>,
    pub(crate) guitar: Option<Arc<DecodedAudio>>,
    pub raw: Arc<[u8]>,
    pub duration: f64,
    pub guitar_level: Option<f32>,
    /// Loudness-normalisation gain for the next song (None = keep the current one).
    pub gain: Option<f32>,
}

/// Wraps the queued next song: on its first sample it runs `on_start` (switch
/// the engine's track state); if cancelled before starting it yields nothing.
struct SegueSource {
    inner: RubberbandSource,
    cancel: Arc<AtomicBool>,
    on_start: Option<Box<dyn FnOnce() + Send>>,
    dead: bool,
}

impl Iterator for SegueSource {
    type Item = f32;
    fn next(&mut self) -> Option<f32> {
        if self.dead { return None; }
        if let Some(f) = self.on_start.take() {
            if self.cancel.load(Ordering::SeqCst) { self.dead = true; return None; }
            f();
        }
        self.inner.next()
    }
}

impl Source for SegueSource {
    fn current_frame_len(&self) -> Option<usize> { None }
    fn channels(&self) -> u16 { self.inner.channels() }
    fn sample_rate(&self) -> u32 { self.inner.sample_rate() }
    fn total_duration(&self) -> Option<Duration> { None }
}

// ── AudioEngine ───────────────────────────────────────────────────────────────
pub struct AudioEngine {
    _stream: SendStream,
    handle: OutputStreamHandle,
    sink: Arc<Mutex<Option<Sink>>>,
    // Raw compressed bytes — for streaming playback and Decoder reconstruction
    raw_bytes: Arc<Mutex<Option<Arc<[u8]>>>>,
    // Gapless segue: the next song appended to the sink behind the current one.
    // Its cancel flag (a re-queue or seek drops it), and the track id announced
    // by `playback_segued` once it actually starts playing.
    queued_cancel: Mutex<Option<Arc<AtomicBool>>>,
    segued_flag: Arc<AtomicBool>,
    segued_id: Arc<Mutex<Option<String>>>,
    // Fully decoded samples — populated by background decode thread after play starts
    pub(crate) decoded_slot: Arc<Mutex<Option<Arc<DecodedAudio>>>>,
    // Separated guitar stem for the loaded track (stems mode), with its live mix gain
    // (f32 bits). When set, `decoded_slot` holds everything-but-guitar.
    guitar_slot: Arc<Mutex<Option<Arc<DecodedAudio>>>>,
    guitar_gain: Arc<AtomicU32>,
    // Loudness-normalisation gain for the playing song (f32 bits, 1.0 = none).
    // Every source goes through `TrackGain`, so it applies to all play paths
    // and switches on a segue's first sample (see `queue_next`).
    track_gain: Arc<AtomicU32>,
    // Last separated track's decode (see `memo_stems`)
    stems_memo: Mutex<Option<StemsMemo>>,
    // Incremented on every new track load; background threads abort if stale
    decode_generation: Arc<AtomicU64>,
    duration_us: Arc<AtomicU64>,
    is_playing: Arc<AtomicBool>,
    loop_state: Arc<LoopState>,
    frame_counter: Arc<AtomicU64>,
    audio_sr: Arc<AtomicU32>,
    audio_ch: Arc<AtomicU32>,
    ended: Arc<AtomicBool>,
    pub prefetch: Arc<Mutex<DecodeCache>>,
    /// Ordered VST3 plugin chain. Live input passes through each plugin in sequence.
    pub vst_chain: Arc<Mutex<Vec<VstHost>>>,
    /// Parked (unloaded-but-kept-alive) plugin instances, reused by path on reload.
    /// Plugin Alliance plugins (Lindell 80) keep a process-global graphics engine bound
    /// to the thread that loaded them; the engine survives FreeLibrary. Fully dropping a
    /// host (killing its worker thread + FreeLibrary) orphans that engine, so reloading
    /// the same plugin deadlocks in attached(). Instead of dropping on unload we park the
    /// host here (worker thread + DLL stay alive) and revive it on the next load of the
    /// same path. Parked hosts drop normally on app exit.
    pub vst_parked: Arc<Mutex<Vec<VstHost>>>,
    app: AppHandle,
}

impl AudioEngine {
    pub fn new(app: AppHandle) -> Result<Self, String> {
        let (stream, handle) = OutputStream::try_default()
            .map_err(|e| format!("Audio output init failed: {e}"))?;
        {
            use cpal::traits::{DeviceTrait, HostTrait};
            let name = cpal::default_host()
                .default_output_device()
                .and_then(|d| d.name().ok())
                .unwrap_or_else(|| "<unknown>".into());
            log::info!("[stagehand] audio output device (default at startup): {name}");
        }

        let sink_arc: Arc<Mutex<Option<Sink>>> = Arc::new(Mutex::new(None));
        let duration_us = Arc::new(AtomicU64::new(0));
        let is_playing = Arc::new(AtomicBool::new(false));
        let loop_state = LoopState::new();
        let frame_counter = Arc::new(AtomicU64::new(0));
        let audio_sr = Arc::new(AtomicU32::new(0));
        let audio_ch = Arc::new(AtomicU32::new(0));
        let ended = Arc::new(AtomicBool::new(false));
        let decoded_slot: Arc<Mutex<Option<Arc<DecodedAudio>>>> = Arc::new(Mutex::new(None));
        let decode_generation = Arc::new(AtomicU64::new(0));
        let segued_flag = Arc::new(AtomicBool::new(false));
        let segued_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

        {
            let sink = sink_arc.clone();
            let dur = duration_us.clone();
            let playing = is_playing.clone();
            let counter = frame_counter.clone();
            let sr_arc = audio_sr.clone();
            let ended_flag = ended.clone();
            let app_progress = app.clone();
            let seg_flag = segued_flag.clone();
            let seg_id = segued_id.clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_millis(16));
                if seg_flag.swap(false, Ordering::SeqCst) {
                    let id = seg_id.lock().take();
                    let _ = app_progress.emit("playback_segued", serde_json::json!({ "track_id": id }));
                }
                if !playing.load(Ordering::Relaxed) { continue; }

                let is_empty = sink.lock().as_ref().map_or(false, |s| s.empty());
                let dur_s = dur.load(Ordering::Relaxed) as f64 / 1_000_000.0;
                if dur_s <= 0.0 { continue; }

                if is_empty {
                    if ended_flag.load(Ordering::SeqCst) {
                        ended_flag.store(false, Ordering::SeqCst);
                        playing.store(false, Ordering::SeqCst);
                        let _ = app_progress.emit("playback_ended", serde_json::json!({}));
                    }
                } else {
                    let sr = sr_arc.load(Ordering::Relaxed);
                    let pos_s = if sr > 0 {
                        counter.load(Ordering::Relaxed) as f64 / sr as f64
                    } else { 0.0 };
                    let _ = app_progress.emit("playback_progress", serde_json::json!({
                        "position": pos_s,
                        "duration": dur_s,
                        "fraction": (pos_s / dur_s).min(1.0)
                    }));
                }
            });
        }

        Ok(Self {
            _stream: SendStream { _stream: stream },
            handle,
            sink: sink_arc,
            raw_bytes: Arc::new(Mutex::new(None)),
            queued_cancel: Mutex::new(None),
            segued_flag,
            segued_id,
            decoded_slot,
            guitar_slot: Arc::new(Mutex::new(None)),
            guitar_gain: Arc::new(AtomicU32::new(0.3f32.to_bits())),
            track_gain: Arc::new(AtomicU32::new(1.0f32.to_bits())),
            stems_memo: Mutex::new(None),
            decode_generation,
            duration_us,
            is_playing,
            loop_state,
            frame_counter,
            audio_sr,
            audio_ch,
            ended,
            prefetch: Arc::new(Mutex::new(DecodeCache::new(DECODE_CACHE_BUDGET_BYTES))),
            vst_chain: Arc::new(Mutex::new(Vec::new())),
            vst_parked: Arc::new(Mutex::new(Vec::new())),
            app,
        })
    }

    pub fn load(&self, bytes: Vec<u8>, track_id: Option<String>) -> Result<LoadResult, String> {
        self.load_impl(bytes, None, None, None, track_id)
    }

    pub fn load_cached(
        &self,
        bytes: Vec<u8>,
        peaks: Vec<f32>,
        duration: f64,
        sample_rate: u32,
        track_id: Option<String>,
    ) -> Result<LoadResult, String> {
        self.load_impl(bytes, Some(peaks), Some(duration), Some(sample_rate), track_id)
    }

    /// Heavy part of loading a separated track, done without holding the engine
    /// lock: align lengths and compute waveform peaks of the full mix.
    pub(crate) fn prepare_stems(rest: DecodedAudio, guitar: DecodedAudio) -> Result<PreparedStems, String> {
        if rest.channels != guitar.channels || rest.sample_rate != guitar.sample_rate {
            return Err("stem format mismatch".into());
        }
        let len = rest.samples.len().max(guitar.samples.len());
        let (mut rest, mut guitar) = (rest, guitar);
        rest.samples.resize(len, 0.0);
        guitar.samples.resize(len, 0.0);
        let ch = rest.channels as usize;
        let mixed: Vec<f32> = rest.samples.iter().zip(&guitar.samples).map(|(a, b)| a + b).collect();
        let peaks = compute_peaks(&mixed, ch, 600);
        let duration = (len / ch.max(1)) as f64 / rest.sample_rate as f64;
        Ok(PreparedStems { rest: Arc::new(rest), guitar: Arc::new(guitar), peaks, duration })
    }

    /// Reuse the last separated track's decode if `key` (paths + file mtimes) matches,
    /// so replays and Perform pause/resume skip two FLAC decodes.
    pub fn apply_stems_if_cached(&self, key: &str) -> Option<LoadResult> {
        let memo = self.stems_memo.lock();
        let m = memo.as_ref().filter(|m| m.key == key)?;
        let prepared = PreparedStems {
            rest: Arc::clone(&m.prepared.rest),
            guitar: Arc::clone(&m.prepared.guitar),
            peaks: m.prepared.peaks.clone(),
            duration: m.prepared.duration,
        };
        drop(memo);
        Some(self.apply_stems(prepared))
    }

    /// Make `prepared` the loaded track: `rest` is the main source, `guitar` is mixed
    /// in at the live level (see `set_guitar_level`).
    pub fn apply_stems(&self, prepared: PreparedStems) -> LoadResult {
        let sr = prepared.rest.sample_rate;
        let channels = prepared.rest.channels;
        *self.raw_bytes.lock() = Some(Arc::from(Vec::<u8>::new())); // placeholder: decoded slot is always used
        *self.decoded_slot.lock() = Some(Arc::clone(&prepared.rest));
        *self.guitar_slot.lock() = Some(Arc::clone(&prepared.guitar));
        self.decode_generation.fetch_add(1, Ordering::SeqCst);
        self.duration_us.store((prepared.duration * 1_000_000.0) as u64, Ordering::SeqCst);
        self.audio_sr.store(sr, Ordering::SeqCst);
        self.audio_ch.store(channels as u32, Ordering::SeqCst);
        LoadResult { duration: prepared.duration, sample_rate: sr, peaks: prepared.peaks }
    }

    /// Remember the most recent separated track (one entry: a pair is ~2x the song's PCM).
    pub fn memo_stems(&self, key: String, prepared: &PreparedStems) {
        *self.stems_memo.lock() = Some(StemsMemo {
            key,
            prepared: PreparedStems {
                rest: Arc::clone(&prepared.rest),
                guitar: Arc::clone(&prepared.guitar),
                peaks: prepared.peaks.clone(),
                duration: prepared.duration,
            },
        });
    }

    /// Live guitar level: 0.0 = guitar removed, 1.0 = original mix.
    pub fn set_guitar_level(&self, level: f32) {
        self.guitar_gain.store(level.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
    }

    pub fn apply_prefetch_entry(&self, entry: &PrefetchEntry) -> LoadResult {
        // Prefetch has both raw bytes and decoded audio — seek works instantly
        *self.raw_bytes.lock() = Some(Arc::clone(&entry.raw_bytes));
        *self.decoded_slot.lock() = Some(Arc::clone(&entry.audio));
        *self.guitar_slot.lock() = None;
        self.decode_generation.fetch_add(1, Ordering::SeqCst);
        self.duration_us.store((entry.duration * 1_000_000.0) as u64, Ordering::SeqCst);
        self.audio_sr.store(entry.audio.sample_rate, Ordering::SeqCst);
        self.audio_ch.store(entry.audio.channels as u32, Ordering::SeqCst);
        LoadResult {
            duration: entry.duration,
            sample_rate: entry.audio.sample_rate,
            peaks: entry.peaks.clone(),
        }
    }

    fn load_impl(
        &self,
        bytes: Vec<u8>,
        cached_peaks: Option<Vec<f32>>,
        cached_duration: Option<f64>,
        cached_sample_rate: Option<u32>,
        track_id: Option<String>,
    ) -> Result<LoadResult, String> {
        let raw: Arc<[u8]> = bytes.into();

        // Probe format for sr/channels/duration via symphonia (handles all formats, no panics).
        let (sample_rate, channels, duration) = {
            let (sr, ch, dur) = probe_symphonia(&raw)
                .map_err(|e| format!("Audio probe failed: {e}"))?;
            let sr = cached_sample_rate.unwrap_or(sr);
            let dur = cached_duration.unwrap_or(dur);
            (sr, ch, dur)
        };

        let peaks = cached_peaks.clone().unwrap_or_default();
        let emit_peaks = cached_peaks.is_none();

        // Store raw bytes; clear stale decoded audio
        *self.raw_bytes.lock() = Some(Arc::clone(&raw));
        *self.decoded_slot.lock() = None;
        *self.guitar_slot.lock() = None;
        let gen = self.decode_generation.fetch_add(1, Ordering::SeqCst) + 1;
        self.duration_us.store((duration * 1_000_000.0) as u64, Ordering::SeqCst);
        self.audio_sr.store(sample_rate, Ordering::SeqCst);
        self.audio_ch.store(channels as u32, Ordering::SeqCst);

        // Background: full decode for seek support + peaks/duration for new tracks
        let decoded_slot = Arc::clone(&self.decoded_slot);
        let gen_arc = Arc::clone(&self.decode_generation);
        let dur_arc = Arc::clone(&self.duration_us);
        let app_bg = self.app.clone();
        let cache = Arc::clone(&self.prefetch);
        // Claim the decode slot so a concurrent prefetch of this song skips.
        // (If one is already running we still decode for the live engine slot,
        // but only the claimant inserts into the cache.)
        let owns_decode = track_id.as_deref().map_or(false, |t| cache.lock().begin_decode(t));
        std::thread::spawn(move || {
            let _guard = InflightGuard { cache: Arc::clone(&cache), track_id: track_id.clone(), active: owns_decode };
            let bytes_vec: Vec<u8> = (*raw).to_vec();
            let Ok((samples, ch, sr)) = decode_to_samples(bytes_vec) else { return };
            if ch == 0 || sr == 0 { return; }
            let total_frames = samples.len() / ch as usize;
            let bg_duration = total_frames as f64 / sr as f64;
            let bg_peaks = match cached_peaks {
                Some(p) => p,
                None => compute_peaks(&samples, ch as usize, 600),
            };
            let audio = Arc::new(DecodedAudio { samples, channels: ch, sample_rate: sr });

            // Keep the decode for the next play of this song even if the user
            // has already moved on to another track — the cache is what makes
            // a replay instant. Only the live engine slots are generation-gated.
            if let (Some(tid), true) = (track_id.as_ref(), owns_decode) {
                cache.lock().insert(Arc::new(PrefetchEntry {
                    track_id: tid.clone(),
                    raw_bytes: Arc::clone(&raw),
                    audio: Arc::clone(&audio),
                    peaks: bg_peaks.clone(),
                    // Same duration the first load reported, so a cache hit
                    // doesn't shift the seek bar / loop end between plays.
                    duration: cached_duration.unwrap_or(bg_duration),
                }));
            }

            if gen_arc.load(Ordering::SeqCst) != gen { return; }
            dur_arc.store((bg_duration * 1_000_000.0) as u64, Ordering::SeqCst);
            if emit_peaks {
                let _ = app_bg.emit("peaks_ready", serde_json::json!({
                    "track_id": track_id,
                    "duration": bg_duration,
                    "peaks": bg_peaks,
                }));
            }
            *decoded_slot.lock() = Some(audio);
            log::info!("[stagehand] background decode complete, dur={:.1}s", bg_duration);
        });

        log::info!("[stagehand] load_impl: streaming ready, duration={:.1}s, peaks_cached={}", duration, !emit_peaks);
        Ok(LoadResult { duration, sample_rate, peaks })
    }

    pub fn play_with_params(
        &self,
        offset_secs: f64,
        semitones: i32,
        cents: f64,
        speed: f64,
        volume: f32,
    ) -> Result<(), String> {
        self.stop_sink();
        self.ended.store(false, Ordering::SeqCst);

        let sr = self.audio_sr.load(Ordering::Relaxed);
        let ch = self.audio_ch.load(Ordering::Relaxed) as u16;
        if sr == 0 || ch == 0 {
            return Err("Audio format not ready (sample_rate or channels unknown)".into());
        }

        let use_rb = semitones != 0 || cents.abs() > 1e-4 || (speed - 1.0).abs() > 1e-4;

        if use_rb {
            // Need fully decoded audio — wait for background decode if in progress
            let decoded = {
                let d = self.decoded_slot.lock().clone();
                if let Some(d) = d {
                    d
                } else {
                    drop(d);
                    let mut waited_ms = 0u32;
                    loop {
                        std::thread::sleep(Duration::from_millis(50));
                        waited_ms += 50;
                        let d = self.decoded_slot.lock().clone();
                        if let Some(d) = d { break d; }
                        if waited_ms >= 5000 {
                            return Err("Audio decode timeout".into());
                        }
                    }
                }
            };
            let sr = decoded.sample_rate;
            let start_frame = (offset_secs * sr as f64) as usize;
            let source = RubberbandSource::new(
                decoded, self.guitar_slot.lock().clone(), self.guitar_gain.clone(), start_frame, semitones, cents, speed,
                self.loop_state.clone(), self.frame_counter.clone(), self.ended.clone(),
            );
            let sink = Sink::try_new(&self.handle).map_err(|e| e.to_string())?;
            sink.set_volume(volume);
            sink.append(TrackGain::new(source, self.track_gain.clone()));
            *self.sink.lock() = Some(sink);
        } else {
            // Streaming mode — immediate, no decode wait
            let raw = self.raw_bytes.lock().clone().ok_or("No track loaded")?;
            // sr/ch already validated non-zero above
            // If decoded is already available, use RubberbandSource for instant seek support
            if let Some(decoded) = self.decoded_slot.lock().clone() {
                log::info!("[stagehand] play source = rubberband(passthrough, decoded slot)");
                let start_frame = (offset_secs * decoded.sample_rate as f64) as usize;
                let source = RubberbandSource::new(
                    decoded, self.guitar_slot.lock().clone(), self.guitar_gain.clone(), start_frame, 0, 0.0, 1.0,
                    self.loop_state.clone(), self.frame_counter.clone(), self.ended.clone(),
                );
                let sink = Sink::try_new(&self.handle).map_err(|e| e.to_string())?;
                sink.set_volume(volume);
                sink.append(TrackGain::new(source, self.track_gain.clone()));
                *self.sink.lock() = Some(sink);
            } else {
                // Try streaming first; if it fails (e.g. M4A — rodio 0.19 seek-at-init panic),
                // wait for the symphonia background decode and play from memory instead.
                let stream_result = StreamingSource::new(
                    Arc::clone(&raw), offset_secs, sr, ch,
                    self.loop_state.clone(), self.frame_counter.clone(), self.ended.clone(),
                );
                match stream_result {
                    Ok(source) => {
                        log::info!("[stagehand] play source = streaming (symphonia)");
                        let sink = Sink::try_new(&self.handle).map_err(|e| e.to_string())?;
                        sink.set_volume(volume);
                        sink.append(TrackGain::new(source, self.track_gain.clone()));
                        *self.sink.lock() = Some(sink);
                    }
                    Err(e) => {
                        log::info!("[stagehand] streaming failed ({e}), checking decoded slot");
                        if let Some(decoded) = self.decoded_slot.lock().clone() {
                            let start_frame = (offset_secs * decoded.sample_rate as f64) as usize;
                            let source = RubberbandSource::new(
                                decoded, self.guitar_slot.lock().clone(), self.guitar_gain.clone(), start_frame, 0, 0.0, 1.0,
                                self.loop_state.clone(), self.frame_counter.clone(), self.ended.clone(),
                            );
                            let sink = Sink::try_new(&self.handle).map_err(|e| e.to_string())?;
                            sink.set_volume(volume);
                            sink.append(TrackGain::new(source, self.track_gain.clone()));
                            *self.sink.lock() = Some(sink);
                        } else {
                            // Background decode still in progress — caller must retry
                            return Err("decode_pending".into());
                        }
                    }
                }
            }
        }

        self.is_playing.store(true, Ordering::SeqCst);
        Ok(())
    }

    pub fn play(&self, volume: f32, offset_secs: f64) -> Result<(), String> {
        self.play_with_params(offset_secs, 0, 0.0, 1.0, volume)
    }

    pub fn seek(
        &self,
        offset_secs: f64,
        semitones: i32,
        cents: f64,
        speed: f64,
        volume: f32,
    ) -> Result<(), String> {
        self.play_with_params(offset_secs, semitones, cents, speed, volume)
    }

    pub fn set_semitones(
        &self,
        semitones: i32,
        cents: f64,
        speed: f64,
        volume: f32,
    ) -> Result<(), String> {
        let pos = self.current_position_secs();
        self.play_with_params(pos, semitones, cents, speed, volume)
    }

    pub fn set_speed(
        &self,
        speed: f64,
        semitones: i32,
        cents: f64,
        volume: f32,
    ) -> Result<(), String> {
        let pos = self.current_position_secs();
        self.play_with_params(pos, semitones, cents, speed, volume)
    }

    pub fn set_loop(&self, enabled: bool, start_secs: f64, end_secs: f64) {
        self.loop_state.enabled.store(enabled, Ordering::Relaxed);
        self.loop_state.start_us.store((start_secs * 1_000_000.0) as u64, Ordering::Relaxed);
        self.loop_state.end_us.store((end_secs * 1_000_000.0) as u64, Ordering::Relaxed);
    }

    pub fn pause(&self) -> f64 {
        let pos = self.current_position_secs();
        let guard = self.sink.lock();
        if let Some(s) = guard.as_ref() {
            s.pause();
        }
        drop(guard);
        self.is_playing.store(false, Ordering::SeqCst);
        pos
    }

    pub fn resume(&self) {
        let guard = self.sink.lock();
        if let Some(s) = guard.as_ref() {
            s.play();
        }
        drop(guard);
        self.is_playing.store(true, Ordering::SeqCst);
    }

    /// Exact length (s) of what the current source plays: decoded frames / rate.
    pub fn current_track_seconds(&self) -> f64 {
        if let Some(d) = self.decoded_slot.lock().as_ref() {
            let ch = d.channels.max(1) as usize;
            if d.sample_rate > 0 { return (d.samples.len() / ch) as f64 / d.sample_rate as f64; }
        }
        self.duration_us.load(Ordering::Relaxed) as f64 / 1_000_000.0
    }

    /// Drop a previously queued next song (if it hasn't started yet).
    pub fn cancel_queued(&self) {
        if let Some(c) = self.queued_cancel.lock().take() { c.store(true, Ordering::SeqCst); }
    }

    /// Gapless segue: append `next` to the playing sink so it starts on the very
    /// sample after the current song ends. When it starts, the engine's track state
    /// (position, duration, decoded audio, stems) switches to it and
    /// `playback_segued` is emitted. Returns the current song's exact length (s).
    pub fn queue_next(&self, next: QueuedTrack, semitones: i32, cents: f64, speed: f64) -> Result<f64, String> {
        self.cancel_queued();
        let sink_guard = self.sink.lock();
        let sink = sink_guard.as_ref().ok_or("not_playing")?;
        if !self.is_playing.load(Ordering::SeqCst) { return Err("not_playing".into()); }

        // Constructing a source stamps the shared counter/ended flag — put the
        // current song's values back (it keeps counting on the audio thread).
        let saved_frames = self.frame_counter.load(Ordering::SeqCst);
        let saved_ended = self.ended.load(Ordering::SeqCst);
        let inner = RubberbandSource::new(
            Arc::clone(&next.audio), next.guitar.clone(), self.guitar_gain.clone(), 0, semitones, cents, speed,
            self.loop_state.clone(), self.frame_counter.clone(), self.ended.clone(),
        );
        self.frame_counter.fetch_max(saved_frames, Ordering::SeqCst);
        self.ended.store(saved_ended, Ordering::SeqCst);

        let cancel = Arc::new(AtomicBool::new(false));
        let (frame_counter, ended, duration_us, audio_sr, audio_ch) = (
            self.frame_counter.clone(), self.ended.clone(), self.duration_us.clone(),
            self.audio_sr.clone(), self.audio_ch.clone(),
        );
        let (decoded_slot, guitar_slot, raw_bytes, generation, guitar_gain) = (
            self.decoded_slot.clone(), self.guitar_slot.clone(), self.raw_bytes.clone(),
            self.decode_generation.clone(), self.guitar_gain.clone(),
        );
        let (seg_flag, seg_id) = (self.segued_flag.clone(), self.segued_id.clone());
        let QueuedTrack { track_id, audio, guitar, raw, duration, guitar_level, gain } = next;
        let track_gain = self.track_gain.clone();
        *seg_id.lock() = Some(track_id);
        let on_start: Box<dyn FnOnce() + Send> = Box::new(move || {
            frame_counter.store(0, Ordering::SeqCst);
            ended.store(false, Ordering::SeqCst);
            duration_us.store((duration * 1_000_000.0) as u64, Ordering::SeqCst);
            audio_sr.store(audio.sample_rate, Ordering::SeqCst);
            audio_ch.store(audio.channels as u32, Ordering::SeqCst);
            if let Some(l) = guitar_level { guitar_gain.store(l.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed); }
            if let Some(g) = gain { track_gain.store(g.clamp(0.0, 8.0).to_bits(), Ordering::Relaxed); }
            *decoded_slot.lock() = Some(audio);
            *guitar_slot.lock() = guitar;
            *raw_bytes.lock() = Some(raw);
            generation.fetch_add(1, Ordering::SeqCst);
            seg_flag.store(true, Ordering::SeqCst);
        });
        sink.append(TrackGain::new(
            SegueSource { inner, cancel: Arc::clone(&cancel), on_start: Some(on_start), dead: false },
            self.track_gain.clone(),
        ));
        *self.queued_cancel.lock() = Some(cancel);
        Ok(self.current_track_seconds())
    }

    pub fn stop(&self) {
        self.ended.store(false, Ordering::SeqCst);
        self.stop_sink();
        self.is_playing.store(false, Ordering::SeqCst);
    }

    /// Loudness-normalisation gain for the playing song (1.0 = off). Ramps in live.
    pub fn set_track_gain(&self, gain: f32) {
        self.track_gain.store(gain.clamp(0.0, 8.0).to_bits(), Ordering::Relaxed);
    }

    pub fn set_volume(&self, volume: f32) {
        if let Some(s) = self.sink.lock().as_ref() {
            s.set_volume(volume);
        }
    }

    fn current_position_secs(&self) -> f64 {
        let sr = self.audio_sr.load(Ordering::Relaxed);
        if sr == 0 { return 0.0; }
        self.frame_counter.load(Ordering::Relaxed) as f64 / sr as f64
    }

    pub fn set_output_device(&mut self, name: &str, is_asio: bool) -> Result<(), String> {
        use cpal::traits::{DeviceTrait, HostTrait};
        log::info!("[stagehand] set_output_device: name='{name}' is_asio={is_asio}");
        self.stop_sink();

        #[cfg(target_os = "windows")]
        if is_asio {
            let asio_host = cpal::host_from_id(cpal::HostId::Asio)
                .map_err(|e| format!("ASIO host unavailable: {e}"))?;
            let device = asio_host
                .output_devices()
                .map_err(|e| format!("Cannot enumerate ASIO devices: {e}"))?
                .find(|d| d.name().map(|n| n == name).unwrap_or(false))
                .ok_or_else(|| format!("ASIO device not found: {name}"))?;
            let (stream, handle) = OutputStream::try_from_device(&device)
                .map_err(|e| format!("Cannot open ASIO device '{name}': {e}"))?;
            self._stream = SendStream { _stream: stream };
            self.handle = handle;
            return Ok(());
        }
        let _ = is_asio; // suppress unused warning on non-Windows

        let host = cpal::default_host();
        let device = if name.is_empty() {
            host.default_output_device()
                .ok_or_else(|| "No default output device".to_string())?
        } else {
            host.output_devices()
                .map_err(|e| format!("Cannot enumerate devices: {e}"))?
                .find(|d| d.name().map(|n| n == name).unwrap_or(false))
                .ok_or_else(|| format!("Device not found: {name}"))?
        };
        let (stream, handle) = OutputStream::try_from_device(&device)
            .map_err(|e| format!("Cannot open device '{name}': {e}"))?;
        self._stream = SendStream { _stream: stream };
        self.handle = handle;
        Ok(())
    }

    fn stop_sink(&self) {
        if let Some(c) = self.queued_cancel.lock().take() { c.store(true, Ordering::SeqCst); }
        let mut guard = self.sink.lock();
        if let Some(sink) = guard.take() {
            sink.stop();
        }
    }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/// Sniff bytes to build a Symphonia Hint. Detects M4A via `ftyp` box at offset 4.
fn make_hint(bytes: &[u8]) -> symphonia::core::probe::Hint {
    let mut hint = symphonia::core::probe::Hint::new();
    if bytes.len() >= 8 && &bytes[4..8] == b"ftyp" {
        hint.with_extension("m4a");
    }
    hint
}

/// Read and fully decode an audio file into a `DecodedAudio`.
pub(crate) fn decode_file_audio(path: &str) -> Result<DecodedAudio, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("read {path}: {e}"))?;
    let (samples, channels, sample_rate) = decode_to_samples(bytes)?;
    if channels == 0 || sample_rate == 0 {
        return Err(format!("bad audio format in {path}"));
    }
    Ok(DecodedAudio { samples, channels, sample_rate })
}

/// Decode audio to interleaved f32 samples using Symphonia directly.
/// Bypasses rodio's Decoder, which panics on M4A/AAC (rodio 0.19 seek-at-init bug).
pub fn decode_to_samples(bytes: Vec<u8>) -> Result<(Vec<f32>, u16, u32), String> {
    use symphonia::core::audio::SampleBuffer;
    use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
    use symphonia::core::errors::Error as SE;
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;

    let hint = make_hint(&bytes);
    let mss = MediaSourceStream::new(Box::new(Cursor::new(bytes)), Default::default());
    let mut probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| format!("Probe failed: {e}"))?;

    let track = probed.format.tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or("No audio track found")?;

    let track_id = track.id;
    let sr = track.codec_params.sample_rate.unwrap_or(44100);
    let ch = track.codec_params.channels.map(|c| c.count() as u16).unwrap_or(2);

    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("Codec init failed: {e}"))?;

    let mut samples: Vec<f32> = Vec::new();
    loop {
        let packet = match probed.format.next_packet() {
            Ok(p) => p,
            Err(SE::IoError(ref e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(SE::ResetRequired) => { decoder.reset(); continue; }
            Err(e) => return Err(format!("Packet error: {e}")),
        };
        if packet.track_id() != track_id { continue; }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SE::DecodeError(_)) => continue,
            Err(e) => return Err(format!("Decode error: {e}")),
        };
        let spec = *decoded.spec();
        let mut buf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        buf.copy_interleaved_ref(decoded);
        samples.extend_from_slice(buf.samples());
    }

    if samples.is_empty() {
        return Err("Decoded zero samples — codec may not support this file".into());
    }

    Ok((samples, ch, sr))
}

/// Probe audio metadata (sample_rate, channels, duration) via Symphonia directly.
/// Used as fallback when rodio's Decoder::new() panics (M4A/AAC rodio 0.19 bug).
pub(crate) fn probe_symphonia(bytes: &[u8]) -> Result<(u32, u16, f64), String> {
    use symphonia::core::codecs::CODEC_TYPE_NULL;
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;

    let hint = make_hint(bytes);
    let mss = MediaSourceStream::new(Box::new(Cursor::new(bytes.to_vec())), Default::default());
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| format!("Symphonia probe failed: {e}"))?;

    let track = probed.format.tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or("No audio track")?;

    let sr = track.codec_params.sample_rate.unwrap_or(44100);
    let ch = track.codec_params.channels.map(|c| c.count() as u16).unwrap_or(2);

    // Use time_base for correct duration when available (important for AAC/M4A).
    // time_base is typically 1/sample_rate, so the fallback n_frames/sr is equivalent.
    let dur = match (track.codec_params.n_frames, track.codec_params.time_base) {
        (Some(frames), Some(tb)) => frames as f64 * tb.numer as f64 / tb.denom as f64,
        (Some(frames), None) => frames as f64 / sr as f64,
        _ => 0.0,
    };

    Ok((sr, ch, dur))
}

pub fn compute_peaks(samples: &[f32], channels: usize, n: usize) -> Vec<f32> {
    let total_frames = samples.len() / channels.max(1);
    let bucket = (total_frames / n).max(1);
    (0..n)
        .map(|i| {
            let s = i * bucket * channels;
            let e = ((i + 1) * bucket * channels).min(samples.len());
            if s < samples.len() {
                samples[s..e].iter().map(|v| v.abs()).fold(0.0f32, f32::max)
            } else {
                0.0
            }
        })
        .collect()
}

// Pure function extracted for testability: semitone + cent offset → pitch scale factor.
pub fn semitones_to_pitch_scale(semitones: i32, cents: f64) -> f64 {
    2f64.powf((semitones as f64 + cents / 100.0) / 12.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── guitar stem mixing ────────────────────────────────────────────────────

    fn pcm(v: Vec<f32>) -> Arc<DecodedAudio> {
        Arc::new(DecodedAudio { samples: v, channels: 2, sample_rate: 44100 })
    }

    // ── gapless segue source ──────────────────────────────────────────────────
    fn segue_src(cancel: Arc<AtomicBool>, started: Arc<AtomicBool>) -> SegueSource {
        let inner = RubberbandSource::new(
            pcm(vec![0.5; 8]), None, Arc::new(AtomicU32::new(0f32.to_bits())), 0, 0, 0.0, 1.0,
            LoopState::new(), Arc::new(AtomicU64::new(0)), Arc::new(AtomicBool::new(false)),
        );
        let s2 = Arc::clone(&started);
        SegueSource { inner, cancel, on_start: Some(Box::new(move || s2.store(true, Ordering::SeqCst))), dead: false }
    }

    #[test]
    fn segue_source_switches_on_first_sample_and_plays_all() {
        let started = Arc::new(AtomicBool::new(false));
        let mut src = segue_src(Arc::new(AtomicBool::new(false)), Arc::clone(&started));
        assert!(!started.load(Ordering::SeqCst));
        let out: Vec<f32> = (&mut src).collect();
        assert!(started.load(Ordering::SeqCst));
        assert_eq!(out.len(), 8);
        assert!(out.iter().all(|&x| (x - 0.5).abs() < 1e-6));
    }

    #[test]
    fn cancelled_segue_source_plays_nothing() {
        let started = Arc::new(AtomicBool::new(false));
        let cancel = Arc::new(AtomicBool::new(true));
        let mut src = segue_src(cancel, Arc::clone(&started));
        assert_eq!(src.next(), None);
        assert_eq!(src.next(), None);
        assert!(!started.load(Ordering::SeqCst));
    }

    /// Drain a 2000-frame source (rest 0.1, guitar 1.0); optionally move the level
    /// after the first frame.
    fn drain(gain: f32, level_after: Option<f32>) -> Vec<f32> {
        let gain_arc = Arc::new(AtomicU32::new(gain.to_bits()));
        let mut src = RubberbandSource::new(
            pcm(vec![0.1; 4000]),
            Some(pcm(vec![1.0; 4000])),
            gain_arc.clone(), 0, 0, 0.0, 1.0,
            LoopState::new(), Arc::new(AtomicU64::new(0)), Arc::new(AtomicBool::new(false)),
        );
        let mut out = vec![src.next().unwrap(), src.next().unwrap()];
        if let Some(l) = level_after { gain_arc.store(l.to_bits(), Ordering::Relaxed); }
        while let Some(v) = src.next() { out.push(v); }
        out
    }

    #[test]
    fn guitar_gain_mixes_stem_into_rest() {
        let full = drain(1.0, None);
        assert!((full[0] - 1.1).abs() < 1e-6 && (full[3999] - 1.1).abs() < 1e-6);
        let removed = drain(0.0, None);
        assert!((removed[100] - 0.1).abs() < 1e-6); // rest only
        let part = drain(0.3, None);
        assert!((part[0] - 0.4).abs() < 1e-6);
    }

    #[test]
    fn guitar_gain_changes_live_and_ramps_without_a_step() {
        let out = drain(0.0, Some(1.0));
        assert!((out[0] - 0.1).abs() < 1e-6);
        // no hard step: the first samples after the change are barely above rest...
        assert!(out[2] < 0.2, "gain jumped: {}", out[2]);
        // ...and the mix converges to rest + guitar
        assert!((out[3999] - 1.1).abs() < 0.01, "did not converge: {}", out[3999]);
        // monotonic rise
        assert!(out.windows(2).all(|w| w[1] >= w[0] - 1e-6));
    }

    /// Real-data check, run manually: `STEMS_TEST_DIR=<dir with rest.flac + guitar.flac> cargo test stems_real -- --ignored`
    #[test]
    #[ignore]
    fn stems_real_files_decode_and_mix() {
        let dir = std::env::var("STEMS_TEST_DIR").expect("set STEMS_TEST_DIR");
        let rest = decode_file_audio(&format!("{dir}/rest.flac")).unwrap();
        let guitar = decode_file_audio(&format!("{dir}/guitar.flac")).unwrap();
        assert_eq!(rest.channels, 2);
        assert_eq!(rest.sample_rate, 44100);
        assert!((rest.samples.len() as i64 - guitar.samples.len() as i64).abs() < 4096);
        let src = RubberbandSource::new(
            Arc::new(rest), Some(Arc::new(guitar)), Arc::new(AtomicU32::new(0.3f32.to_bits())),
            0, 0, 0.0, 1.0,
            LoopState::new(), Arc::new(AtomicU64::new(0)), Arc::new(AtomicBool::new(false)),
        );
        let out: Vec<f32> = src.take(44100 * 2 * 5).collect();
        let rms = (out.iter().map(|v| v * v).sum::<f32>() / out.len() as f32).sqrt();
        assert!(rms > 0.01 && rms < 1.0, "unexpected rms {rms}");
        println!("5s mix rms = {rms}");
    }

    // ── DecodeCache ───────────────────────────────────────────────────────────

    fn entry(id: &str, floats: usize) -> Arc<PrefetchEntry> {
        Arc::new(PrefetchEntry::new(id.into(), Vec::new(), vec![0.0; floats], 2, 44100, Vec::new(), 1.0))
    }

    #[test]
    fn cache_evicts_least_recently_used_over_budget() {
        // each entry = 100 floats = 400 bytes; budget fits two
        let mut c = DecodeCache::new(900);
        c.insert(entry("a", 100));
        c.insert(entry("b", 100));
        assert!(c.get("a").is_some());      // "a" is now newest, "b" oldest
        c.insert(entry("c", 100));          // over budget -> evict "b"
        assert!(c.contains("a") && c.contains("c"));
        assert!(!c.contains("b"));
    }

    #[test]
    fn cache_keeps_newest_even_if_over_budget() {
        let mut c = DecodeCache::new(10);
        c.insert(entry("big", 1000));
        assert!(c.contains("big"));
        c.insert(entry("big2", 1000));
        assert!(!c.contains("big") && c.contains("big2"));
    }

    #[test]
    fn cache_remove_and_inflight_dedup() {
        let mut c = DecodeCache::new(10_000);
        c.insert(entry("a", 100));
        c.remove("a");
        assert!(!c.contains("a"));
        assert!(c.begin_decode("b"));
        assert!(!c.begin_decode("b"));   // second claimant is refused
        c.end_decode("b");
        assert!(c.begin_decode("b"));
    }

    #[test]
    fn cache_reinsert_replaces_not_duplicates() {
        let mut c = DecodeCache::new(10_000);
        c.insert(entry("a", 100));
        c.insert(entry("a", 100));
        assert_eq!(c.total_bytes(), 400);
    }

    // ── semitones_to_pitch_scale ──────────────────────────────────────────────

    #[test]
    fn pitch_scale_unison() {
        let scale = semitones_to_pitch_scale(0, 0.0);
        assert!((scale - 1.0).abs() < 1e-10, "0 semitones must be ratio 1.0, got {scale}");
    }

    #[test]
    fn pitch_scale_octave_up() {
        let scale = semitones_to_pitch_scale(12, 0.0);
        assert!((scale - 2.0).abs() < 1e-10, "12 semitones must be ratio 2.0, got {scale}");
    }

    #[test]
    fn pitch_scale_octave_down() {
        let scale = semitones_to_pitch_scale(-12, 0.0);
        assert!((scale - 0.5).abs() < 1e-10, "-12 semitones must be ratio 0.5, got {scale}");
    }

    #[test]
    fn pitch_scale_perfect_fifth() {
        // 7 semitones ≈ 1.498 (just above 3/2)
        let scale = semitones_to_pitch_scale(7, 0.0);
        assert!((scale - 1.498_307_07).abs() < 1e-5, "7 semitones ≈ 1.4983, got {scale}");
    }

    #[test]
    fn pitch_scale_cent_offset_adds_to_semitones() {
        // 0 semitones + 100 cents == 1 semitone
        let via_cents    = semitones_to_pitch_scale(0, 100.0);
        let via_semitone = semitones_to_pitch_scale(1, 0.0);
        assert!((via_cents - via_semitone).abs() < 1e-10,
            "0 semi + 100¢ should equal 1 semi; got {via_cents} vs {via_semitone}");
    }

    #[test]
    fn pitch_scale_negative_cents() {
        let with_neg_cents = semitones_to_pitch_scale(1, -50.0);
        let half_semitone  = semitones_to_pitch_scale(0, 50.0);
        assert!((with_neg_cents - half_semitone).abs() < 1e-10,
            "1 semi − 50¢ should equal +50¢; got {with_neg_cents} vs {half_semitone}");
    }

    // ── compute_peaks ─────────────────────────────────────────────────────────

    #[test]
    fn peaks_returns_n_buckets() {
        let samples = vec![0.1f32; 2000];
        let peaks = compute_peaks(&samples, 1, 100);
        assert_eq!(peaks.len(), 100);
    }

    #[test]
    fn peaks_finds_max_per_bucket() {
        // 4 frames (mono), peaks split into 2 buckets of 2
        let samples = vec![0.1f32, 0.9, 0.3, 0.2];
        let peaks = compute_peaks(&samples, 1, 2);
        assert_eq!(peaks.len(), 2);
        assert!((peaks[0] - 0.9).abs() < 1e-6, "first bucket max should be 0.9, got {}", peaks[0]);
        assert!((peaks[1] - 0.3).abs() < 1e-6, "second bucket max should be 0.3, got {}", peaks[1]);
    }

    #[test]
    fn peaks_takes_abs_of_negative_samples() {
        let samples = vec![-0.8f32, 0.2, -0.5, 0.1];
        let peaks = compute_peaks(&samples, 1, 2);
        assert!((peaks[0] - 0.8).abs() < 1e-6, "should abs −0.8 → 0.8, got {}", peaks[0]);
    }

    #[test]
    fn peaks_handles_stereo_channels() {
        // 4 frames × 2 channels = 8 samples, split into 2 buckets
        let samples: Vec<f32> = vec![0.1, 0.2, 0.9, 0.8, 0.3, 0.4, 0.5, 0.6];
        let peaks = compute_peaks(&samples, 2, 2);
        assert_eq!(peaks.len(), 2);
        assert!((peaks[0] - 0.9).abs() < 1e-6, "stereo bucket 0 max should be 0.9, got {}", peaks[0]);
    }

    #[test]
    fn peaks_empty_samples_returns_zeros() {
        let peaks = compute_peaks(&[], 1, 4);
        assert_eq!(peaks.len(), 4);
        assert!(peaks.iter().all(|&p| p == 0.0));
    }

    #[test]
    fn peaks_single_sample() {
        let peaks = compute_peaks(&[0.7f32], 1, 1);
        assert_eq!(peaks.len(), 1);
        assert!((peaks[0] - 0.7).abs() < 1e-6);
    }

    // ── LoopState ─────────────────────────────────────────────────────────────

    #[test]
    fn loop_state_default_disabled() {
        let ls = LoopState::new();
        assert!(!ls.enabled.load(std::sync::atomic::Ordering::Relaxed));
        assert_eq!(ls.start_us.load(std::sync::atomic::Ordering::Relaxed), 0);
        assert_eq!(ls.end_us.load(std::sync::atomic::Ordering::Relaxed), 0);
    }

    #[test]
    fn loop_state_stores_microseconds() {
        use std::sync::atomic::Ordering;
        let ls = LoopState::new();
        // 2.5 seconds = 2_500_000 µs
        ls.enabled.store(true, Ordering::Relaxed);
        ls.start_us.store(2_500_000, Ordering::Relaxed);
        ls.end_us.store(5_000_000, Ordering::Relaxed);
        assert!(ls.enabled.load(Ordering::Relaxed));
        assert_eq!(ls.start_us.load(Ordering::Relaxed), 2_500_000);
        assert_eq!(ls.end_us.load(Ordering::Relaxed), 5_000_000);
    }
}
