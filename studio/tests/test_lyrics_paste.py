# SPDX-License-Identifier: GPL-3.0-or-later
"""Pasted lyrics (D-286, D-287): section labels and lyrics-page leftovers are ignored, and
labels that name two singers say who sings each line. Made-up words only."""

from jukeoke_studio.lyrics import parse_plain_text


def texts(lines):
    return [ln.text for ln in lines]


def test_section_labels_and_page_leftovers_are_ignored():
    pasted = "\n".join([
        "12 ContributorsTranslationsZip Zap Lyrics",
        "[Verse 1]",
        "Zip the zap today",
        "",
        "[Chorus]",
        "Zap the zip away",
        "You might also like",
        "(Bridge)",
        "Hum the vuz along34Embed",
    ])
    assert texts(parse_plain_text(pasted)) == ["Zip the zap today", "Zap the zip away", "Hum the vuz along"]
    assert all(ln.singer is None for ln in parse_plain_text(pasted))


def test_a_real_line_ending_in_lyrics_is_kept_unless_titled():
    assert texts(parse_plain_text("i wrote the lyrics\nzip zap")) == ["i wrote the lyrics", "zip zap"]


def test_labels_that_name_two_singers_set_each_line():
    pasted = "\n".join([
        "[Verse 1: Ann Example]",
        "first line",
        "[Verse 2: Bob Sample]",
        "second line",
        "[Chorus: Ann Example & Bob Sample]",
        "third line",
        "[Bridge: Both]",
        "fourth line",
        "[Outro]",
        "fifth line",
    ])
    assert [ln.singer for ln in parse_plain_text(pasted)] == [1, 2, 3, 3, None]


def test_one_named_singer_is_not_a_duet():
    pasted = "[Verse 1: Ann Example]\nfirst line\n[Chorus: Ann Example]\nsecond line"
    assert [ln.singer for ln in parse_plain_text(pasted)] == [None, None]
