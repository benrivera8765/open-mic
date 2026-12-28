// SPDX-License-Identifier: GPL-3.0-or-later
//! The practice melody of WAV files, as a session would draw and grade it, for
//! measurements against annotated singing (docs/benchmarks/practice-guide.md, "Builder 0.5.0").
//!
//! cargo run -p jk-guide --release --example wav_view -- [--set name=value]... < jobs.txt
//!
//! One job per line of standard input: `LEAD.wav [TAB BACKING.wav|- [TAB CURVE.csv|- [TAB
//! LYRICS.json|-]]]` (32-bit float mono WAV; curve `t,f0_hz,conf`, used instead of the
//! tracker's; a song file's lyrics document). `--old` first: the view before D-297. Prints
//! one JSON line per job: `{"file", "filled_frames", "tuning", "raw": [...], "view": [...]}`,
//! notes as `[start, end, midi, confidence, graded, pitched, glide_in]`.
use std::io::BufRead;

use jk_format::guide::{GuideDoc, GuideSource};
use jk_pitch::guide::{self, GuideConfig, PitchCurve};
use serde_json::json;

fn wav(path: &str) -> (Vec<f32>, u32) {
    let b = std::fs::read(path).expect("read wav");
    let u32le = |o: usize| u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]);
    let (mut pos, mut rate) = (12usize, 0u32);
    while pos + 8 <= b.len() {
        let len = u32le(pos + 4) as usize;
        match &b[pos..pos + 4] {
            b"fmt " => {
                rate = u32le(pos + 12);
                assert_eq!((b[pos + 10], b[pos + 22]), (1, 32), "{path}: mono 32-bit float only");
            }
            b"data" => {
                let end = (pos + 8 + len).min(b.len());
                return (b[pos + 8..end].chunks(4).filter(|c| c.len() == 4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect(), rate);
            }
            _ => {}
        }
        pos += 8 + len + (len & 1);
    }
    panic!("{path}: no data");
}

fn csv_curve(path: &str, frames: usize, hop: f64) -> PitchCurve {
    let mut rows: Vec<(f64, f32, f32)> = Vec::new();
    for l in std::fs::read_to_string(path).expect("read curve").lines().skip(1) {
        let mut p = l.split(',').map(|x| x.trim().parse::<f64>().unwrap_or(0.0));
        rows.push((p.next().unwrap_or(0.0), p.next().unwrap_or(0.0) as f32, p.next().unwrap_or(0.0) as f32));
    }
    let mut c = PitchCurve { hop_s: hop, f0_hz: vec![0.0; frames], conf: vec![0.0; frames], level_db: vec![-120.0; frames] };
    let mut j = 0;
    for k in 0..frames {
        let t = k as f64 * hop;
        while j + 1 < rows.len() && (rows[j + 1].0 - t).abs() <= (rows[j].0 - t).abs() {
            j += 1;
        }
        if let Some(r) = rows.get(j).filter(|r| (r.0 - t).abs() <= 0.02) {
            c.f0_hz[k] = r.1;
            c.conf[k] = r.2;
        }
    }
    c
}

fn notes(d: &GuideDoc) -> Vec<serde_json::Value> {
    d.notes.iter().map(|n| json!([n.start, n.end, n.midi, n.confidence, n.graded(d.low_confidence), n.is_pitched(), n.glide_in])).collect()
}

fn main() {
    let mut cfg = GuideConfig::default();
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    // `--old`: the view before D-297 (`singable` on the stored notes).
    let old_view = args.first().is_some_and(|a| a == "--old");
    if old_view {
        args.remove(0);
    }
    for a in args.chunks(2) {
        let (k, v) = a[1].split_once('=').expect("--set name=value");
        assert!(a[0] == "--set" && cfg.set(k, v.parse().expect("a number")), "unknown setting {k}");
    }
    let jobs: Vec<String> = std::io::stdin().lock().lines().map_while(Result::ok).filter(|l| !l.is_empty()).collect();
    for job in jobs {
        let mut f = job.split('\t');
        let lead = f.next().unwrap_or_default();
        let (x, rate) = wav(lead);
        let backing = f.next().filter(|p| *p != "-");
        let mut a = guide::prepare(&x, 1, rate);
        let mut curve = match f.next().filter(|p| *p != "-") {
            Some(p) => {
                let n = (x.len() as f64 / f64::from(rate) / cfg.hop_s) as usize + 1;
                csv_curve(p, n, cfg.hop_s)
            }
            None => guide::pitch_curve(&a, &cfg),
        };
        if curve.level_db.iter().all(|&l| l <= -120.0) {
            curve.level_db = guide::levels(&a, &cfg, curve.len());
        }
        let mut filled = 0;
        if let Some(p) = backing.filter(|_| cfg.fill_margin_db > 0.0) {
            let (y, r) = wav(p);
            let b = guide::prepare(&y, 1, r);
            let bc = guide::pitch_curve(&b, &cfg);
            filled = guide::fill_from_backing(&mut curve, &mut a, &bc, &b, &cfg).iter().filter(|&&u| u).count();
        }
        let g = guide::segment(curve, &a, &cfg);
        let ctx = jk_guide::DocContext {
            duration_s: x.len() as f64 / f64::from(rate),
            cfg: &cfg,
            source: GuideSource {
                role: "lead_vocal".into(),
                chunk: "stem.lead_vocal".into(),
                length: 0,
                crc32: 0,
                sha256: String::new(),
                sample_rate: rate,
                channels: 1,
                extra: Default::default(),
            },
            analysis_rate_hz: a.sample_rate,
            app: jk_guide::app_stamp("wav_view", "0"),
            created_utc: String::new(),
            seconds: 0.0,
        };
        let (mut d, c) = jk_guide::doc_from_guide(&g, &ctx);
        let lyrics: Option<jk_format::Lyrics> =
            f.next().filter(|p| *p != "-").and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok());
        jk_guide::set_word_refs(&mut d, lyrics.as_ref(), false, 0);
        let raw = notes(&d);
        if old_view {
            jk_guide::singable::singable(&mut d);
            jk_guide::singable::fit_to_words(&mut d, lyrics.as_ref(), 0);
        } else {
            jk_guide::melody::melody(&mut d, Some(&c), lyrics.as_ref(), false, 0);
        }
        println!("{}", json!({"file": lead, "filled_frames": filled, "tuning": [d.tuning.cents, d.tuning.strength, d.tuning.use_cents], "raw": raw, "view": notes(&d)}));
    }
}
