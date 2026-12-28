// SPDX-License-Identifier: GPL-3.0-or-later
//! What the backing-vocal fill (builder 0.5.0, D-297) would change in real songs, without
//! writing anything: builds each song's guide twice, with and without the fill, and prints
//! both as the app shows them, as JSON lines (times and pitches only, no lyrics).
//!
//! cargo run -p jk-guide --release --example fill_stats -- [--set name=value]... <song.jksong>...
use jk_format::SongFile;
use jk_format::guide::{GuideDoc, TAG_BACK};
use jk_pitch::guide::GuideConfig;
use serde_json::json;

fn notes(d: &GuideDoc) -> Vec<serde_json::Value> {
    d.notes
        .iter()
        .map(|n| json!([n.start, n.end, n.midi, n.confidence, n.graded(d.low_confidence), n.is_pitched(), n.octave, n.word.as_ref().map(|w| (w.0, w.1)), n.glide_in]))
        .collect()
}

fn main() {
    let mut cfg = GuideConfig::default();
    let mut songs = Vec::new();
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        if a == "--set" {
            let kv = args.next().expect("--set name=value");
            let (k, v) = kv.split_once('=').expect("name=value");
            assert!(cfg.set(k, v.parse().expect("a number")), "unknown setting {k}");
        } else {
            songs.push(std::path::PathBuf::from(a));
        }
    }
    let app = jk_guide::app_stamp("fill_stats", "0");
    for path in songs {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let t = std::time::Instant::now();
        let mut ctl = jk_guide::BuildControl { cancel: None, progress: None };
        let built = match jk_guide::build_for_song(&path, &cfg, &app, &mut ctl) {
            Ok(b) => b,
            Err(e) => {
                println!("{}", json!({"song": name, "error": e.to_string()}));
                continue;
            }
        };
        let song = SongFile::open(&path).expect("open");
        let lyrics = song.effective_lyrics().ok().flatten();
        let off = song.effective_settings().lyrics_offset_ms;
        let is_override = song.user_state().lyrics_override.is_some();
        let mut d = built.doc.clone();
        jk_guide::melody::melody(&mut d, Some(&built.curve), lyrics.as_ref(), is_override, off);
        let filled = built.curve.field(TAG_BACK).map_or(0, |v| v.iter().filter(|&&x| x > 0.0).count());
        println!("{}", json!({"song": name, "seconds": t.elapsed().as_secs_f64(), "filled_s": filled as f64 * 0.01,
            "raw": notes(&built.doc), "view": notes(&d),
            "spans": d.spans.iter().map(|s| json!([s.start, s.end, s.kind])).collect::<Vec<_>>()}));
    }
}
