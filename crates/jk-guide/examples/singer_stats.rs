// SPDX-License-Identifier: GPL-3.0-or-later
//! What the singer detector (singers.rs, D-287) decides for each song, from the song's
//! own lead stem and stored pitch curve: separation, the second voice's share, how
//! much the lines come in runs, the decision, and the line-by-line singers as digits.
//! Never prints lyrics.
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
        let digits: String = d.per_line.iter().map(|x| char::from(b'0' + x)).collect();
        println!(
            "{name}\n  credits several: {several}; lines used {}; separation {:.2}; share {:.2}; runs {:.2}; if credited: {} singer(s); decided: {}\n  {}",
            d.lines_used, d.separation, d.share, d.runs, d.count, decided.count, if d.count == 2 { digits } else { String::new() }
        );
    }
}
