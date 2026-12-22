# SPDX-License-Identifier: GPL-3.0-or-later
"""Line times as guidance for the aligner (D-296).

Synced lyrics (an LRC the user gave, or a record of the online lyrics service) say when
each line starts. They are written by people, for one release of a song: a line can be
half a second off, a whole record can be for an edit with a longer intro, or one bridge
can be longer. So they never become the result. They are *guidance*:

1. :func:`guide_from_lrc` finds the LRC time of every line of **our** lyrics by matching
   the words (the texts may differ in line breaks, spelling, repeats).
2. :func:`line_offsets` compares them with a first alignment made without them and finds
   the offset of the record against this recording, which may change along the song.
3. :func:`guide_bias` turns the corrected times into a cost for the aligner: a line's
   first letter is free near its time and costs more the further away it goes, up to a
   limit, so clear singing somewhere else still wins over a wrong time.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from difflib import SequenceMatcher

import numpy as np

from .lrc import format_timestamp, parse_lrc
from .lyrics import Lyrics

_SPLIT_RE = re.compile(r"[-–—/]")


@dataclass
class LineGuide:
    """Line starts from somewhere else, for the lines of one :class:`Lyrics`."""

    times: dict[int, float]                                 # line -> start (seconds)
    ends: dict[int, float] = field(default_factory=dict)    # line -> next timed entry
    matched: float = 1.0                                    # share of our words found there
    label: str | None = None                                # e.g. "lrclib:12345"


@dataclass
class GuideConfig:
    slack_s: float = 0.5          # a line may start this far from its time for free
    rate: float = 3.0             # cost per further second and frame of the first letter
    cap: float = 30.0             # the most a line's time can cost (nats)
    slot_margin_s: float = 1.0    # the line's other letters: slack around [start, next line]
    slot_cost: float = 1.5        # cost per letter frame outside that slot
    offset_width_s: float = 0.35  # lines agree on an offset within this
    offset_switch: float = 4.0    # cost (in lines) of the offset changing along the song
    #: Is a guide right for this recording? After following it, the lines still say: with
    #: a right one at least 65 % of them start at their time (the rest are held off by
    #: clear singing elsewhere), with random or evenly spread times at most 34 %
    #: (JamendoLyrics, docs/benchmarks/alignment.md). ``loss`` is what following it costs
    #: the singing, in nats per line; hard songs reach 14 with a right guide.
    min_agree: float = 0.55
    max_loss: float = 15.0
    #: Between the two, a guide is followed only when that costs next to nothing.
    min_agree_unsure: float = 0.35
    max_loss_unsure: float = 3.0

    def accepts(self, agree: float, loss: float) -> bool:
        return (agree >= self.min_agree and loss <= self.max_loss) or (
            agree >= self.min_agree_unsure and loss <= self.max_loss_unsure)


def _norm(w: str) -> str:
    w = unicodedata.normalize("NFKD", w.lower())
    return "".join(c for c in w if c.isalnum())


def _words(lines: list[list[str]]) -> tuple[list[str], list[int]]:
    out, own = [], []
    for li, ws in enumerate(lines):
        for w in ws:
            for part in _SPLIT_RE.split(w):
                n = _norm(part)
                if n:
                    out.append(n)
                    own.append(li)
    return out, own


def guide_from_lines(lyrics: Lyrics) -> LineGuide | None:
    """The lyrics' own line times (LRC, SYLT)."""
    times = {i: float(ln.start) for i, ln in enumerate(lyrics.lines) if ln.start is not None}
    if not times:
        return None
    ends = {i: float(ln.end) for i, ln in enumerate(lyrics.lines) if i in times and ln.end is not None}
    ks = sorted(times)
    for a, b in zip(ks, ks[1:]):
        ends.setdefault(a, times[b])
    return LineGuide(times, ends, 1.0, None)


def guide_from_lrc(lyrics: Lyrics, lrc: str, label: str | None = None) -> LineGuide | None:
    """Times for the lines of ``lyrics`` from another copy of the lyrics with line times.

    A line gets a time when at least 60 % of its words are matched, in order, and its
    first word begins an LRC line. ``None`` when fewer than 4 lines do."""
    entries = [(ln.time, ln.text.split()) for ln in parse_lrc(lrc).lines]
    a, own = _words([[w.text for w in ln.words] for ln in lyrics.lines])
    b, bown = _words([ws for _, ws in entries])
    if len(a) < 5 or len(b) < 5:
        return None
    m = [-1] * len(a)
    for i, j, n in SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks():
        for q in range(n):
            m[i + q] = j + q
    first: dict[int, int] = {}
    count: dict[int, int] = {}
    hits: dict[int, int] = {}
    for i, li in enumerate(own):
        first.setdefault(li, i)
        count[li] = count.get(li, 0) + 1
        hits[li] = hits.get(li, 0) + (m[i] >= 0)
    bfirst: dict[int, int] = {}
    for j, k in enumerate(bown):
        bfirst.setdefault(k, j)
    times: dict[int, float] = {}
    ends: dict[int, float] = {}
    for li, i in first.items():
        j = m[i]
        if j < 0 or hits[li] < 0.6 * count[li] or bfirst[bown[j]] != j:
            continue
        times[li] = float(entries[bown[j]][0])
        last = bown[max(m[q] for q in range(i, i + count[li]))]
        if last + 1 < len(entries):
            ends[li] = float(entries[last + 1][0])
    if len(times) < 4:
        return None
    return LineGuide(times, ends, sum(x >= 0 for x in m) / len(a), label)


def guide_from_doc(lyrics: Lyrics, doc: dict) -> LineGuide | None:
    """Times for the lines of ``lyrics`` from a song file's lyrics (their earlier text)."""
    def text(ln):
        return " ".join("".join(c[0] for c in w["chars"]) for w in ln["words"])

    return guide_from_lrc(lyrics, "\n".join(
        f"{format_timestamp(ln['start'])}{text(ln)}" for ln in doc.get("lines") or []), "song")


def guides_from_records(lyrics: Lyrics, records: list[dict], duration: float | None = None,
                        limit: int = 6) -> list[LineGuide]:
    """Guides from ``lyrics.lookup`` results (or ``{"lrc": ...}``), most promising first:
    the most matched words, minus a penalty for a different length."""
    out = []
    for r in records:
        lrc = r.get("synced_lrc") or r.get("lrc")
        if not isinstance(lrc, str):
            continue
        label = f"{r.get('service') or 'given'}:{r['id']}" if r.get("id") is not None else r.get("service")
        g = guide_from_lrc(lyrics, lrc, label)
        if g is None:
            continue
        dd = abs((r.get("duration_seconds") or duration or 0) - duration) if duration else 0.0
        out.append((round(g.matched, 2) - 0.5 * min(1.0, dd / 40.0), g))
    out.sort(key=lambda x: -x[0])
    return [g for _, g in out[:limit]]


def line_offsets(diff: dict[int, float], cfg: GuideConfig) -> tuple[dict[int, float], float]:
    """Offset (seconds, to add to the guide's time) of every line in ``diff`` and the
    share of lines that agree with it.

    ``diff``: line -> (aligned start - guide time). The offset is constant along stretches
    of the song and may change between them (another edit); the path through the
    candidate offsets with the fewest disagreeing lines is taken, a change costing
    ``offset_switch`` lines."""
    ks = sorted(diff)
    if not ks:
        return {}, 0.0
    x = np.array([diff[k] for k in ks])
    w = cfg.offset_width_s
    if len(x) < 3:
        return {k: float(np.median(x)) for k in ks}, 0.0
    found = sorted({(int(np.sum(np.abs(x - v) <= w)), round(float(np.median(x[np.abs(x - v) <= w])), 2))
                    for v in x}, reverse=True)
    cand: list[float] = []
    for n, m in found:
        if n >= max(3, 0.06 * len(x)) and all(abs(m - c) > w for c in cand):
            cand.append(m)
        if len(cand) >= 8:
            break
    if not cand:        # no three lines agree on anything
        return {k: float(np.median(x)) for k in ks}, 0.0
    c = np.array(cand)
    cost = np.minimum(np.abs(x[:, None] - c[None]) / w, 1.0)
    d = cost[0].copy()
    back = []
    for i in range(1, len(x)):
        j = int(np.argmin(d))
        sw = d[j] + cfg.offset_switch
        back.append(np.where(d <= sw, np.arange(len(c)), j))
        d = np.minimum(d, sw) + cost[i]
    s = int(np.argmin(d))
    path = [s]
    for bk in reversed(back):
        s = int(bk[s])
        path.append(s)
    o = c[path[::-1]]
    agree = float(np.mean(np.abs(x - o) <= w + 0.15))
    return {k: float(v) for k, v in zip(ks, o)}, agree


def guide_bias(n_frames: int, frame_s: float, shift: float, tok_line: np.ndarray, times: dict[int, float],
               ends: dict[int, float], cfg: GuideConfig) -> tuple[np.ndarray, np.ndarray]:
    """Cost of the guide for the aligner: ``(columns (T, K), column of every token)``.

    Column 0 is free (lines without a time); each timed line has one column for its first
    letter and one for the others."""
    tt = np.arange(n_frames) * frame_s + shift
    col = np.zeros(len(tok_line), np.int64)
    cols = [np.zeros(n_frames, np.float32)]
    for li, s in sorted(times.items()):
        ix = np.nonzero(tok_line == li)[0]
        if not len(ix):
            continue
        out = tt < s - cfg.slot_margin_s
        e = ends.get(li)
        if e is not None:
            out |= tt > e + cfg.slot_margin_s + 0.5
        cols.append(np.where(out, -cfg.slot_cost, 0.0).astype(np.float32))
        col[ix] = len(cols) - 1
        cols.append(-np.minimum(cfg.cap, cfg.rate * np.maximum(0.0, np.abs(tt - s) - cfg.slack_s)).astype(np.float32))
        col[ix[0]] = len(cols) - 1
    return np.stack(cols, axis=1), col
