// SPDX-License-Identifier: GPL-3.0-or-later
//! Duplicate songs in the library (owner, 2026-12-03; DECISIONS D-290).
//!
//! The owner's library had the same recording made twice ("Move Along" and
//! "Move Along (2)"), and asked for a way to delete the extra copies, remixes and covers
//! of songs that are already there. This finds them; the Library shows each group with
//! the copies to delete ticked, and deleting moves them to Deleted songs as usual.
//!
//! - Songs are compared by their base title: lower case, accents folded, everything in
//!   brackets and after " - " dropped ("Despacito - Remix", "Jump - 2015 Remaster" and
//!   "Snow (Hey Oh)" become "despacito", "jump" and "snow").
//! - Two songs with the same base title are the same song when the artist is the same
//!   (unless both have lyrics and the words do not match), or, for different artists,
//!   when the lyrics share most of their words or one of them is labelled a cover. A
//!   different song that happens to share a title ("Hello") stays apart.
//! - One song of each group is kept: the original (not a remix, cover, live or other
//!   version), then the one with practice history, checked lyrics, a melody guide, a name
//!   without a " (2)" copy number, made first. Every other copy is ticked for deletion
//!   with what it is (extra copy, remix, cover...); the owner can change the ticks.

use std::collections::{HashMap, HashSet};

use serde::Serialize;

use crate::library::SongSummary;

/// What one copy in a group is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Version {
    /// The song itself (kept).
    Original,
    /// The same song by the same artist again.
    Copy,
    Remix,
    Cover,
    Live,
    /// Acoustic, orchestral, instrumental, sped up, slowed...
    OtherVersion,
    /// The same song by another artist, not labelled a cover.
    OtherArtist,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct DuplicateCopy {
    pub song_id: String,
    pub version: Version,
    /// Ticked for deletion (every copy but the one kept).
    pub delete: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct DuplicateGroup {
    /// The kept song first.
    pub songs: Vec<DuplicateCopy>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Duplicates {
    pub groups: Vec<DuplicateGroup>,
}

/// Lower case, common accents folded, "&" as "and", anything else not a letter or
/// digit a space, spaces collapsed.
fn fold(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars().flat_map(char::to_lowercase) {
        let c = match c {
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' => 'a',
            'è' | 'é' | 'ê' | 'ë' => 'e',
            'ì' | 'í' | 'î' | 'ï' => 'i',
            'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' => 'o',
            'ù' | 'ú' | 'û' | 'ü' => 'u',
            'ñ' => 'n',
            'ç' => 'c',
            'ý' | 'ÿ' => 'y',
            '’' | '\'' => continue,
            c => c,
        };
        if c == '&' {
            out.push_str(" and ");
        } else if c.is_alphanumeric() {
            out.push(c);
        } else {
            out.push(' ');
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The title without what is in brackets or after " - ", folded; and those dropped
/// parts (where "Remix", "Live"... are written).
fn split_title(title: &str) -> (String, Vec<String>) {
    let (head, tail) = match title.split_once(" - ") {
        Some((h, t)) => (h, Some(t)),
        None => (title, None),
    };
    let mut base = String::new();
    let mut extras = Vec::new();
    let mut depth = 0usize;
    let mut cur = String::new();
    for c in head.chars() {
        match c {
            '(' | '[' | '{' => {
                if depth == 0 {
                    cur.clear();
                } else {
                    cur.push(c);
                }
                depth += 1;
            }
            ')' | ']' | '}' if depth > 0 => {
                depth -= 1;
                if depth == 0 {
                    extras.push(fold(&cur));
                } else {
                    cur.push(c);
                }
            }
            _ if depth > 0 => cur.push(c),
            _ => base.push(c),
        }
    }
    if depth > 0 {
        extras.push(fold(&cur));
    }
    if let Some(t) = tail {
        extras.push(fold(t));
    }
    (fold(&base), extras)
}

fn has_word(text: &str, words: &[&str]) -> bool {
    let padded = format!(" {text} ");
    words.iter().any(|w| padded.contains(&format!(" {w} ")))
}

/// What the title, album and artist say this recording is (None: the original).
fn version_of(extras: &[String], album: &str, artist: &str) -> Option<Version> {
    let extra = extras.join(" ");
    let cover_words = ["cover", "covers", "covered", "tribute", "karaoke", "made famous", "in the style of", "originally performed"];
    if has_word(&extra, &cover_words) || has_word(artist, &cover_words) || has_word(album, &["cover", "covers", "tribute", "karaoke"]) {
        return Some(Version::Cover);
    }
    if has_word(&extra, &["remix", "rmx", "bootleg", "rework", "mashup", "flip", "club mix", "extended mix", "dub mix", "vip mix", "vip"]) {
        return Some(Version::Remix);
    }
    if has_word(&extra, &["live"]) || has_word(album, &["live", "unplugged"]) {
        return Some(Version::Live);
    }
    if has_word(
        &extra,
        &["acoustic", "unplugged", "stripped", "piano version", "orchestral", "orchestra", "symphonic", "instrumental", "sped up", "slowed", "nightcore", "reverb", "8d", "a cappella", "acapella", "demo"],
    ) {
        return Some(Version::OtherVersion);
    }
    None
}

/// The words of a song's lyrics (three letters or more, folded), for comparing songs.
pub fn lyric_words(lyrics: &jk_format::Lyrics) -> HashSet<String> {
    lyrics
        .lines
        .iter()
        .flat_map(|l| fold(&l.text()).split(' ').map(str::to_string).collect::<Vec<_>>())
        .filter(|w| w.chars().count() >= 3)
        .collect()
}

/// Shared words over the smaller set (1 = one song's words are all in the other's).
fn overlap(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    let small = a.len().min(b.len());
    if small == 0 {
        return 0.0;
    }
    a.intersection(b).count() as f64 / small as f64
}

/// Lyrics sharing this much are the same song (covers and remixes keep the words).
const SAME_WORDS: f64 = 0.6;
/// Below this, the same artist and title are two different songs.
const DIFFERENT_WORDS: f64 = 0.3;

/// " (2)", " (3)"... at the end of the file name: a second copy the Studio numbered.
fn numbered_copy(song_id: &str) -> bool {
    let stem = song_id.rsplit('/').next().unwrap_or(song_id);
    let stem = stem.rsplit_once('.').map_or(stem, |(s, _)| s);
    stem.strip_suffix(')')
        .and_then(|s| s.rsplit_once(" ("))
        .is_some_and(|(_, n)| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
}

struct Item<'a> {
    song: &'a SongSummary,
    base: String,
    artist: String,
    version: Option<Version>,
}

/// Finds the groups. `words(song_id)` gives a song's lyric words (None: no lyrics); it
/// is asked only for songs that share a title with another.
pub fn find(songs: &[SongSummary], mut words: impl FnMut(&str) -> Option<HashSet<String>>) -> Duplicates {
    let items: Vec<Item> = songs
        .iter()
        .filter(|s| s.error.is_none())
        .filter_map(|s| {
            let (base, extras) = split_title(&s.title);
            let artist = fold(&s.artist);
            let version = version_of(&extras, &fold(s.album.as_deref().unwrap_or("")), &artist);
            (!base.is_empty()).then_some(Item { song: s, base, artist, version })
        })
        .collect();
    let mut by_title: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, it) in items.iter().enumerate() {
        by_title.entry(it.base.as_str()).or_default().push(i);
    }
    let mut buckets: Vec<Vec<usize>> = by_title.into_values().filter(|v| v.len() > 1).collect();
    buckets.sort_by(|a, b| items[a[0]].base.cmp(&items[b[0]].base));

    let mut cache: HashMap<usize, Option<HashSet<String>>> = HashMap::new();
    let mut groups = Vec::new();
    for bucket in buckets {
        for &i in &bucket {
            cache.entry(i).or_insert_with(|| words(&items[i].song.song_id));
        }
        // Union-find over "same song" pairs.
        let mut parent: Vec<usize> = (0..bucket.len()).collect();
        fn root(p: &mut [usize], mut x: usize) -> usize {
            while p[x] != x {
                p[x] = p[p[x]];
                x = p[x];
            }
            x
        }
        for a in 0..bucket.len() {
            for b in a + 1..bucket.len() {
                let (x, y) = (&items[bucket[a]], &items[bucket[b]]);
                let shared = match (&cache[&bucket[a]], &cache[&bucket[b]]) {
                    (Some(wa), Some(wb)) => Some(overlap(wa, wb)),
                    _ => None,
                };
                let same_artist = x.artist == y.artist || (!x.artist.is_empty() && !y.artist.is_empty() && (x.artist.contains(&y.artist) || y.artist.contains(&x.artist)));
                let same = if same_artist {
                    shared.is_none_or(|o| o >= DIFFERENT_WORDS)
                } else {
                    match shared {
                        Some(o) => o >= SAME_WORDS,
                        None => x.version == Some(Version::Cover) || y.version == Some(Version::Cover),
                    }
                };
                if same {
                    let (ra, rb) = (root(&mut parent, a), root(&mut parent, b));
                    parent[ra] = rb;
                }
            }
        }
        let mut clusters: HashMap<usize, Vec<usize>> = HashMap::new();
        for k in 0..bucket.len() {
            let r = root(&mut parent, k);
            clusters.entry(r).or_default().push(bucket[k]);
        }
        let mut clusters: Vec<Vec<usize>> = clusters.into_values().filter(|c| c.len() > 1).collect();
        clusters.sort_by(|a, b| items[a[0]].song.song_id.cmp(&items[b[0]].song.song_id));
        for mut c in clusters {
            // The kept song first.
            c.sort_by(|&a, &b| {
                let rank = |i: usize| {
                    let it = &items[i];
                    let s = it.song;
                    (
                        it.version.is_some(),
                        it.version.map_or(0, |v| match v {
                            Version::Live | Version::OtherVersion => 1,
                            Version::Remix => 2,
                            _ => 3,
                        }),
                        s.practice_best.is_none(),
                        !s.lyrics_checked,
                        s.guide.state != "ready",
                        !s.has_lyrics,
                        numbered_copy(&s.song_id),
                        s.modified_ms,
                    )
                };
                rank(a).cmp(&rank(b)).then_with(|| items[a].song.song_id.cmp(&items[b].song.song_id))
            });
            let keep = &items[c[0]];
            let songs = c
                .iter()
                .enumerate()
                .map(|(k, &i)| {
                    let it = &items[i];
                    let version = if k == 0 {
                        Version::Original
                    } else {
                        it.version.unwrap_or(if it.artist == keep.artist || keep.artist.contains(&it.artist) || it.artist.contains(&keep.artist) {
                            Version::Copy
                        } else {
                            Version::OtherArtist
                        })
                    };
                    DuplicateCopy { song_id: it.song.song_id.clone(), version, delete: k > 0 }
                })
                .collect();
            groups.push(DuplicateGroup { songs });
        }
    }
    Duplicates { groups }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn song(id: &str, artist: &str, title: &str, album: &str) -> SongSummary {
        SongSummary {
            song_id: id.into(),
            title: title.into(),
            artist: artist.into(),
            album: (!album.is_empty()).then(|| album.to_string()),
            duration_s: 200.0,
            key: None,
            tempo_bpm: None,
            has_lyrics: false,
            lyrics_checked: false,
            semitones: 0,
            file_bytes: 1,
            modified_ms: 1,
            preset: "full".into(),
            error: None,
            guide: crate::guide::GuideStatus::none(),
            practice_best: None,
            source: None,
        }
    }

    fn words(text: &str) -> HashSet<String> {
        fold(text).split(' ').filter(|w| w.len() >= 3).map(str::to_string).collect()
    }

    #[test]
    fn titles_lose_versions_and_brackets() {
        assert_eq!(split_title("Despacito - Remix").0, "despacito");
        assert_eq!(split_title("Jump - 2015 Remaster").0, "jump");
        assert_eq!(split_title("Snow (Hey Oh)").0, "snow");
        assert_eq!(split_title("Céline’s Song (feat. X) [Live]"), ("celines song".to_string(), vec!["feat x".to_string(), "live".to_string()]));
        assert_eq!(version_of(&split_title("More - RedOne Jimmy Joker Remix").1, "", "usher"), Some(Version::Remix));
        assert_eq!(version_of(&split_title("Seasons - Acoustic Version").1, "", "dragonforce"), Some(Version::OtherVersion));
        assert_eq!(version_of(&split_title("Go Your Own Way - 2004 Remaster").1, "", "fleetwood mac"), None);
        assert_eq!(version_of(&split_title("Mr. Brightside").1, "", &fold("Pop Punk Covers")), Some(Version::Cover));
        assert_eq!(version_of(&[], &fold("Alive"), "p o d"), None, "\"Alive\" is not a live album");
        assert!(numbered_copy("Tom Petty - I Won't Back Down (2).jksong"));
        assert!(!numbered_copy("A Flock Of Seagulls - I Ran (So Far Away).jksong"));
    }

    #[test]
    fn copies_remixes_and_covers_are_grouped_with_the_original_kept() {
        let mut copy = song("The All-American Rejects - Move Along (2).jksong", "The All-American Rejects", "Move Along", "Move Along");
        copy.lyrics_checked = true;
        let mut orig = song("The All-American Rejects - Move Along.jksong", "The All-American Rejects", "Move Along", "Move Along");
        orig.lyrics_checked = true;
        let songs = vec![
            copy,
            song("Pop Punk Covers - Move Along.jksong", "Pop Punk Covers", "Move Along", "Punk Goes Covers"),
            song("The All-American Rejects - Move Along - Club Remix.jksong", "The All-American Rejects", "Move Along - Club Remix", ""),
            orig,
            song("Singer A - Hello.jksong", "Singer A", "Hello", ""),
            song("Singer B - Hello.jksong", "Singer B", "Hello", ""),
            song("Bon Jovi - Livin' On A Prayer.jksong", "Bon Jovi", "Livin' On A Prayer", ""),
        ];
        let lyr: HashMap<&str, HashSet<String>> = HashMap::from([
            ("Singer A - Hello.jksong", words("morning trains carry quiet letters across frozen rivers")),
            ("Singer B - Hello.jksong", words("garden lanterns flicker while paper boats drift downstream")),
        ]);
        let mut asked = Vec::new();
        let d = find(&songs, |id| {
            asked.push(id.to_string());
            lyr.get(id).cloned()
        });
        assert_eq!(d.groups.len(), 1, "{d:?}");
        let g = &d.groups[0].songs;
        assert_eq!(g[0], DuplicateCopy { song_id: "The All-American Rejects - Move Along.jksong".into(), version: Version::Original, delete: false });
        let rest: Vec<(&str, Version, bool)> = g[1..].iter().map(|c| (c.song_id.as_str(), c.version, c.delete)).collect();
        assert_eq!(
            rest,
            vec![
                ("The All-American Rejects - Move Along (2).jksong", Version::Copy, true),
                ("The All-American Rejects - Move Along - Club Remix.jksong", Version::Remix, true),
                ("Pop Punk Covers - Move Along.jksong", Version::Cover, true),
            ]
        );
        assert!(!asked.iter().any(|a| a.contains("Bon Jovi")), "songs with a title of their own are not opened");
    }

    #[test]
    fn another_artist_counts_when_the_words_match() {
        let songs = vec![
            song("Band One - Same Song.jksong", "Band One", "Same Song", ""),
            song("Band Two - Same Song.jksong", "Band Two", "Same Song", ""),
        ];
        let text = words("silver kites dance above harbour lights every evening");
        let d = find(&songs, |_| Some(text.clone()));
        assert_eq!(d.groups.len(), 1);
        assert_eq!(d.groups[0].songs[1].version, Version::OtherArtist);
        // Without lyrics, two artists are not taken for the same song.
        assert!(find(&songs, |_| None).groups.is_empty());
    }

    /// A real library, read only: `JK_LIBRARY=<Library folder> cargo test --lib
    /// duplicates::tests::real_library -- --ignored --nocapture` prints the groups.
    #[test]
    #[ignore]
    fn real_library() {
        let lib = crate::library::Library::new(std::env::var("JK_LIBRARY").expect("JK_LIBRARY").into());
        let list = lib.list().unwrap();
        let d = find(&list.songs, |id| {
            let lyrics = jk_format::SongFile::open(&lib.resolve(id).ok()?).ok()?.effective_lyrics().ok().flatten()?;
            Some(lyric_words(&lyrics)).filter(|w| !w.is_empty())
        });
        println!("{} songs, {} groups", list.songs.len(), d.groups.len());
        for g in &d.groups {
            for c in &g.songs {
                println!("  {:<13} {} {}", format!("{:?}", c.version), if c.delete { "delete" } else { "keep  " }, c.song_id);
            }
            println!();
        }
    }

    #[test]
    fn practice_history_decides_which_copy_stays() {
        let mut second = song("Tom Petty - I Won't Back Down (2).jksong", "Tom Petty", "I Won't Back Down", "");
        second.practice_best = Some(crate::library::PracticeBest { overall: Some(80.0), grade: Some("B".into()), date: "2026-12-01".into() });
        let songs = vec![song("Tom Petty - I Won't Back Down.jksong", "Tom Petty", "I Won't Back Down", ""), second];
        let d = find(&songs, |_| None);
        assert_eq!(d.groups[0].songs[0].song_id, "Tom Petty - I Won't Back Down (2).jksong");
        assert_eq!(d.groups[0].songs[1].version, Version::Copy);
    }
}
