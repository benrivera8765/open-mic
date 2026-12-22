# SPDX-License-Identifier: GPL-3.0-or-later
"""Line times as guidance and re-timing finished songs (D-296). All words are made up."""

from __future__ import annotations

import copy
import json
import os
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from jukeoke_studio import align as A  # noqa: E402
from jukeoke_studio import jksong, resync  # noqa: E402
from jukeoke_studio import linetimes as LT  # noqa: E402
from jukeoke_studio.lyrics import from_text  # noqa: E402
from test_align_ctc import FPS, check_schema, levels, make_lp, run, sing  # noqa: E402
from test_jksong_guide import fingerprints, make_guide, song  # noqa: E402,F401

WORDS = ["amber boats drift", "copper kites sway", "velvet stones hum", "silver moths wait", "paper crows nod"]


def lrc(times, words=WORDS):
    return "\n".join(f"[{int(t) // 60:02d}:{t % 60:05.2f}]{w}" for t, w in zip(times, words))


# ------------------------------------------------------------------------- matching

def test_times_are_matched_by_words_not_by_line_number():
    # Our copy lacks the first line, spells a word differently and splits another line.
    lyr = from_text("copper kites sway\nvelvet stoness hum\nsilver moths\nwait\npaper crows nod\namber boats drift")
    g = LT.guide_from_lrc(lyr, lrc([1, 5, 9, 13, 17, 21], WORDS + ["amber boats drift"]))
    assert g.times == {0: 5.0, 1: 9.0, 2: 13.0, 4: 17.0, 5: 21.0}   # "wait" starts no line there
    assert g.ends[0] == 9.0 and 5 not in g.ends


def test_other_lyrics_give_no_guide():
    assert LT.guide_from_lrc(from_text("\n".join(WORDS)), lrc([1, 5, 9, 13], ["other text here"] * 4)) is None


def test_records_are_ranked_by_words_and_length():
    lyr = from_text("\n".join(WORDS))
    recs = [{"synced_lrc": None}, {"synced_lrc": lrc([1, 5, 9, 13, 17]), "duration_seconds": 300, "id": 1, "service": "s"},
            {"synced_lrc": lrc([2, 6, 10, 14, 18]), "duration_seconds": 200, "id": 2, "service": "s"}]
    assert [g.label for g in LT.guides_from_records(lyr, recs, 200.0)] == ["s:2", "s:1"]


def test_offset_may_change_along_the_song():
    d = {i: (0.4 if i < 12 else 5.0) + (0.1 if i % 2 else -0.1) for i in range(24)}
    d[5] = 9.0          # one line aligned to a wrong place
    off, agree = LT.line_offsets(d, LT.GuideConfig())
    assert off[5] == pytest.approx(0.4, abs=0.12) and off[20] == pytest.approx(5.0, abs=0.12)
    assert agree == pytest.approx(23 / 24)


def test_a_songs_own_lyrics_can_guide_a_corrected_text():
    lp, lv = _repeats()
    doc = run(lp, lv, from_text("\n".join(["glow on"] * 4)), guides=[LT.LineGuide(dict(enumerate([2.0, 12.0, 42.0, 52.0])))]).lyrics
    g = LT.guide_from_doc(from_text("glow on\nglow on\nglow on\nglow on"), doc)
    assert [g.times[i] for i in range(4)] == pytest.approx([2.0, 12.0, 42.0, 52.0], abs=0.03)


# ------------------------------------------------------------------------- aligning

def _repeats():
    """The same four words sung at 2, 12, 22 ... 52 s; the lyrics list four of the six."""
    at = [2, 12, 22, 32, 42, 52]
    ev = []
    for t in at:
        ev += sing([(t * FPS, "GLOW", 4), (t * FPS + 30, "ON", 4)])
    T = 60 * FPS
    return make_lp(T, ev), levels(T, [(t * FPS - 5, t * FPS + 45) for t in at])


def test_guide_picks_the_right_repeats_even_with_an_offset():
    lp, lv = _repeats()
    lyr = from_text("\n".join(["glow on"] * 4))
    want = [2.0, 12.0, 42.0, 52.0]
    for shift in (0.0, 0.3):
        g = LT.LineGuide({i: t + shift for i, t in enumerate(want)})
        r = run(lp, lv, lyr, guides=[g])
        check_schema(r.lyrics, lyr)
        assert [ln["start"] for ln in r.lyrics["lines"]] == pytest.approx(want, abs=0.03)
        assert r.guide and r.lyrics["alignment"]["line_times"]["lines"] == 4


def test_contradicted_guide_is_not_followed():
    T = 60 * FPS
    ev, at = [], [3, 11, 24, 37, 51]
    for t, w in zip(at, WORDS):
        f = t * FPS
        for x in w.upper().split():
            ev += sing([(f, x, 3)])
            f += 3 * len(x) + 6
    lp, lv = make_lp(T, ev), levels(T, [(t * FPS - 5, t * FPS + 60) for t in at])
    lyr = from_text("\n".join(WORDS))
    plain = run(lp, lv, lyr)
    r = run(lp, lv, lyr, guides=[LT.LineGuide({0: 40.0, 1: 42.0, 2: 5.0, 3: 55.0, 4: 1.0})])
    assert r.guide is None and r.lyrics["lines"] == plain.lyrics["lines"]
    assert [ln["start"] for ln in r.lyrics["lines"]] == pytest.approx(at, abs=0.03)


def test_which_guides_are_trusted():
    c = LT.GuideConfig()
    assert c.accepts(0.9, 13.8) and c.accepts(0.6, 5.0) and c.accepts(0.41, 2.9)
    assert not c.accepts(0.34, 0.1) and not c.accepts(0.45, 5.0) and not c.accepts(0.9, 40.0)


def test_filler_passes_singing_the_lyrics_do_not_list():
    # "zu zu zu" between two listed lines must not drag the second line's words to it.
    T = 20 * FPS
    lp = make_lp(T, sing([(100, "MILD", 4), (300, "QUXQUX", 4), (600, "RAIN", 4)]))
    r = run(lp, levels(T, [(95, 130), (295, 330), (595, 630)]), from_text("mild\nrain"))
    assert [ln["start"] for ln in r.lyrics["lines"]] == pytest.approx([2.0, 12.0], abs=0.03)


def test_mixed_listening_stays_a_distribution():
    rng = np.random.default_rng(1)
    a, b = (np.log(rng.dirichlet(np.ones(6), 9)).astype(np.float32) for _ in range(2))
    assert np.allclose(np.exp(A.mix_log_probs(a, b)).sum(1), 1.0, atol=1e-5)


# ------------------------------------------------------------------------- song files

def _shifted(doc, by=0.01):
    d = copy.deepcopy(doc)
    for ln in d["lines"]:
        ln["start"], ln["end"] = round(ln["start"] + by, 3), round(ln["end"] + by, 3)
        for w in ln["words"]:
            w["start"], w["end"] = round(w["start"] + by, 3), round(w["end"] + by, 3)
            w["chars"] = [[c[0], round(c[1] + by, 3), round(c[2] + by, 3)] for c in w["chars"]]
    return d


def test_replace_lyrics_changes_nothing_else(song: Path):  # noqa: F811
    jksong.add_guide(song, *make_guide(song))
    before, a0, b0 = fingerprints(song)
    notes0 = [{k: v for k, v in n.items() if k != "word"} for n in jksong.open_song(song).guide()["notes"]]
    new = _shifted(jksong.open_song(song).effective_lyrics())
    jksong.replace_lyrics(song, new)
    after, a1, b1 = fingerprints(song)
    s = jksong.open_song(song)
    assert (a0, b0) == (a1, b1)
    lid = s.manifest["lyrics"]
    keep = lambda c: [(i, h) for i, _, h in c if i not in (lid, "guide")]  # noqa: E731
    assert keep(before) == keep(after) and [c[0] for c in before] == [c[0] for c in after]
    assert s.effective_lyrics() == new
    g = s.guide()
    assert [{k: v for k, v in n.items() if k != "word"} for n in g["notes"]] == notes0
    assert jksong.word_refs_valid(g, new, 0)
    assert not list(song.parent.glob("*.tmp-*"))


@pytest.mark.parametrize("point", ["mid_chunks", "before_header", "truncated_temp", "before_rename"])
def test_interrupted_replace_leaves_the_song(song: Path, point):  # noqa: F811
    raw = song.read_bytes()
    with pytest.raises(jksong.GuideInterrupted):
        jksong.replace_lyrics(song, _shifted(jksong.open_song(song).effective_lyrics()), _interrupt=point)
    assert song.read_bytes() == raw


class _Fake:
    def __init__(self):
        self.calls = []

    def align(self, lead, sr, lyr, **kw):
        self.calls.append(kw)
        doc = _shifted(self.old)
        doc["alignment"] = {"version": A.ALIGNER_VERSION}
        return A.AlignResult(lyrics=doc)


def test_resync_backs_up_keeps_words_and_restores(song: Path, tmp_path):  # noqa: F811
    al = _Fake()
    al.old = jksong.open_song(song).effective_lyrics()
    bak = tmp_path / "bak"
    assert resync.resync_song(song, al, backup=bak, dry_run=True)["status"] == "dry run"
    assert jksong.open_song(song).effective_lyrics() == al.old and not bak.exists()
    os.utime(song, (1_700_000_000, 1_700_000_000))
    r = resync.resync_song(song, al, backup=bak)
    assert song.stat().st_mtime == 1_700_000_002      # the Library's order stays
    assert r["status"] == "done" and al.calls[-1]["backing"] is not None and al.calls[-1]["use_line_times"] is False
    now = jksong.open_song(song).effective_lyrics()
    assert now["lines"] != al.old["lines"] and now["source"] == al.old["source"]
    letters = lambda d: [[c[0] for c in w["chars"]] for ln in d["lines"] for w in ln["words"]]  # noqa: E731
    assert letters(now) == letters(al.old)
    assert resync.resync_song(song, al, backup=bak)["why"] == "already timed by this version"
    resync.resync_song(song, al, backup=bak, force=True)        # the first backup is kept
    assert json.loads(next(bak.glob("*.json")).read_text(encoding="utf-8"))["lyrics"] == al.old
    assert [x["status"] for x in resync.restore(song.parent, bak)] == ["restored"]
    assert jksong.open_song(song).effective_lyrics() == al.old


def test_resync_leaves_hand_corrected_lyrics(song: Path):  # noqa: F811
    old = jksong.open_song(song).effective_lyrics()
    jksong.update_user_state(song, lambda s: s.update(lyrics_override=old))
    raw = song.read_bytes()
    assert resync.resync_song(song, _Fake())["why"] == "corrected by hand"
    assert song.read_bytes() == raw


def test_other_words_are_refused():
    old = {"lines": [{"start": 0, "end": 1, "words": [{"chars": [["a", 0, 1]]}]}]}
    new = {"alignment": {}, "lines": [{"start": 0, "end": 1, "words": [{"chars": [["b", 0, 1]]}]}]}
    with pytest.raises(ValueError):
        resync.with_new_times(old, new)


def test_streaming_titles_are_tried_plain(monkeypatch):
    asked = []

    def fake(artist, title, album, duration, **kw):
        asked.append((artist, title))
        return [{"id": 7, "synced_lrc": "[00:01.00]x", "duration_seconds": duration}] if title == "Paper Moon" else []

    monkeypatch.setattr(resync, "lookup_lrclib", fake)
    assert [r["id"] for r in resync.find_line_times("Ann, Bo", "Paper Moon - 2011 Remaster", 200.0)] == [7]
    assert asked == [("Ann, Bo", "Paper Moon - 2011 Remaster"), ("Ann, Bo", "Paper Moon")]
