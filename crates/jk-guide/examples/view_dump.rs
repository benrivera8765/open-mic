// SPDX-License-Identifier: GPL-3.0-or-later
//! What a practice session draws and grades, for each song, as JSON lines: the stored
//! guide after `melody` (the app's own path, guide_view.rs), or with `--old` after
//! `singable` and `fit_to_words` on the stored notes (before D-297), with the
//! words' times. For measurements outside the repository; prints no lyrics, only times.
//!
//! cargo run -p jk-guide --release --example view_dump -- [--old] [--lyrics DIR] <song.jksong>...
//!
//! `--lyrics DIR`: take the lyrics from `DIR/<file name>.lyrics.json` (a `resync` backup).
use jk_format::guide::GuideDoc;
use jk_format::{Lyrics, SongFile};
use serde_json::json;

fn notes(d: &GuideDoc) -> Vec<serde_json::Value> {
    d.notes
        .iter()
        .map(|n| {
            json!([n.start, n.end, n.midi, n.confidence, n.graded(d.low_confidence), n.is_pitched(), n.octave,
                n.word.as_ref().map(|w| (w.0, w.1)), n.glide_in])
        })
        .collect()
}

fn main() {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let old = args.first().is_some_and(|a| a == "--old");
    if old {
        args.remove(0);
    }
    let mut dir = None;
    if args.first().is_some_and(|a| a == "--lyrics") {
        dir = Some(std::path::PathBuf::from(args.remove(1)));
        args.remove(0);
    }
    for path in args {
        let path = std::path::PathBuf::from(path);
        let Ok(song) = SongFile::open(&path) else { continue };
        let name = path.file_name().unwrap_or_default().to_string_lossy().to_string();
        let mut lyrics = song.effective_lyrics().ok().flatten();
        if let Some(d) = &dir
            && let Ok(t) = std::fs::read_to_string(d.join(format!("{name}.lyrics.json")))
            && let Ok(v) = serde_json::from_str::<serde_json::Value>(&t)
            && let Ok(l) = serde_json::from_value::<Lyrics>(v["lyrics"].clone())
        {
            lyrics = Some(l);
        }
        let Ok(Some((mut d, curve))) = jk_format::guide::read_guide(&song) else { continue };
        let off = song.effective_settings().lyrics_offset_ms;
        let is_override = song.user_state().lyrics_override.is_some();
        jk_guide::set_word_refs(&mut d, lyrics.as_ref(), is_override, off);
        let raw = notes(&d);
        if old {
            jk_guide::singable::singable(&mut d);
            jk_guide::singable::fit_to_words(&mut d, lyrics.as_ref(), off);
        } else {
            jk_guide::melody::melody(&mut d, curve.as_ref(), lyrics.as_ref(), is_override, off);
        }
        let o = off as f64 / 1000.0;
        let words: Vec<serde_json::Value> = lyrics
            .as_ref()
            .map(|l| {
                l.lines
                    .iter()
                    .zip(l.backing_words())
                    .enumerate()
                    .flat_map(|(i, (ln, b))| {
                        ln.words.iter().zip(b).enumerate().map(move |(k, (w, bk))| json!([w.start + o, w.end + o, i, k, bk])).collect::<Vec<_>>()
                    })
                    .collect()
            })
            .unwrap_or_default();
        println!(
            "{}",
            json!({"song": name, "duration": song.manifest().duration(), "version": d.provenance.version,
                "tuning": [d.tuning.cents, d.tuning.strength, d.tuning.use_cents],
                "raw": raw, "view": notes(&d), "words": words,
                "spans": d.spans.iter().map(|s| json!([s.start, s.end, s.kind])).collect::<Vec<_>>()})
        );
    }
}
