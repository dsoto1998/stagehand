//! MIDI Out: output-port selection + MIDI beat clock for Perform.
//!
//! The frontend turns the Perform tempo map into a list of clock-tick times on
//! the *song* timeline (24 per beat, see `click-utils.js buildClockTicks`) and
//! tells us which song time is "due now" whenever the click mapping changes.
//! A dedicated timing thread then sends one 0xF8 per tick at the matching
//! wall-clock instant. JS timers jitter by several ms; this thread sleeps on
//! the high-resolution waitable timer std uses on Windows and spins the last
//! fraction of a millisecond, so ticks leave within ~0.1 ms of their target.
//!
//! The same open connection is where program / control changes will go later.

use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use midir::{MidiOutput, MidiOutputConnection};

const CLOCK: u8 = 0xF8;
const START: u8 = 0xFA;
const STOP: u8 = 0xFC;

/// Below this gap the thread stops waiting on the condvar (whose timeout follows
/// the coarse system tick) and sleeps / spins with the lock released.
const FINE_WINDOW: Duration = Duration::from_millis(20);
/// Last stretch before a tick is busy-waited instead of slept.
const SPIN: Duration = Duration::from_micros(600);
/// A tick more than this late (after a seek / re-anchor jump) is dropped rather
/// than sent, so the device never sees a burst of catch-up clocks.
const LATE_DROP: f64 = 0.008;
/// Re-sync errors past this are a real jump (seek, segue hand-off): apply at once.
const JUMP: f64 = 0.040;
/// Smaller errors are mostly timestamp noise from the progress events (a few ms
/// either way). They are averaged (EMA weight below) and only the average's
/// drift is corrected, in tiny steps, so the device sees a steady tempo.
const NOISE_EMA: f64 = 0.05;
const DRIFT_DEADBAND: f64 = 0.003;
const DRIFT_STEP: f64 = 0.10;

struct Clock {
    conn: Option<MidiOutputConnection>,
    /// Tick times, song-timeline seconds, ascending.
    ticks: Vec<f64>,
    next: usize,
    /// Song time `anchor_song` is due at `anchor_at`.
    anchor_at: Instant,
    anchor_song: f64,
    running: bool,
    send_start: bool,
    /// Send Stop once the last tick has gone out (transport messages enabled).
    stop_at_end: bool,
    /// Bumped on every state change so a sleeping sender can tell its target moved.
    generation: u64,
    exit: bool,
    stats: Stats,
    /// Send times of every byte (tests measure clock jitter from this).
    #[cfg(test)]
    log: Vec<(Instant, u8)>,
}

impl Clock {
    fn due(&self, song_t: f64) -> Instant {
        let d = song_t - self.anchor_song;
        if d >= 0.0 {
            self.anchor_at + Duration::from_secs_f64(d)
        } else {
            self.anchor_at
                .checked_sub(Duration::from_secs_f64(-d))
                .unwrap_or(self.anchor_at)
        }
    }

    /// Song time due at `at` under the current mapping.
    fn song_at(&self, at: Instant) -> f64 {
        if at >= self.anchor_at {
            self.anchor_song + (at - self.anchor_at).as_secs_f64()
        } else {
            self.anchor_song - (self.anchor_at - at).as_secs_f64()
        }
    }

    fn send(&mut self, byte: u8) {
        #[cfg(test)]
        self.log.push((Instant::now(), byte));
        if let Some(c) = self.conn.as_mut() {
            if let Err(e) = c.send(&[byte]) {
                log::warn!("[midi] send {byte:#04x} failed: {e}");
            }
        }
    }
}

/// Per-run counters, logged when a clock run ends (diagnostics).
#[derive(Default)]
struct Stats {
    started: Option<Instant>,
    sent: u32,
    dropped: u32,
    remaps: u32,
    jumps: u32,
    replaces: u32,
    /// Running average of the re-sync error (seconds).
    drift: f64,
}

impl Clock {
    fn log_run(&mut self, why: &str) {
        let s = std::mem::take(&mut self.stats);
        if let Some(t0) = s.started {
            let secs = t0.elapsed().as_secs_f64();
            log::info!(
                "[midi] clock {why}: sent {} ticks in {:.1} s (~{:.1} BPM avg), dropped {}, re-syncs {} ({} jumps), list swaps {}",
                s.sent, secs, s.sent as f64 / 24.0 / secs.max(1e-3) * 60.0, s.dropped, s.remaps, s.jumps, s.replaces
            );
        }
    }
}

pub struct MidiOut {
    inner: Arc<(Mutex<Clock>, Condvar)>,
}

pub struct MidiOutState(pub MidiOut);

impl MidiOut {
    pub fn new() -> Self {
        let inner = Arc::new((
            Mutex::new(Clock {
                conn: None,
                ticks: Vec::new(),
                next: 0,
                anchor_at: Instant::now(),
                anchor_song: 0.0,
                running: false,
                send_start: false,
                stop_at_end: false,
                generation: 0,
                exit: false,
                stats: Stats::default(),
                #[cfg(test)]
                log: Vec::new(),
            }),
            Condvar::new(),
        ));
        let worker = inner.clone();
        thread::Builder::new()
            .name("midi-clock".into())
            .spawn(move || {
                let _ = thread_priority::set_current_thread_priority(
                    thread_priority::ThreadPriority::Max,
                );
                clock_main(worker)
            })
            .expect("spawn midi-clock thread");
        MidiOut { inner }
    }

    fn with<R>(&self, f: impl FnOnce(&mut Clock) -> R) -> R {
        let (m, cv) = &*self.inner;
        let mut g = m.lock().unwrap_or_else(|p| p.into_inner());
        let r = f(&mut g);
        g.generation = g.generation.wrapping_add(1);
        cv.notify_all();
        r
    }

    pub fn ports() -> Result<Vec<String>, String> {
        let out = MidiOutput::new("Stagehand").map_err(|e| e.to_string())?;
        Ok(out.ports().iter().filter_map(|p| out.port_name(p).ok()).collect())
    }

    /// Open `name` (closing any open port first). Empty name = close only.
    pub fn open(&self, name: &str) -> Result<(), String> {
        let conn = if name.is_empty() {
            None
        } else {
            let out = MidiOutput::new("Stagehand").map_err(|e| e.to_string())?;
            let port = out
                .ports()
                .into_iter()
                .find(|p| out.port_name(p).ok().as_deref() == Some(name))
                .ok_or_else(|| format!("MIDI device \"{name}\" not found"))?;
            Some(out.connect(&port, "stagehand-out").map_err(|e| e.to_string())?)
        };
        let old = self.with(|c| {
            if c.running {
                c.send(STOP);
            }
            std::mem::replace(&mut c.conn, conn)
        });
        if let Some(old) = old {
            old.close();
        }
        log::info!("[midi] output port: {}", if name.is_empty() { "(none)" } else { name });
        Ok(())
    }

    /// Start clocking `ticks`; `song_now` is the song time due this instant.
    /// `transport`: send Start before the first tick and Stop after the last.
    /// `send_start` false = this continues a clock that never stopped (seek,
    /// segue), so no new Start goes out.
    pub fn start(&self, ticks: Vec<f64>, song_now: f64, transport: bool, send_start: bool) {
        let now = Instant::now();
        self.with(|c| {
            c.log_run("restarted");
            log::info!(
                "[midi] clock start: {} ticks, {:.3}..{:.3} s, song now {:.3}, Start {}",
                ticks.len(), ticks.first().copied().unwrap_or(0.0), ticks.last().copied().unwrap_or(0.0), song_now, send_start
            );
            c.stats.started = Some(now);
            c.anchor_at = now;
            c.anchor_song = song_now;
            c.next = ticks.partition_point(|&t| t < song_now - LATE_DROP);
            c.ticks = ticks;
            c.running = true;
            c.send_start = transport && send_start;
            c.stop_at_end = transport;
        });
    }

    /// Swap the tick list without touching the mapping (segue merge, subdivision change).
    pub fn replace(&self, ticks: Vec<f64>) {
        let now = Instant::now();
        self.with(|c| {
            let floor = if c.next > 0 && c.next <= c.ticks.len() {
                c.ticks[c.next - 1] + 1e-6 // never resend a tick already sent
            } else {
                c.song_at(now) - LATE_DROP
            };
            c.next = ticks.partition_point(|&t| t < floor);
            c.stats.replaces += 1;
            log::info!("[midi] clock list swap: {} ticks, resume at {:.3} s", ticks.len(), ticks.get(c.next).copied().unwrap_or(-1.0));
            c.ticks = ticks;
        });
    }

    /// The song time due now is `song_now`.
    pub fn reanchor(&self, song_now: f64) {
        let now = Instant::now();
        self.with(|c| {
            if !c.running {
                return;
            }
            let cur = c.song_at(now);
            let err = song_now - cur; // +: we're running behind the song
            c.stats.remaps += 1;
            let applied = if err.abs() >= JUMP {
                c.stats.jumps += 1;
                c.stats.drift = 0.0;
                log::info!("[midi] clock re-sync jump {:+.1} ms", err * 1000.0);
                err
            } else {
                let d = &mut c.stats.drift;
                *d += (err - *d) * NOISE_EMA;
                if d.abs() > DRIFT_DEADBAND {
                    let step = *d * DRIFT_STEP;
                    *d -= step;
                    step
                } else {
                    0.0
                }
            };
            c.anchor_at = now;
            c.anchor_song = cur + applied;
        });
    }

    pub fn stop(&self, send_stop: bool) {
        self.with(|c| {
            c.log_run("stopped");
            if c.running && send_stop {
                c.send(STOP);
            }
            c.running = false;
            c.send_start = false;
            c.stop_at_end = false;
            c.ticks.clear();
            c.next = 0;
        });
    }
}

impl Drop for MidiOut {
    fn drop(&mut self) {
        self.with(|c| c.exit = true);
    }
}

fn clock_main(inner: Arc<(Mutex<Clock>, Condvar)>) {
    let (m, cv) = &*inner;
    let mut g = m.lock().unwrap_or_else(|p| p.into_inner());
    loop {
        if g.exit {
            return;
        }
        if g.running && g.conn.is_some() && g.next >= g.ticks.len() {
            // Schedule played out: the song ended (or was all in the past).
            if g.stop_at_end && !g.send_start {
                g.send(STOP);
            }
            g.running = false;
            g.ticks.clear();
            g.next = 0;
            g.log_run("finished");
            continue;
        }
        if !g.running || g.conn.is_none() {
            g = cv.wait(g).unwrap_or_else(|p| p.into_inner());
            continue;
        }
        let due = g.due(g.ticks[g.next]);
        let now = Instant::now();
        if due > now + FINE_WINDOW {
            // Coarse wait; wakes early on any state change.
            let (ng, _) = cv
                .wait_timeout(g, due - now - FINE_WINDOW / 2)
                .unwrap_or_else(|p| p.into_inner());
            g = ng;
            continue;
        }
        if due > now {
            let gen = g.generation;
            drop(g);
            let left = due - now;
            if left > SPIN {
                thread::sleep(left - SPIN);
            }
            while Instant::now() < due {
                std::hint::spin_loop();
            }
            g = m.lock().unwrap_or_else(|p| p.into_inner());
            if g.generation != gen {
                continue; // mapping or schedule changed while sleeping: re-plan
            }
        }
        // Drop ticks that are already well past (seek / big re-anchor), no bursts.
        let now = Instant::now();
        while g.next < g.ticks.len() && now.saturating_duration_since(g.due(g.ticks[g.next])).as_secs_f64() > LATE_DROP {
            g.next += 1;
            g.stats.dropped += 1;
        }
        if g.next >= g.ticks.len() {
            continue;
        }
        if g.due(g.ticks[g.next]) > now + Duration::from_micros(200) {
            continue;
        }
        if g.send_start {
            g.send(START);
            g.send_start = false;
        }
        g.send(CLOCK);
        g.stats.sent += 1;
        g.next += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clock() -> Clock {
        Clock {
            conn: None,
            ticks: vec![],
            next: 0,
            anchor_at: Instant::now(),
            anchor_song: 10.0,
            running: true,
            send_start: false,
            stop_at_end: false,
            generation: 0,
            exit: false,
            stats: Stats::default(),
            log: Vec::new(),
        }
    }

    #[test]
    fn mapping_round_trips() {
        let c = clock();
        let at = c.due(10.5);
        assert!((c.song_at(at) - 10.5).abs() < 1e-6);
        let before = c.due(9.75);
        assert!((c.song_at(before) - 9.75).abs() < 1e-6);
    }

    #[test]
    fn replace_never_resends_sent_ticks() {
        let out = MidiOut::new();
        out.with(|c| {
            c.ticks = vec![0.0, 0.1, 0.2, 0.3];
            c.next = 2; // 0.0 and 0.1 already sent
            c.running = true;
        });
        out.replace(vec![0.0, 0.1, 0.15, 0.2, 0.3]);
        let next_t = out.with(|c| c.ticks[c.next]);
        assert!((next_t - 0.15).abs() < 1e-9);
    }

    /// Real-port timing check, run by hand (needs a Windows MIDI output):
    /// `cargo test --lib midi_out::tests::send_timing -- --ignored --nocapture`
    /// Clocks a 120 -> 90 BPM tempo map into the GS Wavetable synth (which
    /// ignores clock bytes) and measures how evenly the ticks left.
    #[test]
    #[ignore]
    fn send_timing() {
        let outs = MidiOut::ports().unwrap();
        let name = outs.iter().find(|n| n.contains("Wavetable")).cloned().unwrap_or_else(|| outs[0].clone());
        println!("port: {name}");
        let out = MidiOut::new();
        out.open(&name).unwrap();
        let mut beats: Vec<f64> = (0..5).map(|i| i as f64 * 0.5).collect(); // 120 BPM
        beats.extend((1..5).map(|i| 2.0 + i as f64 * (60.0 / 90.0))); // then 90 BPM
        let mut ticks = vec![];
        let mut want = vec![];
        for w in beats.windows(2) {
            for k in 0..24 {
                ticks.push(w[0] + (w[1] - w[0]) * k as f64 / 24.0);
                want.push((w[1] - w[0]) * 1000.0 / 24.0);
            }
        }
        let t0 = Instant::now();
        out.start(ticks.clone(), -0.05, true, true);
        thread::sleep(Duration::from_millis(5000));
        let log = out.with(|c| c.log.clone());
        let clocks: Vec<Instant> = log.iter().filter(|(_, b)| *b == CLOCK).map(|(t, _)| *t).collect();
        assert_eq!(clocks.len(), ticks.len(), "every tick sent once");
        assert_eq!(log.first().map(|x| x.1), Some(START));
        assert_eq!(log.last().map(|x| x.1), Some(STOP));
        // Absolute error of each tick against its target (song 0 = t0 + 50 ms).
        let errs: Vec<f64> = clocks
            .iter()
            .zip(&ticks)
            .map(|(at, s)| ((*at - t0).as_secs_f64() - (s + 0.05)) * 1000.0)
            .collect();
        let max_abs = errs.iter().map(|e| e.abs()).fold(0.0, f64::max);
        let d: Vec<f64> = clocks.windows(2).map(|w| (w[1] - w[0]).as_secs_f64() * 1000.0).collect();
        let max_gap_err = d.iter().zip(&want).map(|(g, w)| (g - w).abs()).fold(0.0, f64::max);
        println!("ticks {} | max tick error {max_abs:.3} ms | max spacing error {max_gap_err:.3} ms", clocks.len());
        assert!(max_abs < 1.0, "tick timing error {max_abs} ms");
    }

    /// Drive a real device, run by hand:
    /// `MIDI_PORT="Line 6 Helix" MIDI_MAP="100:10,140:10,90:10" cargo test --lib midi_out::tests::device_map -- --ignored --nocapture`
    /// MIDI_MAP = comma list of BPM:seconds segments.
    #[test]
    #[ignore]
    fn device_map() {
        let port = std::env::var("MIDI_PORT").unwrap_or_else(|_| "Line 6 Helix".into());
        let map = std::env::var("MIDI_MAP").unwrap_or_else(|_| "100:10,140:10".into());
        let mut beats = vec![0.0];
        for seg in map.split(',') {
            let (b, secs) = seg.split_once(':').unwrap();
            let (b, secs): (f64, f64) = (b.parse().unwrap(), secs.parse().unwrap());
            let start = *beats.last().unwrap();
            while beats.last().unwrap() - start < secs {
                let n = beats.last().unwrap() + 60.0 / b;
                beats.push(n);
            }
        }
        let mut ticks = vec![];
        for w in beats.windows(2) {
            for k in 0..24 { ticks.push(w[0] + (w[1] - w[0]) * k as f64 / 24.0); }
        }
        let total = *beats.last().unwrap();
        let out = MidiOut::new();
        out.open(&port).unwrap();
        let t0 = Instant::now();
        out.start(ticks, -0.1, true, true);
        println!("clocking {port}: {map} ({total:.1} s)");
        thread::sleep(Duration::from_secs_f64(total + 0.5));
        let n = out.with(|c| c.log.iter().filter(|(_, b)| *b == CLOCK).count());
        println!("sent {n} clocks in {:.1} s", t0.elapsed().as_secs_f64());
    }

    /// Re-syncs every 100 ms (as Perform's progress events do) must not change the tick rate.
    #[test]
    fn resync_keeps_rate() {
        let out = MidiOut::new();
        out.with(|c| c.conn = None);
        // conn is None, so drive the clock through the GS synth when present.
        let ports = MidiOut::ports().unwrap_or_default();
        let Some(name) = ports.iter().find(|n| n.contains("Wavetable")).cloned() else { return };
        out.open(&name).unwrap();
        let gap = 0.75; // 80 BPM
        let ticks: Vec<f64> = (0..24 * 8).map(|k| k as f64 * gap / 24.0).collect();
        let t0 = Instant::now();
        out.start(ticks, -0.05, false, false);
        let mut k = 0u32;
        while t0.elapsed() < Duration::from_millis(3000) {
            thread::sleep(Duration::from_millis(100));
            k += 1;
            let jitter = if k % 2 == 0 { 0.004 } else { -0.004 };
            out.reanchor(t0.elapsed().as_secs_f64() - 0.05 + jitter);
        }
        let sent = out.with(|c| c.log.iter().filter(|(_, b)| *b == CLOCK).count());
        let want = (3.0 - 0.05) / (gap / 24.0);
        println!("sent {sent}, expected ~{want:.0}");
        assert!((sent as f64 - want).abs() < 6.0, "sent {sent} vs ~{want:.0}");
    }
}

