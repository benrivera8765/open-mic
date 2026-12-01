// SPDX-License-Identifier: GPL-3.0-or-later
//! Who sings each lyric line: one singer, or two (a duet), D-287.
//!
//! A duet's lead stem holds both voices, so one melody line jumps between them. This
//! module gives every lyric line a singer mask: 1 = the first singer, 2 = the second,
//! 3 = both. The practice view then draws and grades one singer or both.
//!
//! Sources, in order:
//!
//! 1. The lyrics say so: a line with `"singer": 1 | 2 | 3` (SONG_FORMAT 5; the Studio
//!    sets it from labels such as "[Verse 2: Name]" in pasted lyrics). Lines without it
//!    are the first singer's.
//! 2. The voice: every sung line (at least 0.3 s of voiced pitch, not backing vocals)
//!    is described by the average timbre of its voiced frames (12 mel-cepstral
//!    coefficients, the loudness one left out) and its median pitch, standardised over
//!    the song, and split into two groups (2-means). The song counts as a duet only
//!    when the two groups are far apart compared with their spread, the smaller one
//!    holds a fair share of the lines, the lines of each come in runs (verses and
//!    choruses, not alternating line by line), and the title or artist names more than
//!    one performer ("feat.", "&", "with", "x", "duet"): a solo singer's chest voice
//!    and falsetto can sound like two people, two credited performers rarely sound
//!    like one. A line close to both groups is sung by both.
//!
//! The first singer is the one who sings more. Pure and single-threaded; nothing here
//! reads or prints the lyrics' words.

use jk_format::Lyrics;
use jk_format::guide::GuideDoc;
use realfft::RealFftPlanner;
use serde_json::{Value, json};

/// Version of the rule (written into the guide with the result).
pub const METHOD: &str = "jk-guide singers 0.1";

/// How far apart the two voices must be: centroid distance over the spread of the
/// lines about their own centroid (standardised features).
pub const MIN_SEPARATION: f64 = 1.9;
/// The second singer's smallest share of the sung lines.
pub const MIN_SHARE: f64 = 0.12;
/// Smallest share of neighbouring sung lines that have the same singer.
pub const MIN_RUNS: f64 = 0.6;
/// A line whose distance to the nearer voice is within this fraction of the distance
/// between the voices of its distance to the other is sung by both.
pub const BOTH_MARGIN: f64 = 0.15;
/// Smallest [`Singers::bic_gain`] for two voices.
pub const MIN_BIC_GAIN: f64 = 0.1;
/// Fewest sung lines worth splitting.
pub const MIN_LINES: usize = 8;
/// Weight of the pitch feature against the 12 timbre features (each standardised).
const PITCH_WEIGHT: f64 = 1.5;
/// Fewest voiced 10 ms frames for a line to be described.
const MIN_VOICED_FRAMES: usize = 30;

/// A lyric line as the detector sees it.
#[derive(Clone, Copy, Debug)]
pub struct LineSpan {
    pub start: f64,
    pub end: f64,
    /// Backing vocals only, or no words: never used to tell the voices apart.
    pub skip: bool,
}

/// The result: one mask per lyric line (1, 2 or 3) and how it was decided.
#[derive(Clone, Debug, PartialEq)]
pub struct Singers {
    /// 1 or 2.
    pub count: u8,
    pub per_line: Vec<u8>,
    /// "lyrics", "voice" or "single".
    pub source: &'static str,
    /// Voice split figures (0 when not computed).
    pub separation: f64,
    pub share: f64,
    pub runs: f64,
    /// Sung lines described by the voice features.
    pub lines_used: usize,
    /// How much better two voices explain the lines than one, per line (BIC of a
    /// one- against a two-component normal mixture along the split, divided by the
    /// number of lines; above [`MIN_BIC_GAIN`] the lines really fall in two groups).
    pub bic_gain: f64,
}

impl Singers {
    fn single(n: usize, source: &'static str) -> Singers {
        Singers { count: 1, per_line: vec![1; n], source, separation: 0.0, share: 0.0, runs: 0.0, lines_used: 0, bic_gain: 0.0 }
    }
}

/// True when the title or artist credits more than one performer.
pub fn credits_several(title: &str, artist: &str) -> bool {
    let t = format!(" {} {} ", title.to_lowercase(), artist.to_lowercase());
    let t = t.replace(['(', ')', '[', ']', ','], " ");
    [" feat. ", " feat ", " ft. ", " ft ", " featuring ", " & ", " with ", " x ", " duet "].iter().any(|k| t.contains(k))
}

/// Singer masks from the lyrics' own `singer` values (1, 2 or 3); `None` when no line
/// has one.
pub fn from_lyrics(values: &[Option<u8>]) -> Option<Singers> {
    if !values.iter().any(|v| matches!(v, Some(1..=3))) {
        return None;
    }
    let per_line: Vec<u8> = values.iter().map(|v| v.filter(|x| (1..=3).contains(x)).unwrap_or(1)).collect();
    let count = if per_line.iter().any(|&s| s & 2 != 0) { 2 } else { 1 };
    Some(Singers { count, per_line, source: "lyrics", separation: 0.0, share: 0.0, runs: 0.0, lines_used: 0, bic_gain: 0.0 })
}

/// The lyrics' own `singer` value of every line (1, 2 or 3; anything else is none).
pub fn lyric_values(lyrics: &Lyrics) -> Vec<Option<u8>> {
    lyrics
        .lines
        .iter()
        .map(|l| l.extra.get("singer").and_then(Value::as_u64).filter(|v| (1..=3).contains(v)).map(|v| v as u8))
        .collect()
}

/// The guide's `singers` entry for a voice split (written only for a duet).
pub fn guide_entry(s: &Singers) -> Value {
    json!({
        "method": METHOD,
        "count": s.count,
        "per_line": s.per_line,
        "separation": (s.separation * 100.0).round() / 100.0,
    })
}

/// Singer count and one mask per lyric line, as a reader uses them: the lyrics' own
/// values when any line has one, else the guide's voice split when it was made against
/// as many lines, else everyone is the first singer.
pub fn line_masks(doc: &GuideDoc, lyrics: Option<&Lyrics>) -> (u8, Vec<u8>) {
    let Some(l) = lyrics else { return (1, Vec::new()) };
    if let Some(s) = from_lyrics(&lyric_values(l)) {
        return (s.count, s.per_line);
    }
    if let Some(g) = doc.extra.get("singers") {
        let per: Option<Vec<u8>> = g.get("per_line").and_then(Value::as_array).map(|a| {
            a.iter().map(|v| v.as_u64().filter(|x| (1..=3).contains(x)).unwrap_or(1) as u8).collect()
        });
        if let Some(per) = per.filter(|p| p.len() == l.lines.len()) {
            let count = if per.iter().any(|&s| s & 2 != 0) { 2 } else { 1 };
            return (count, per);
        }
    }
    (1, vec![1; l.lines.len()])
}

/// Splits the lines by voice. `samples`/`rate`: the analysis signal (mono, about
/// 16 kHz); `midi`: the pitch curve every `hop_s` seconds (0 = unvoiced) on the same
/// time line; `several`: the credits name more than one performer.
pub fn from_voice(samples: &[f32], rate: f64, midi: &[f32], hop_s: f64, lines: &[LineSpan], several: bool) -> Singers {
    split(samples, rate, midi, hop_s, lines, Some(several))
}

/// The same split when the owner says the song has two singers (D-289): no gate, the
/// two groups are always two singers as long as there are enough sung lines. The voice
/// alone cannot tell an uncredited second singer (Merry Clayton in "Gimme Shelter")
/// from one singer's falsetto or chorus register, so this runs only when asked.
pub fn split_voice(samples: &[f32], rate: f64, midi: &[f32], hop_s: f64, lines: &[LineSpan]) -> Singers {
    split(samples, rate, midi, hop_s, lines, None)
}

/// `gate`: Some(credits name several performers) applies the duet rules; None skips them.
fn split(samples: &[f32], rate: f64, midi: &[f32], hop_s: f64, lines: &[LineSpan], gate: Option<bool>) -> Singers {
    let n = lines.len();
    let feats = line_features(samples, rate, midi, hop_s, lines);
    let used: Vec<usize> = (0..n).filter(|&i| feats[i].is_some()).collect();
    if used.len() < MIN_LINES {
        return Singers::single(n, "single");
    }
    let mut x: Vec<Vec<f64>> = used.iter().map(|&i| feats[i].as_ref().unwrap().0.clone()).collect();
    standardise(&mut x);
    for v in &mut x {
        let last = v.len() - 1;
        v[last] *= PITCH_WEIGHT;
    }
    let (labels, c) = two_means(&x);
    let d = |a: &[f64], b: &[f64]| a.iter().zip(b).map(|(p, q)| (p - q) * (p - q)).sum::<f64>().sqrt();
    let between = d(&c[0], &c[1]);
    let spread = (x.iter().zip(&labels).map(|(v, &l)| d(v, &c[l]).powi(2)).sum::<f64>() / x.len() as f64).sqrt();
    let separation = if spread > 0.0 { between / spread } else { 0.0 };
    // The first singer sings more (voiced frames).
    let mut frames = [0usize; 2];
    for (k, &i) in used.iter().enumerate() {
        frames[labels[k]] += feats[i].as_ref().unwrap().1;
    }
    let first = if frames[0] >= frames[1] { 0 } else { 1 };
    let small = labels.iter().filter(|&&l| l != first).count();
    let share = small as f64 / labels.len() as f64;
    let same = labels.windows(2).filter(|w| w[0] == w[1]).count();
    let runs = same as f64 / (labels.len() - 1).max(1) as f64;
    // Along the line joining the two centres: do the lines form two bumps, or one?
    let axis: Vec<f64> = c[1].iter().zip(&c[0]).map(|(p, q)| p - q).collect();
    let proj: Vec<f64> = x.iter().map(|v| v.iter().zip(&axis).map(|(p, q)| p * q).sum()).collect();
    let bic_gain = bic_gain(&proj);
    let duet = match gate {
        None => small > 0,
        Some(several) => several && bic_gain >= MIN_BIC_GAIN && separation >= MIN_SEPARATION && share >= MIN_SHARE && runs >= MIN_RUNS,
    };
    let mut out = Singers { count: 1, per_line: vec![1; n], source: "single", separation, share, runs, lines_used: used.len(), bic_gain };
    if !duet {
        return out;
    }
    out.count = 2;
    out.source = "voice";
    let mut mask = vec![0u8; n];
    for (k, &i) in used.iter().enumerate() {
        let near = d(&x[k], &c[labels[k]]);
        let far = d(&x[k], &c[1 - labels[k]]);
        mask[i] = if between > 0.0 && (far - near) / between < BOTH_MARGIN {
            3
        } else if labels[k] == first {
            1
        } else {
            2
        };
    }
    // Lines too short to describe take the singer of the nearest described line.
    for i in 0..n {
        if mask[i] == 0 {
            let near = used.iter().min_by(|&&a, &&b| (a as i64 - i as i64).abs().cmp(&(b as i64 - i as i64).abs())).copied();
            mask[i] = near.map(|j| mask[j]).unwrap_or(1);
        }
    }
    out.per_line = mask;
    out
}

/// (BIC of one normal - BIC of a two-component normal mixture) / n for 1-D values: how
/// much better two groups explain them than one, per value. A single normal group
/// scores about -0.1 or less; two clear groups score well above 0.
fn bic_gain(v: &[f64]) -> f64 {
    let n = v.len() as f64;
    if n < 4.0 {
        return 0.0;
    }
    let ln_pdf = |x: f64, m: f64, var: f64| -0.5 * ((2.0 * std::f64::consts::PI * var).ln() + (x - m).powi(2) / var);
    let mean = v.iter().sum::<f64>() / n;
    let var = (v.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / n).max(1e-9);
    let ll1: f64 = v.iter().map(|&x| ln_pdf(x, mean, var)).sum();
    // EM from the two halves around the mean.
    let floor = var * 1e-3;
    let (lo, hi): (Vec<f64>, Vec<f64>) = v.iter().partition(|&&x| x < mean);
    if lo.is_empty() || hi.is_empty() {
        return 0.0;
    }
    let stats = |s: &[f64]| {
        let m = s.iter().sum::<f64>() / s.len() as f64;
        (m, (s.iter().map(|x| (x - m).powi(2)).sum::<f64>() / s.len() as f64).max(floor))
    };
    let (mut m, mut va) = ([stats(&lo).0, stats(&hi).0], [stats(&lo).1, stats(&hi).1]);
    let mut w = [lo.len() as f64 / n, hi.len() as f64 / n];
    let mut ll2 = f64::NEG_INFINITY;
    for _ in 0..200 {
        let mut r = Vec::with_capacity(v.len());
        let mut ll = 0.0;
        for &x in v {
            let a = w[0].ln() + ln_pdf(x, m[0], va[0]);
            let b = w[1].ln() + ln_pdf(x, m[1], va[1]);
            let top = a.max(b);
            let tot = top + ((a - top).exp() + (b - top).exp()).ln();
            ll += tot;
            r.push((a - tot).exp());
        }
        let n0: f64 = r.iter().sum();
        let n1 = n - n0;
        if n0 < 1.0 || n1 < 1.0 {
            break;
        }
        w = [n0 / n, n1 / n];
        m = [v.iter().zip(&r).map(|(x, p)| x * p).sum::<f64>() / n0, v.iter().zip(&r).map(|(x, p)| x * (1.0 - p)).sum::<f64>() / n1];
        va = [
            (v.iter().zip(&r).map(|(x, p)| p * (x - m[0]).powi(2)).sum::<f64>() / n0).max(floor),
            (v.iter().zip(&r).map(|(x, p)| (1.0 - p) * (x - m[1]).powi(2)).sum::<f64>() / n1).max(floor),
        ];
        if (ll - ll2).abs() < 1e-9 {
            ll2 = ll;
            break;
        }
        ll2 = ll;
    }
    if !ll2.is_finite() {
        return 0.0;
    }
    let bic1 = -2.0 * ll1 + 2.0 * n.ln();
    let bic2 = -2.0 * ll2 + 5.0 * n.ln();
    (bic1 - bic2) / n
}

/// Per line: (features: 12 mean cepstra + median MIDI, voiced frames), or None.
#[doc(hidden)]
pub fn line_features(samples: &[f32], rate: f64, midi: &[f32], hop_s: f64, lines: &[LineSpan]) -> Vec<Option<(Vec<f64>, usize)>> {
    let mf = Mfcc::new(rate);
    lines
        .iter()
        .map(|l| {
            if l.skip || l.end <= l.start || hop_s <= 0.0 {
                return None;
            }
            let k0 = (l.start / hop_s).floor().max(0.0) as usize;
            let k1 = ((l.end / hop_s).ceil() as usize).min(midi.len());
            let mut sum = [0f64; N_CEPS];
            let mut pitches: Vec<f32> = Vec::new();
            for (k, &m) in midi.iter().enumerate().take(k1).skip(k0) {
                if m.is_nan() || m <= 0.0 {
                    continue;
                }
                let centre = (k as f64 * hop_s * rate) as usize;
                let Some(c) = mf.frame(samples, centre) else { continue };
                for (s, v) in sum.iter_mut().zip(c) {
                    *s += v;
                }
                pitches.push(m);
            }
            if pitches.len() < MIN_VOICED_FRAMES {
                return None;
            }
            let n = pitches.len();
            pitches.sort_by(|a, b| a.total_cmp(b));
            let mut f: Vec<f64> = sum.iter().map(|s| s / n as f64).collect();
            f.push(pitches[n / 2] as f64);
            Some((f, n))
        })
        .collect()
}

/// Z-scores every column (a constant column becomes 0).
#[doc(hidden)]
pub fn standardise(x: &mut [Vec<f64>]) {
    let dims = x[0].len();
    for j in 0..dims {
        let n = x.len() as f64;
        let mean = x.iter().map(|v| v[j]).sum::<f64>() / n;
        let sd = (x.iter().map(|v| (v[j] - mean).powi(2)).sum::<f64>() / n).sqrt();
        for v in x.iter_mut() {
            v[j] = if sd > 1e-12 { (v[j] - mean) / sd } else { 0.0 };
        }
    }
}

/// 2-means from several deterministic starts (each of the points farthest from the
/// mean against the point farthest from it); the lowest within-group sum wins.
#[doc(hidden)]
pub fn two_means(x: &[Vec<f64>]) -> (Vec<usize>, [Vec<f64>; 2]) {
    let d2 = |a: &[f64], b: &[f64]| a.iter().zip(b).map(|(p, q)| (p - q) * (p - q)).sum::<f64>();
    let dims = x[0].len();
    let zero = vec![0.0; dims];
    let mut order: Vec<usize> = (0..x.len()).collect();
    order.sort_by(|&a, &b| d2(&x[b], &zero).total_cmp(&d2(&x[a], &zero)));
    let mut best: Option<(f64, Vec<usize>, [Vec<f64>; 2])> = None;
    for &s in order.iter().take(8) {
        let far = (0..x.len()).max_by(|&a, &b| d2(&x[a], &x[s]).total_cmp(&d2(&x[b], &x[s]))).unwrap();
        let mut c = [x[s].clone(), x[far].clone()];
        let mut labels = vec![0usize; x.len()];
        for _ in 0..100 {
            let mut changed = false;
            for (i, v) in x.iter().enumerate() {
                let l = usize::from(d2(v, &c[1]) < d2(v, &c[0]));
                if l != labels[i] {
                    labels[i] = l;
                    changed = true;
                }
            }
            for (g, cg) in c.iter_mut().enumerate() {
                let members: Vec<&Vec<f64>> = x.iter().zip(&labels).filter(|(_, l)| **l == g).map(|(v, _)| v).collect();
                if members.is_empty() {
                    continue;
                }
                for j in 0..dims {
                    cg[j] = members.iter().map(|v| v[j]).sum::<f64>() / members.len() as f64;
                }
            }
            if !changed {
                break;
            }
        }
        let inertia: f64 = x.iter().zip(&labels).map(|(v, &l)| d2(v, &c[l])).sum();
        if best.as_ref().is_none_or(|b| inertia < b.0) {
            best = Some((inertia, labels, c));
        }
    }
    let (_, labels, c) = best.unwrap();
    (labels, c)
}

const N_MEL: usize = 26;
const N_CEPS: usize = 12;

/// Mel-frequency cepstra of 25 ms Hann frames (100 Hz .. 7.6 kHz, 26 bands, c1..c12).
struct Mfcc {
    win: usize,
    nfft: usize,
    window: Vec<f32>,
    bands: Vec<Vec<(usize, f32)>>,
    fft: std::sync::Arc<dyn realfft::RealToComplex<f32>>,
}

impl Mfcc {
    fn new(rate: f64) -> Mfcc {
        let win = ((0.025 * rate).round() as usize).max(64);
        let nfft = win.next_power_of_two();
        let window = (0..win).map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / win as f64).cos()) as f32).collect();
        let mel = |f: f64| 2595.0 * (1.0 + f / 700.0).log10();
        let hz = |m: f64| 700.0 * (10f64.powf(m / 2595.0) - 1.0);
        let (lo, hi) = (mel(100.0), mel(7600.0_f64.min(rate / 2.0 - 1.0)));
        let edges: Vec<f64> = (0..N_MEL + 2).map(|i| hz(lo + (hi - lo) * i as f64 / (N_MEL + 1) as f64)).collect();
        let bin_hz = rate / nfft as f64;
        let bands = (0..N_MEL)
            .map(|b| {
                let (a, c, z) = (edges[b], edges[b + 1], edges[b + 2]);
                (0..=nfft / 2)
                    .filter_map(|k| {
                        let f = k as f64 * bin_hz;
                        let w = if f > a && f <= c {
                            (f - a) / (c - a)
                        } else if f > c && f < z {
                            (z - f) / (z - c)
                        } else {
                            0.0
                        };
                        (w > 0.0).then_some((k, w as f32))
                    })
                    .collect()
            })
            .collect();
        let fft = RealFftPlanner::<f32>::new().plan_fft_forward(nfft);
        Mfcc { win, nfft, window, bands, fft }
    }

    /// Cepstra of the frame centred on sample `centre`; None near the ends or in silence.
    fn frame(&self, samples: &[f32], centre: usize) -> Option<[f64; N_CEPS]> {
        let start = centre.checked_sub(self.win / 2)?;
        let seg = samples.get(start..start + self.win)?;
        let mut input = vec![0f32; self.nfft];
        for (i, (&s, &w)) in seg.iter().zip(&self.window).enumerate() {
            input[i] = s * w;
        }
        let mut spec = self.fft.make_output_vec();
        self.fft.process(&mut input, &mut spec).ok()?;
        let power: Vec<f32> = spec.iter().map(|c| c.norm_sqr()).collect();
        let logmel: Vec<f64> = self.bands.iter().map(|b| (b.iter().map(|&(k, w)| (power[k] * w) as f64).sum::<f64>() + 1e-10).ln()).collect();
        if logmel.iter().sum::<f64>() / N_MEL as f64 <= (1e-9f64).ln() {
            return None;
        }
        let mut out = [0f64; N_CEPS];
        for (c, o) in out.iter_mut().enumerate() {
            let q = (c + 1) as f64;
            *o = logmel
                .iter()
                .enumerate()
                .map(|(m, &v)| v * (std::f64::consts::PI * q * (m as f64 + 0.5) / N_MEL as f64).cos())
                .sum();
        }
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f64 = 16_000.0;
    const HOP: f64 = 0.01;

    /// A voice: harmonics of `midi` shaped by a formant-like tilt (`bright` > 1 is brighter).
    fn voice(seconds: f64, midi: f64, bright: f64, out: &mut Vec<f32>) {
        let f0 = 440.0 * 2f64.powf((midi - 69.0) / 12.0);
        let n = (seconds * RATE) as usize;
        let base = out.len();
        for i in 0..n {
            let t = (base + i) as f64 / RATE;
            let mut s = 0.0;
            for h in 1..=20 {
                let f = f0 * h as f64;
                if f > 7000.0 {
                    break;
                }
                s += (2.0 * std::f64::consts::PI * f * t).sin() * (1.0 / (h as f64).powf(2.0 / bright));
            }
            out.push((0.2 * s) as f32);
        }
    }

    fn song(parts: &[(f64, f64)]) -> (Vec<f32>, Vec<f32>, Vec<LineSpan>) {
        let mut samples = Vec::new();
        let mut midi = Vec::new();
        let mut lines = Vec::new();
        for &(m, bright) in parts {
            let start = samples.len() as f64 / RATE;
            voice(2.0, m, bright, &mut samples);
            midi.extend(std::iter::repeat_n(m as f32, 200));
            lines.push(LineSpan { start, end: start + 2.0, skip: false });
        }
        (samples, midi, lines)
    }

    #[test]
    fn credits() {
        assert!(credits_several("I Had Some Help (Feat. Someone)", "Post Malone"));
        assert!(credits_several("Song", "Daryl Hall & John Oates"));
        assert!(!credits_several("Teenage Dirtbag", "Wheatus"));
        assert!(!credits_several("Feathers", "Solo"));
    }

    #[test]
    fn labels_from_the_lyrics_win_and_default_to_the_first_singer() {
        let s = from_lyrics(&[None, Some(2), Some(3), None]).unwrap();
        assert_eq!((s.count, s.per_line.clone(), s.source), (2, vec![1, 2, 3, 1], "lyrics"));
        assert!(from_lyrics(&[None, None]).is_none());
    }

    #[test]
    fn two_distinct_voices_in_verses_are_a_duet_only_when_credited() {
        // Verse A (low, dark), verse B (high, bright), A again, B again: 4 lines each.
        let mut parts = Vec::new();
        for (m, b) in [(50.0, 0.7), (64.0, 2.5), (50.0, 0.7), (64.0, 2.5)] {
            for k in 0..4 {
                parts.push((m + k as f64, b));
            }
        }
        let (s, m, l) = song(&parts);
        let d = from_voice(&s, RATE, &m, HOP, &l, true);
        assert_eq!(d.count, 2, "{d:?}");
        assert_eq!(d.source, "voice");
        assert_eq!(&d.per_line[0..4], &[d.per_line[0]; 4]);
        assert_ne!(d.per_line[0], d.per_line[4]);
        assert_eq!(d.per_line[0..8], d.per_line[8..16]);
        // Not credited to several performers: one singer.
        let one = from_voice(&s, RATE, &m, HOP, &l, false);
        assert_eq!((one.count, one.per_line.iter().all(|&x| x == 1)), (1, true));
        // The owner says there are two (D-289): the same split, credits or not.
        let asked = split_voice(&s, RATE, &m, HOP, &l);
        assert_eq!((asked.count, &asked.per_line), (2, &d.per_line));
    }

    #[test]
    fn one_steady_voice_is_one_singer() {
        // Pitches spread like a bell round one centre (normal quantiles, shuffled), the
        // brightness varying a little with them: one voice, not two.
        let z = [-1.86, -1.32, -1.01, -0.77, -0.57, -0.40, -0.24, -0.08, 0.08, 0.24, 0.40, 0.57, 0.77, 1.01, 1.32, 1.86];
        let order = [7, 12, 2, 9, 14, 0, 5, 11, 3, 15, 8, 1, 13, 6, 10, 4];
        let parts: Vec<(f64, f64)> = order.iter().map(|&k| (57.0 + 2.0 * z[k], 1.0 + 0.05 * z[k])).collect();
        let (s, m, l) = song(&parts);
        let d = from_voice(&s, RATE, &m, HOP, &l, true);
        assert_eq!(d.count, 1, "{d:?}");
    }

    #[test]
    fn too_few_lines_or_skipped_lines_are_one_singer() {
        let (s, m, mut l) = song(&[(50.0, 0.7), (64.0, 2.5), (50.0, 0.7)]);
        assert_eq!(from_voice(&s, RATE, &m, HOP, &l, true).count, 1);
        for x in &mut l {
            x.skip = true;
        }
        assert_eq!(from_voice(&s, RATE, &m, HOP, &l, true).lines_used, 0);
    }
}
