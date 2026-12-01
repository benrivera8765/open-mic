// SPDX-License-Identifier: GPL-3.0-or-later
//! The singer detector's figures for each song (singers.rs, D-287, D-289), from the
//! song's own lead stem and stored pitch curve, one line per song: C when the credits
//! name several performers; sung lines; the split's separation, second voice's share,
//! runs and BIC gain; the median pitch gap between the voices (semitones); the same
//! split on timbre with the pitch's linear effect removed (res: separation, share,
//! runs, agreement with the split); and on timbre alone (mf). Never prints lyrics.
//!
//! cargo run --release -p jk-guide --example singer_stats -- <song.jksong>...

use jk_format::SongFile;
use jk_guide::singers::{self, LineSpan};

fn main() {
    for path in std::env::args().skip(1) {
        let name = std::path::Path::new(&path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let Ok(song) = SongFile::open(&path) else {
            println!("{name}: cannot open");
            continue;
        };
        let Some(stem) = song.manifest().stem("lead_vocal").cloned() else {
            println!("{name}: no lead stem");
            continue;
        };
        let Ok(Some((_, Some(curve)))) = jk_format::guide::read_guide(&song) else {
            println!("{name}: no guide curve");
            continue;
        };
        let Some(midi) = curve.fields.iter().find(|f| &f.tag == b"MIDI").map(|f| f.values.clone()) else {
            println!("{name}: no MIDI field");
            continue;
        };
        let Ok(Some(lyrics)) = song.effective_lyrics() else {
            println!("{name}: no lyrics");
            continue;
        };
        let reader = song.chunk_reader(&stem.chunk).expect("stem");
        let mut dec = jk_format::decode::StemDecoder::new(reader, false).expect("decoder");
        let ch = dec.channels.max(1);
        let rate = dec.sample_rate;
        let scale = stem.gain / 2f64.powi(dec.bits_per_sample as i32 - 1) / ch as f64;
        let mut mono: Vec<f32> = Vec::new();
        let mut block = Vec::new();
        while let Some((_, frames)) = dec.next_block(&mut block).expect("decode") {
            for f in 0..frames {
                let s: i64 = block[f * ch..(f + 1) * ch].iter().map(|&x| x as i64).sum();
                mono.push((s as f64 * scale) as f32);
            }
        }
        let a = jk_pitch::guide::prepare(&mono, 1, rate);
        drop(mono);
        let backing = lyrics.backing_words();
        let lines: Vec<LineSpan> = lyrics
            .lines
            .iter()
            .zip(&backing)
            .map(|(l, b)| LineSpan { start: l.start, end: l.end, skip: l.words.is_empty() || (!b.is_empty() && b.iter().all(|&x| x)) })
            .collect();
        let m = song.manifest();
        let several = singers::credits_several(&m.title, &m.artist);
        let hop = f64::from(curve.hop_us) / 1e6;
        let d = singers::from_voice(&a.samples, a.sample_rate, &midi, hop, &lines, true);
        let decided = singers::from_voice(&a.samples, a.sample_rate, &midi, hop, &lines, several);
        let feats = singers::line_features(&a.samples, a.sample_rate, &midi, hop, &lines);
        let used: Vec<usize> = (0..lines.len()).filter(|&i| feats[i].is_some()).collect();
        if used.len() < 8 {
            println!("{name:<44} few lines");
            continue;
        }
        let fr: Vec<usize> = used.iter().map(|&i| feats[i].as_ref().unwrap().1).collect();
        let raw: Vec<Vec<f64>> = used.iter().map(|&i| feats[i].as_ref().unwrap().0.clone()).collect();
        let pitch: Vec<f64> = raw.iter().map(|v| v[12]).collect();
        // Main split (as from_voice).
        let mut x = raw.clone();
        singers::standardise(&mut x);
        for v in &mut x {
            v[12] *= 1.5;
        }
        let (sep, share, runs, lab, first) = split(&x, &fr);
        let med = |g: bool| {
            let mut v: Vec<f64> = pitch.iter().zip(&lab).filter(|(_, l)| (**l == first) == g).map(|(p, _)| *p).collect();
            v.sort_by(|a, b| a.total_cmp(b));
            if v.is_empty() { 0.0 } else { v[v.len() / 2] }
        };
        let gap = med(false) - med(true);
        // Timbre with the pitch's linear effect removed.
        let n = raw.len() as f64;
        let pm = pitch.iter().sum::<f64>() / n;
        let pv = pitch.iter().map(|p| (p - pm).powi(2)).sum::<f64>() / n;
        let mut t: Vec<Vec<f64>> = vec![vec![0.0; 12]; raw.len()];
        for j in 0..12 {
            let ym = raw.iter().map(|v| v[j]).sum::<f64>() / n;
            let cov = raw.iter().zip(&pitch).map(|(v, p)| (v[j] - ym) * (p - pm)).sum::<f64>() / n;
            let b = if pv > 1e-9 { cov / pv } else { 0.0 };
            for (k, v) in raw.iter().enumerate() {
                t[k][j] = v[j] - ym - b * (pitch[k] - pm);
            }
        }
        singers::standardise(&mut t);
        let (tsep, tshare, truns, tlab, _) = split(&t, &fr);
        let same = lab.iter().zip(&tlab).filter(|(a, b)| a == b).count() as f64 / n;
        let agree = same.max(1.0 - same);
        let mut m: Vec<Vec<f64>> = raw.iter().map(|v| v[..12].to_vec()).collect();
        singers::standardise(&mut m);
        let (msep, mshare, mruns, _, _) = split(&m, &fr);
        println!(
            "{:<44} {} {:>3} | {:.2} {:.2} {:.2} b{:+.2} | gap {:+5.1} | res {:.2} {:.2} {:.2} ag{:.2} | mf {:.2} {:.2} {:.2}",
            name.chars().take(44).collect::<String>(),
            if several { "C" } else { "-" },
            used.len(),
            sep, share, runs, d.bic_gain, gap, tsep, tshare, truns, agree, msep, mshare, mruns
        );
        let _ = decided;
    }
}

/// 2-means split: (separation, share of the smaller voice by lines, runs, labels, first).
fn split(x: &[Vec<f64>], frames: &[usize]) -> (f64, f64, f64, Vec<usize>, usize) {
    let (labels, c) = singers::two_means(x);
    let d = |a: &[f64], b: &[f64]| a.iter().zip(b).map(|(p, q)| (p - q) * (p - q)).sum::<f64>().sqrt();
    let between = d(&c[0], &c[1]);
    let spread = (x.iter().zip(&labels).map(|(v, &l)| d(v, &c[l]).powi(2)).sum::<f64>() / x.len() as f64).sqrt();
    let sep = if spread > 0.0 { between / spread } else { 0.0 };
    let mut f = [0usize; 2];
    for (k, &l) in labels.iter().enumerate() {
        f[l] += frames[k];
    }
    let first = if f[0] >= f[1] { 0 } else { 1 };
    let share = labels.iter().filter(|&&l| l != first).count() as f64 / labels.len() as f64;
    let runs = labels.windows(2).filter(|w| w[0] == w[1]).count() as f64 / (labels.len() - 1).max(1) as f64;
    (sep, share, runs, labels, first)
}
