// SPDX-License-Identifier: GPL-3.0-or-later
//! The melody a practice session draws and grades, read from the stored pitch curve
//! (owner, 2026-12-28: "go through practice mode ... make retroactive changes to every song
//! if you find a way to improve accuracy"; DECISIONS D-297).
//!
//! The stored notes were cut without knowing which piano keys the song uses, and the
//! session then rounded each to a key and folded short ones into their neighbours
//! ([`crate::singable`]). Every step was reasonable, but a real short note was often folded
//! into the one beside it, and a slide's middle became a note of its own. Here the keys are
//! decided at once: for every voiced stretch of the curve, the sequence of keys (semitones
//! of the recording's own tuning) that explains the frames best, with
//!
//! - a cost per frame for the distance to its key (squared, capped, so a wrong frame or a
//!   vibrato swing cannot buy a note),
//! - little weight for frames where the pitch is moving fast (a scoop, a slide and a fall
//!   say little about which note is meant),
//! - a cost for every change of key, lower where a word begins or the voice dips between
//!   two syllables, and no note under 80 ms.
//!
//! It is an exact minimum (dynamic programming), not a chain of repairs. Words only make a
//! change cheaper; they never move or create a note (WO2 trap 9). A note sung over two
//! words is then split where the second begins, so each word has its bar.
//!
//! What the stored guide knows beyond the curve is kept: spoken stretches stay out, notes
//! the builder heard as voiceless stay ungraded, octave doubts stay with their notes.
//! Measured on 40 annotated singers: docs/benchmarks/practice-guide.md, "Builder 0.5.0".

use jk_format::Lyrics;
use jk_format::guide::{Curve, GuideDoc, GuideNote, Span, TAG_BACK, TAG_LVDB, TAG_VOIC};
use serde_json::Map;

use crate::singable;

/// Cost of a change of key (squared semitones x frames) ...
const CHANGE: f64 = 7.0;
/// ... where a word begins or the voice dips.
const CHANGE_AT_SYLLABLE: f64 = 4.5;
/// The most one frame can cost: this many semitones off, squared.
const CAP_ST: f64 = 2.0;
/// The pitch speed (semitones per second) at which a frame counts half.
const HALF_SPEED: f64 = 10.0;
/// The least a moving frame counts.
const MIN_WEIGHT: f64 = 0.15;
/// The shortest note (s).
const MIN_NOTE_S: f64 = 0.08;
/// Frames quieter than the vocal's loud level by more than this are not singing (dB).
const FLOOR_DB: f64 = 35.0;
/// Dropouts up to this long (s) inside a steady pitch are bridged.
const BRIDGE_S: f64 = 0.03;
/// A change this close (s) to the start of a word is at the word.
const NEAR_WORD_S: f64 = 0.045;
/// A dip this deep (dB) between two louder parts within 150 ms is a syllable boundary.
const DIP_DB: f64 = 4.0;
/// The two parts of a note split at a word are at least this long (s).
const SPLIT_MIN_S: f64 = 0.08;
/// Spoken spans shorter than this (s) are detection noise (as in `singable`).
const MIN_SPOKEN_S: f64 = 1.0;
/// Bars shorter than this (s) are not drawn.
const DROP_S: f64 = 0.06;
/// The longest slide into a note that is forgiven (s).
const MAX_GLIDE_S: f64 = 0.3;
/// A lead note is graded from 0.44 on the stored notes' confidence scale (0.5 / 1.14): the
/// lowest cut at which no more of the graded time is wrong than before D-297
/// (practice-guide.md, "Builder 0.5.0"). Notes from the backing vocals keep the stricter 0.5.
const LEAD_CONFIDENCE: f64 = 1.14;

fn dur(n: &GuideNote) -> f64 {
    n.end - n.start
}

/// Frame levels smoothed over 50 ms (power mean).
fn smooth(level: &[f32]) -> Vec<f64> {
    let p: Vec<f64> = level.iter().map(|&d| 10f64.powf(f64::from(d) / 10.0)).collect();
    (0..p.len())
        .map(|k| {
            let (a, b) = (k.saturating_sub(2), (k + 3).min(p.len()));
            10.0 * (p[a..b].iter().sum::<f64>() / (b - a) as f64 + 1e-12).log10()
        })
        .collect()
}

/// One decoded note, in frames.
#[derive(Clone, Copy, Debug)]
struct Seg {
    a: usize,
    b: usize,
    /// The key, in semitones of the recording's tuning.
    key: f64,
}

/// The cheapest sequence of keys for one voiced stretch `x` (tuned semitones), which starts
/// at frame `off`; `easy[k]`: a change just before frame `k` is at a syllable.
fn decode(x: &[f64], off: usize, hop: f64, easy: &[bool], out: &mut Vec<Seg>) {
    let m = x.len();
    let min_len = ((MIN_NOTE_S / hop).round() as usize).clamp(1, m);
    // Pitch speed from a 3-frame mean.
    let at = |k: isize| x[k.clamp(0, m as isize - 1) as usize];
    let mean3: Vec<f64> = (0..m as isize).map(|k| (at(k - 1) + at(k) + at(k + 1)) / 3.0).collect();
    let weight: Vec<f64> = (0..m)
        .map(|k| {
            let (p, q) = (k.saturating_sub(1), (k + 1).min(m - 1));
            let v = if q > p { (mean3[q] - mean3[p]).abs() / ((q - p) as f64 * hop) } else { 0.0 };
            (1.0 / (1.0 + (v / HALF_SPEED).powi(2))).max(MIN_WEIGHT)
        })
        .collect();
    let lo = x.iter().copied().fold(f64::INFINITY, f64::min).floor();
    let hi = x.iter().copied().fold(f64::NEG_INFINITY, f64::max).ceil();
    let keys = (hi - lo) as usize + 1;
    // Running cost of each key: `sum[k]` over the frames before the current one.
    let mut sum = vec![0.0f64; keys];
    // Per key: the best cost of a note that began at some frame i (minus the sum there).
    let mut open = vec![f64::INFINITY; keys];
    let mut open_at = vec![0usize; keys];
    let mut best = vec![f64::INFINITY; m + 1];
    let mut key_of = vec![0usize; m + 1];
    let mut from = vec![0usize; m + 1];
    best[0] = 0.0;
    // Sums at the last `min_len` frames, for opening notes min_len frames back.
    let mut hist: Vec<Vec<f64>> = Vec::with_capacity(min_len + 1);
    hist.push(sum.clone());
    for j in 1..=m {
        let w = weight[j - 1];
        for (k, s) in sum.iter_mut().enumerate() {
            let d = (x[j - 1] - (lo + k as f64)).abs().min(CAP_ST);
            *s += w * d * d;
        }
        hist.push(sum.clone());
        if hist.len() > min_len + 1 {
            hist.remove(0);
        }
        if j >= min_len {
            let i = j - min_len;
            if best[i].is_finite() {
                let change = if i == 0 {
                    0.0
                } else if easy[off + i] {
                    CHANGE_AT_SYLLABLE
                } else {
                    CHANGE
                };
                for k in 0..keys {
                    let c = best[i] + change - hist[0][k];
                    if c < open[k] {
                        open[k] = c;
                        open_at[k] = i;
                    }
                }
            }
            for k in 0..keys {
                let c = open[k] + sum[k];
                if c < best[j] {
                    best[j] = c;
                    key_of[j] = k;
                    from[j] = open_at[k];
                }
            }
        }
    }
    let first = out.len();
    let mut j = m;
    while j > 0 {
        let i = from[j];
        out.push(Seg { a: off + i, b: off + j, key: lo + key_of[j] as f64 });
        j = i;
    }
    out[first..].reverse();
}

/// Replaces `doc`'s notes with the melody read from `curve` (module docs), cleaned as a
/// session shows it: `singable`'s octave alignment, then `fit_to_words`. Without a usable
/// curve it is `singable` and `fit_to_words` on the stored notes, as before D-297.
/// Word references are made again.
pub fn melody(doc: &mut GuideDoc, curve: Option<&Curve>, lyrics: Option<&Lyrics>, is_override: bool, offset_ms: i64) {
    let read = curve.and_then(|c| read_notes(doc, c, lyrics, offset_ms));
    let Some(notes) = read else {
        singable::singable(doc);
        singable::fit_to_words(doc, lyrics, offset_ms);
        return;
    };
    doc.spans.retain(|s: &Span| s.kind != "spoken" || s.end - s.start >= MIN_SPOKEN_S);
    doc.notes = notes;
    singable::settle_octaves(&mut doc.notes);
    crate::set_word_refs(doc, lyrics, is_override, offset_ms);
    singable::fit_to_words(doc, lyrics, offset_ms);
}

fn read_notes(doc: &GuideDoc, curve: &Curve, lyrics: Option<&Lyrics>, offset_ms: i64) -> Option<Vec<GuideNote>> {
    let midi = curve.midi()?;
    let voic = curve.field(TAG_VOIC)?;
    let level = curve.field(TAG_LVDB)?;
    let back = curve.field(TAG_BACK).filter(|b| b.len() == midi.len());
    let n = midi.len();
    let hop = curve.hop_s();
    if n == 0 || voic.len() != n || level.len() != n || !(0.002..=0.05).contains(&hop) || curve.t0_us != 0 {
        return None;
    }
    let tuning = doc.tuning.use_cents / 100.0;
    let frame = |t: f64| ((t / hop).round().max(0.0) as usize).min(n);

    // Tuned semitones, NaN where nobody sings.
    let mut loud: Vec<f64> = (0..n).filter(|&k| midi[k] > 0.0).map(|k| f64::from(level[k])).collect();
    if loud.is_empty() {
        return Some(Vec::new());
    }
    loud.sort_by(f64::total_cmp);
    let loud = loud[((loud.len() - 1) as f64 * 0.95).round() as usize];
    let mut x: Vec<f64> = (0..n)
        .map(|k| if midi[k] > 0.0 && f64::from(level[k]) >= loud - FLOOR_DB { f64::from(midi[k]) - tuning } else { f64::NAN })
        .collect();
    for s in doc.spans.iter().filter(|s| s.kind == "spoken" && s.end - s.start >= MIN_SPOKEN_S) {
        x[frame(s.start)..frame(s.end)].fill(f64::NAN);
    }
    let bridge = (BRIDGE_S / hop).round() as usize;
    let mut k = 1;
    while k < n {
        if x[k].is_nan() && !x[k - 1].is_nan() {
            let a = k - 1;
            while k < n && x[k].is_nan() {
                k += 1;
            }
            if k < n && k - a - 1 <= bridge && (x[k] - x[a]).abs() < 1.5 {
                let (p, q) = (x[a], x[k]);
                for j in a + 1..k {
                    x[j] = p + (q - p) * (j - a) as f64 / (k - a) as f64;
                }
            }
        }
        k += 1;
    }

    // Where a change of key is cheaper: at the start of a word, at a dip of the voice.
    let off = offset_ms as f64 / 1000.0;
    let mut starts: Vec<f64> = lyrics.map(|l| l.lines.iter().flat_map(|ln| ln.words.iter().map(|w| w.start + off)).filter(|t| t.is_finite()).collect()).unwrap_or_default();
    starts.sort_by(f64::total_cmp);
    let mut easy = vec![false; n + 1];
    let near = (NEAR_WORD_S / hop) as usize;
    for &t in starts.iter().filter(|t| **t >= 0.0) {
        let k = frame(t);
        easy[k.saturating_sub(near)..(k + near + 1).min(n + 1)].fill(true);
    }
    let sm = smooth(level);
    let mut dips = vec![false; n + 1];
    let reach = (0.15 / hop).round() as usize;
    for k in 1..n.saturating_sub(1) {
        if sm[k] <= sm[k - 1] && sm[k] < sm[k + 1] {
            let top = |r: &[f64]| r.iter().copied().fold(f64::NEG_INFINITY, f64::max);
            if top(&sm[k.saturating_sub(reach)..k]) - sm[k] >= DIP_DB && top(&sm[k + 1..(k + 1 + reach).min(n)]) - sm[k] >= DIP_DB {
                dips[k] = true;
                easy[k.saturating_sub(2)..(k + 3).min(n + 1)].fill(true);
            }
        }
    }

    let mut segs: Vec<Seg> = Vec::new();
    let mut k = 0;
    let min_run = ((0.04 / hop).round() as usize).max(2);
    while k < n {
        if x[k].is_nan() {
            k += 1;
            continue;
        }
        let a = k;
        while k < n && !x[k].is_nan() {
            k += 1;
        }
        if k - a >= min_run {
            decode(&x[a..k], a, hop, &easy, &mut segs);
        }
    }

    // A note over the start of another word is split there: at the dip nearest to it, if
    // one is within 60 ms, else where the word starts.
    let least = (SPLIT_MIN_S / hop).round() as usize;
    let mut cut: Vec<Seg> = Vec::with_capacity(segs.len());
    for s in segs {
        let mut s = s;
        let from = starts.partition_point(|&t| t < s.a as f64 * hop);
        for &t in starts[from..].iter().take_while(|&&t| t < s.b as f64 * hop) {
            let w = frame(t);
            let reach = (0.06 / hop).round() as usize;
            let c = (w.saturating_sub(reach)..=(w + reach).min(n)).filter(|&k| dips[k]).min_by_key(|&k| k.abs_diff(w)).unwrap_or(w);
            if c >= s.a + least && c + least <= s.b {
                cut.push(Seg { b: c, ..s });
                s.a = c;
            }
        }
        cut.push(s);
    }

    let mut notes: Vec<GuideNote> = Vec::with_capacity(cut.len());
    let mut old = 0; // stored notes before this one end before the note starts
    for s in &cut {
        let half = hop / 2.0;
        let start = (s.a as f64 * hop - half).max(0.0);
        let end = s.b as f64 * hop - half;
        if end - start < DROP_S {
            continue;
        }
        // What the stored notes say about this stretch.
        while old < doc.notes.len() && doc.notes[old].end <= start {
            old += 1;
        }
        let (mut voiceless, mut high, mut low) = (0.0, 0.0, 0.0);
        for m in doc.notes[old..].iter().take_while(|m| m.start < end) {
            let o = (m.end.min(end) - m.start.max(start)).max(0.0);
            if !m.is_pitched() {
                voiceless += o;
            } else if m.octave == "maybe_high" {
                high += o;
            } else if m.octave == "maybe_low" {
                low += o;
            }
        }
        let len = end - start;
        let frames = &x[s.a..s.b];
        let on = |v: f64| (v - s.key).abs() < 0.6;
        let glide = frames.iter().position(|&v| on(v)).unwrap_or(0) as f64 * hop;
        let f = NoteFacts {
            voiced: voic[s.a..s.b].iter().map(|&v| f64::from(v)).sum::<f64>() / frames.len() as f64,
            on_key: frames.iter().filter(|&&v| on(v)).count() as f64 / frames.len() as f64,
            seconds: len,
            level_db: level[s.a..s.b].iter().map(|&v| f64::from(v)).sum::<f64>() / frames.len() as f64 - loud,
        };
        let from_backing = back.is_some_and(|b| 2 * b[s.a..s.b].iter().filter(|&&v| v > 0.0).count() > s.b - s.a);
        let mut confidence = f.confidence();
        if !from_backing {
            confidence = (confidence * LEAD_CONFIDENCE).min(1.0);
        }
        if voiceless > 0.5 * len {
            // (Clear of the cut, so that rounding does not lift it back.)
            confidence = confidence.min(doc.low_confidence - 0.01);
        }
        let flag = if high > 0.5 * len { "maybe_high" } else if low > 0.5 * len { "maybe_low" } else { "ok" };
        let r3 = |v: f64| (v * 1000.0).round() / 1000.0;
        notes.push(GuideNote {
            start: r3(start),
            end: r3(end),
            midi: r3(s.key + tuning),
            confidence: r3(confidence),
            kind: "pitched".into(),
            octave: flag.into(),
            glide_in: r3(glide.min(MAX_GLIDE_S).min(0.5 * len)),
            word: None,
            extra: Map::new(),
        });
    }
    // Two parts of one word on one key, a breath of silence apart, are one bar.
    let mut merged: Vec<GuideNote> = Vec::with_capacity(notes.len());
    for m in notes {
        if let Some(p) = merged.last_mut()
            && (p.midi - m.midi).abs() < 0.01
            && m.start - p.end <= 0.08
            && !starts.iter().any(|&t| t > p.end - 0.06 && t < m.start + 0.06)
        {
            let (a, b) = (dur(p), dur(&m));
            p.confidence = (p.confidence * a + m.confidence * b) / (a + b);
            p.end = m.end;
            continue;
        }
        merged.push(m);
    }
    Some(merged)
}

/// What is known of a decoded note.
struct NoteFacts {
    /// Mean voicing probability, 0..1.
    voiced: f64,
    /// Share of its frames within 0.6 semitone of its key.
    on_key: f64,
    seconds: f64,
    /// Mean level against the vocal's loud level (dB, about <= 0).
    level_db: f64,
}

impl NoteFacts {
    /// 0..1; from 0.5 the note is graded.
    fn confidence(&self) -> f64 {
        let level = if self.level_db < -25.0 { 0.6 } else { 1.0 };
        (self.voiced.clamp(0.0, 1.0).sqrt() * (0.4 + 0.6 * self.on_key) * (self.seconds / 0.1).min(1.0) * level).clamp(0.0, 1.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOP: u32 = 10_000;

    /// A curve from stretches of (seconds, start MIDI, end MIDI), 0 = silence.
    fn curve(parts: &[(f64, f64, f64)]) -> Curve {
        let (mut m, mut v, mut l) = (Vec::new(), Vec::new(), Vec::new());
        for &(s, a, b) in parts {
            let n = (s * 100.0).round() as usize;
            for k in 0..n {
                let sung = a > 0.0;
                m.push(if sung { (a + (b - a) * k as f64 / n as f64) as f32 } else { 0.0 });
                v.push(if sung { 0.95 } else { 0.02 });
                l.push(if sung { -20.0 } else { -80.0 });
            }
        }
        Curve::new(HOP, m, v, l)
    }

    fn doc(cents: f64) -> GuideDoc {
        serde_json::from_value(serde_json::json!({
            "guide_version": 1, "hop_s": 0.01, "low_confidence": 0.5,
            "tuning": {"cents": cents, "strength": 0.8, "use_cents": cents},
            "notes": [], "spans": [], "provenance": {"method": "test", "version": "0"}
        }))
        .expect("doc")
    }

    /// Lyrics with one line of words at these times.
    fn lyrics(words: &[(f64, f64)]) -> Lyrics {
        let ws: Vec<serde_json::Value> = words.iter().map(|&(s, e)| serde_json::json!({"start": s, "end": e, "chars": []})).collect();
        serde_json::from_value(serde_json::json!({"lines": [{"start": words[0].0, "end": words[words.len() - 1].1, "words": ws}]})).expect("lyrics")
    }

    fn keys(d: &GuideDoc) -> Vec<f64> {
        d.notes.iter().map(|n| n.midi).collect()
    }

    #[test]
    fn a_short_note_between_two_others_is_kept() {
        // A 0.12 s step up inside a line: `singable` used to fold it into its neighbour.
        let mut d = doc(0.0);
        melody(&mut d, Some(&curve(&[(0.5, 0.0, 0.0), (0.4, 60.0, 60.0), (0.12, 62.0, 62.0), (0.4, 59.0, 59.0)])), None, false, 0);
        assert_eq!(keys(&d), vec![60.0, 62.0, 59.0], "{:?}", d.notes);
        assert!((d.notes[0].start - 0.495).abs() < 0.011 && (d.notes[1].start - 0.9).abs() < 0.02, "{:?}", d.notes);
        assert!(d.notes.iter().all(|n| n.graded(0.5)));
    }

    #[test]
    fn a_scoop_belongs_to_its_note_and_vibrato_is_one_note() {
        let mut d = doc(0.0);
        melody(&mut d, Some(&curve(&[(0.12, 61.0, 64.0), (0.6, 64.0, 64.0)])), None, false, 0);
        assert_eq!(keys(&d), vec![64.0], "{:?}", d.notes);
        assert!(d.notes[0].glide_in > 0.05, "{:?}", d.notes);

        let mut c = curve(&[(1.2, 67.0, 67.0)]);
        for (k, m) in c.fields[0].values.iter_mut().enumerate() {
            *m += (0.7 * (2.0 * std::f64::consts::PI * 5.5 * k as f64 * 0.01).sin()) as f32;
        }
        let mut d = doc(0.0);
        melody(&mut d, Some(&c), None, false, 0);
        assert_eq!(keys(&d), vec![67.0], "{:?}", d.notes);
    }

    #[test]
    fn keys_follow_the_recordings_tuning() {
        let mut d = doc(-40.0);
        melody(&mut d, Some(&curve(&[(0.5, 59.65, 59.65), (0.5, 61.55, 61.55)])), None, false, 0);
        assert_eq!(keys(&d), vec![59.6, 61.6], "{:?}", d.notes);
    }

    #[test]
    fn one_held_key_over_two_words_is_a_bar_for_each() {
        let mut d = doc(0.0);
        let l = lyrics(&[(0.0, 0.5), (0.5, 1.0)]);
        melody(&mut d, Some(&curve(&[(1.0, 60.0, 60.0), (0.2, 0.0, 0.0)])), Some(&l), false, 0);
        assert_eq!(keys(&d), vec![60.0, 60.0], "{:?}", d.notes);
        assert!((d.notes[1].start - 0.5).abs() < 0.011, "{:?}", d.notes);
        assert_eq!(d.notes.iter().map(|n| n.word.as_ref().map(|w| w.1)).collect::<Vec<_>>(), vec![Some(0), Some(1)]);
    }

    #[test]
    fn spoken_stretches_stay_out_and_voiceless_notes_are_not_graded() {
        let mut d = doc(0.0);
        d.spans = serde_json::from_value(serde_json::json!([{"start": 0.0, "end": 1.5, "kind": "spoken"}])).expect("spans");
        d.notes = serde_json::from_value(serde_json::json!([
            {"start": 2.0, "end": 2.5, "midi": 60.0, "confidence": 0.9, "kind": "unpitched", "octave": "unchecked", "glide_in": 0.0}
        ]))
        .expect("notes");
        melody(&mut d, Some(&curve(&[(1.5, 60.0, 60.0), (0.5, 0.0, 0.0), (0.5, 60.0, 60.0), (0.3, 0.0, 0.0), (0.5, 62.0, 62.0)])), None, false, 0);
        assert_eq!(keys(&d), vec![60.0, 62.0], "{:?}", d.notes);
        assert!(!d.notes[0].graded(d.low_confidence) && d.notes[1].graded(d.low_confidence), "{:?}", d.notes);
    }

    #[test]
    fn backing_vocal_notes_need_more_confidence_to_be_graded() {
        // Voicing 0.22: sqrt = 0.47, graded as a lead note (x 1.14), not from the backing.
        let mut c = curve(&[(0.5, 60.0, 60.0)]);
        c.fields[1].values.fill(0.22);
        let mut d = doc(0.0);
        melody(&mut d, Some(&c), None, false, 0);
        assert!(d.notes[0].graded(d.low_confidence), "{:?}", d.notes);
        c.fields.push(jk_format::guide::CurveField { tag: TAG_BACK, format: jk_format::guide::CURVE_F32, values: vec![1.0; 50] });
        let mut d = doc(0.0);
        melody(&mut d, Some(&c), None, false, 0);
        assert!(!d.notes[0].graded(d.low_confidence), "{:?}", d.notes);
    }

    #[test]
    fn without_a_curve_the_stored_notes_are_used() {
        let mut d = doc(0.0);
        d.notes = serde_json::from_value(serde_json::json!([
            {"start": 0.0, "end": 0.5, "midi": 60.1, "confidence": 0.9, "kind": "pitched", "octave": "ok", "glide_in": 0.0}
        ]))
        .expect("notes");
        let mut old = d.clone();
        melody(&mut d, None, None, false, 0);
        singable::singable(&mut old);
        assert_eq!(d.notes, old.notes);
        // An empty or silent curve gives no bars and no panic.
        let mut d = doc(0.0);
        melody(&mut d, Some(&curve(&[(1.0, 0.0, 0.0)])), None, false, 0);
        assert!(d.notes.is_empty());
    }
}
