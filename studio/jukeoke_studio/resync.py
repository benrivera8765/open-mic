# SPDX-License-Identifier: GPL-3.0-or-later
"""Time the lyrics of songs that are already made again, with the current aligner (D-296).

    python -I -m jukeoke_studio resync LIBRARY [--online] [--line-times DIR] [--backup DIR]
                                       [--dry-run] [--force] [--include-edited] [--shard K/N]

No separation is run: the vocals are in the song file. Only the times change; the words,
the line breaks, the singers, every stem, the cover, the saved settings and the practice
results stay (``jksong.replace_lyrics``). The old lyrics go to ``--backup`` first and
``resync --restore`` puts them back.

* ``--online`` looks each song up on LRCLIB (title, artist and length are sent) for the
  times of its lines, which guide the aligner; the answers are kept in ``--line-times``.
* Songs timed by this aligner version already, and songs whose lyrics were corrected by
  hand in the app, are left alone (``--force``, ``--include-edited``).
"""

from __future__ import annotations

import json
import logging
import os
import re
import statistics
import time
from pathlib import Path

import numpy as np

from . import jksong, linetimes
from .align import ALIGNER_VERSION
from .lyrics import Line, Lyrics, LyricsLookupError, Word, lookup_lrclib

log = logging.getLogger(__name__)

#: What Spotify and record labels add to a title and the lyrics service does not have.
_TITLE_TAIL_RE = re.compile(
    r"\s+-\s+(?:(?:\d{4}|digital|mono|stereo)\s+)?(?:\d{4}|re-?master(?:ed)?|remix|mix|single|radio|edit|version|"
    r"from|featured|original|mono|stereo|acoustic|live|video|u\.?k\.?|tv|english|love theme)\b.*$", re.I)
_TITLE_PAREN_RE = re.compile(
    r"\s*[(\[](?:feat\.?|ft\.?|with|featuring|\d{4}|re-?master(?:ed)?|deluxe|single|radio)\b[^)\]]*[)\]]", re.I)
_ARTIST_RE = re.compile(r"\s*(?:,|&|;|\bfeat\.?|\bft\.?|\bx\b)\s*", re.I)


def lyrics_of(doc: dict) -> Lyrics:
    """The words of a song file's lyrics as :class:`Lyrics`, without their times."""
    lines = []
    for ln in doc["lines"]:
        ws = [[c[0] for c in w["chars"]] for w in ln["words"]]
        lines.append(Line([Word("".join(g), g) for g in ws],
                          singer=ln.get("singer") if ln.get("singer") in (1, 2, 3) else None))
    return Lyrics(lines, source=doc.get("source") or "user_text", checked=bool(doc.get("checked")),
                  language=doc.get("language") or "en")


def with_new_times(old: dict, new: dict) -> dict:
    """``old`` with the times and confidences of ``new``. Every other key of the document,
    its lines and its words stays. Raises ValueError when the words differ."""
    def text(d):
        return [[[c[0] for c in w["chars"]] for w in ln["words"]] for ln in d["lines"]]

    if text(old) != text(new):
        raise ValueError("the new lyrics do not have the same words")
    lines = []
    for a, b in zip(old["lines"], new["lines"]):
        words = [{**wa, **{k: wb[k] for k in ("start", "end", "confidence", "chars") if k in wb}}
                 for wa, wb in zip(a["words"], b["words"])]
        lines.append({**a, "start": b["start"], "end": b["end"], "words": words})
    return {**old, "alignment": new["alignment"], "lines": lines}


def find_line_times(artist: str | None, title: str, duration: float, *, opener=None) -> list[dict]:
    """LRCLIB records with line times for a song: as titled, then without the additions of
    a streaming service ("- 2024 Remaster", "(feat. ...)"), then the first artist only."""
    plain = _TITLE_PAREN_RE.sub("", _TITLE_TAIL_RE.sub("", title)).strip() or title
    first = _ARTIST_RE.split(artist)[0].strip() if artist else artist
    tries: list[tuple[str | None, str]] = []
    for q in ((artist, title), (artist, plain), (first or artist, plain)):
        if q not in tries:
            tries.append(q)
    out: list[dict] = []
    for a, t in tries:
        have = {r["id"] for r in out}
        out += [r for r in lookup_lrclib(a, t, None, duration, max_results=12, opener=opener)
                if r["id"] not in have]
        if any(r["synced_lrc"] and abs((r["duration_seconds"] or 0) - duration) <= 4.0 for r in out):
            break
    return [r for r in out if r["synced_lrc"]]


def changes(old: dict, new: dict) -> dict:
    """How far the line starts moved."""
    d = [abs(a["start"] - b["start"]) for a, b in zip(old["lines"], new["lines"])]
    return {"lines": len(d), "moved_over_0_3_s": sum(x > 0.3 for x in d), "moved_over_1_5_s": sum(x > 1.5 for x in d),
            "largest_s": round(max(d, default=0.0), 2)}


def _mean_confidence(doc: dict) -> float:
    c = [w.get("confidence") or 0.0 for ln in doc["lines"] for w in ln["words"]]
    return round(statistics.fmean(c), 3) if c else 0.0


def resync_song(path: Path, aligner, *, records: list[dict] | None = None, backup: Path | None = None,
                dry_run: bool = False, force: bool = False, include_edited: bool = False) -> dict:
    """One song. Returns a report: ``status`` is ``done``, ``skipped`` (with ``why``)."""
    song = jksong.open_song(path)
    old = song.effective_lyrics()
    if not old or not old.get("lines"):
        return {"status": "skipped", "why": "no lyrics"}
    edited = isinstance(song.user_state.get("lyrics_override"), dict)
    if edited and not include_edited:
        return {"status": "skipped", "why": "corrected by hand"}
    if not force and ((old.get("alignment") or {}).get("version") or 1) >= ALIGNER_VERSION:
        return {"status": "skipped", "why": "already timed by this version"}
    sr = int(song.manifest["sample_rate"])
    duration = float(song.manifest["duration_seconds"])
    lead = song.read_stem("lead_vocal")
    try:
        backing = song.read_stem("backing_vocals")
    except jksong.MissingChunk:
        backing = None
    lyr = lyrics_of(old)
    guides = linetimes.guides_from_records(lyr, records or [], duration)
    r = aligner.align(lead, sr, lyr, backing=backing, guides=guides, use_line_times=False)
    new = with_new_times(old, r.lyrics)
    problems = jksong.validate_lyrics(new, duration)
    if problems:
        return {"status": "skipped", "why": "not valid: " + "; ".join(problems[:2])}
    rep = {"status": "done", "guide": r.guide and {k: v for k, v in r.guide.items() if k != "index"},
           "guides": len(guides), **changes(old, new),
           "confidence": [_mean_confidence(old), _mean_confidence(new)]}
    if dry_run:
        return {**rep, "status": "dry run"}
    if backup is not None:
        backup.mkdir(parents=True, exist_ok=True)
        keep = backup / (path.name + ".lyrics.json")
        if not keep.exists():       # the first backup is the original; never replaced
            tmp = keep.with_name(keep.name + ".tmp")
            tmp.write_text(json.dumps({"song": path.name, "override": edited, "lyrics": old}, ensure_ascii=False),
                           encoding="utf-8")
            os.replace(tmp, keep)
    write_lyrics(path, new, edited)
    return rep


def write_lyrics(path: Path, doc: dict, override: bool) -> None:
    """Writes the lyrics and keeps the file's date, which the Library sorts by, two seconds
    later: enough for a copy tool to see that the file changed (exFAT counts in 2 s)."""
    st = path.stat()
    if override:
        jksong.update_user_state(path, lambda state: state.__setitem__("lyrics_override", doc))
    else:
        jksong.replace_lyrics(path, doc)
    try:
        os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 2_000_000_000))
    except OSError as e:
        log.warning("%s: the file's date could not be kept: %s", path.name, e)


def restore(library: Path, backup: Path) -> list[dict]:
    """Puts every backed-up lyrics document back into its song."""
    out = []
    for f in sorted(backup.glob("*.lyrics.json")):
        b = json.loads(f.read_text(encoding="utf-8"))
        p = library / b["song"]
        try:
            write_lyrics(p, b["lyrics"], bool(b.get("override")))
            out.append({"song": b["song"], "status": "restored"})
        except (OSError, ValueError, jksong.JkSongError) as e:
            out.append({"song": b["song"], "status": "failed", "why": f"{type(e).__name__}: {e}"})
    return out


def _records(path: Path, folder: Path | None, online: bool) -> list[dict]:
    f = folder / (path.stem + ".json") if folder else None
    if f is not None and f.is_file():
        return json.loads(f.read_text(encoding="utf-8")).get("results") or []
    if not online:
        return []
    song = jksong.open_song(path)
    m = song.effective_metadata()
    dur = float(song.manifest["duration_seconds"])
    found = find_line_times(m.get("artist"), m.get("title") or path.stem, dur)
    if f is not None:
        folder.mkdir(parents=True, exist_ok=True)
        f.write_text(json.dumps({"results": found}, ensure_ascii=False), encoding="utf-8")
    time.sleep(0.3)     # a volunteer service
    return found


def run(library: Path, aligner_factory, *, online: bool = False, line_times: Path | None = None,
        backup: Path | None = None, dry_run: bool = False, force: bool = False, include_edited: bool = False,
        shard: tuple[int, int] = (0, 1), only: str | None = None, report=print) -> dict:
    files = [p for p in jksong.list_song_files(library) if not only or only.lower() in p.name.lower()]
    files = [p for i, p in enumerate(files) if i % shard[1] == shard[0]]
    aligner = None
    totals: dict[str, int] = {}
    for p in files:
        t0 = time.perf_counter()
        try:
            try:
                recs = _records(p, line_times, online)
            except LyricsLookupError as e:
                log.warning("%s: %s", p.name, e)
                recs = []
            if aligner is None:
                aligner = aligner_factory()
            r = resync_song(p, aligner, records=recs, backup=backup, dry_run=dry_run, force=force,
                            include_edited=include_edited)
        except (OSError, ValueError, RuntimeError, jksong.JkSongError) as e:
            # An open song cannot be replaced on Windows; the original is untouched.
            r = {"status": "failed", "why": f"{type(e).__name__}: {e}"}
        totals[r["status"]] = totals.get(r["status"], 0) + 1
        report(json.dumps({"song": p.name, **r, "seconds": round(time.perf_counter() - t0, 1)}, ensure_ascii=False))
    return totals


__all__ = ["resync_song", "restore", "run", "find_line_times", "with_new_times", "lyrics_of", "changes"]
