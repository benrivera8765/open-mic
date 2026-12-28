# SPDX-License-Identifier: GPL-3.0-or-later
"""Makes the practice melody of every song in a library again, with the current builder
(DECISIONS D-297). Run with the Studio's Python, Open Mic closed:

    python scripts/rebuild-guides.py CLI LIBRARY --backup DIR [--jobs 7] [--force] [--only TEXT]
    python scripts/rebuild-guides.py CLI LIBRARY --backup DIR --restore

CLI is jukeoke-cli(.exe). Only the `guide` and `guide.curve` chunks change (SONG_FORMAT 7.1:
everything else is copied byte for byte). The old chunks go to DIR first; the first backup
of a song is never replaced. A file's date moves two seconds, so the Library's order stays
and copy tools see the change. Songs with a current guide are skipped, so a stopped run
can simply be started again. Prints song names and counts, never lyrics.
"""
import argparse
import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "studio"))
from jukeoke_studio import jksong  # noqa: E402

G, C = jksong.GUIDE_CHUNK, jksong.CURVE_CHUNK


def chunks(path):
    s = jksong.open_song(path)
    have = {c["id"] for c in s.toc["chunks"]}
    return (s.read_chunk(G), s.read_chunk(C) if C in have else b"") if G in have else None


def put(f, data):
    tmp = f.with_name(f.name + ".part")
    tmp.write_bytes(data)
    os.replace(tmp, f)


def keep_date(path, st):
    os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 2_000_000_000))


def rebuild(a, path):
    old = chunks(path)
    was = json.loads(old[0]) if old else {}
    r = {"song": path.name, "from": was.get("provenance", {}).get("version")}
    if old and not a.force and r["from"] == a.version:
        return {**r, "status": "current"}
    if old:
        g, c = a.backup / (path.name + ".guide.json"), a.backup / (path.name + ".guide.curve")
        if not g.exists():
            put(c, old[1])
            put(g, old[0])
    st = path.stat()
    p = subprocess.run([str(a.cli), "guide", "add", "--force", "--json", str(path)], capture_output=True, text=True, encoding="utf-8")
    if p.returncode:
        return {**r, "status": "failed", "why": (p.stdout + p.stderr).strip()[-300:]}
    keep_date(path, st)
    new = json.loads(chunks(path)[0])
    return {**r, "status": "rebuilt", "to": new["provenance"]["version"], "notes": [len(was.get("notes", [])), len(new["notes"])],
            "duet": ["singers" in was, "singers" in new]}


def restore(a, path):
    g, c = a.backup / (path.name + ".guide.json"), a.backup / (path.name + ".guide.curve")
    if not g.exists():
        return {"song": path.name, "status": "no backup"}
    st = path.stat()
    # The word references are a cache of the lyrics' times, which may have changed since.
    doc, song = json.loads(g.read_bytes()), jksong.open_song(path)
    lid = song.manifest.get("lyrics")
    over = song.user_state.get("lyrics_override")
    ly = over if isinstance(over, dict) else json.loads(song.read_chunk(lid)) if lid else None
    jksong.set_word_refs(doc, ly, isinstance(over, dict), int(song.effective_settings().get("lyrics_offset_ms") or 0))
    jksong.add_guide(path, json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode(), c.read_bytes())
    keep_date(path, st)
    return {"song": path.name, "status": "restored"}


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("cli", type=Path)
    p.add_argument("library", type=Path)
    p.add_argument("--backup", type=Path, required=True)
    p.add_argument("--jobs", type=int, default=7)
    p.add_argument("--force", action="store_true")
    p.add_argument("--restore", action="store_true")
    p.add_argument("--only")
    p.add_argument("--version", default="0.5.0", help="the builder's version")
    p.add_argument("--report", type=Path)
    a = p.parse_args()
    a.backup.mkdir(parents=True, exist_ok=True)
    songs = [s for s in jksong.list_song_files(a.library) if not a.only or a.only.lower() in s.name.lower()]
    t0, out = time.time(), []

    def one(path):
        try:
            return (restore if a.restore else rebuild)(a, path)
        except Exception as e:  # noqa: BLE001 - one bad song must not stop the others
            return {"song": path.name, "status": "failed", "why": f"{type(e).__name__}: {e}"}

    with ThreadPoolExecutor(max(1, a.jobs)) as ex:
        for i, r in enumerate(ex.map(one, songs), 1):
            out.append(r)
            if r["status"] == "failed":
                print("FAILED", r["song"].encode("ascii", "replace").decode(), r["why"].encode("ascii", "replace").decode(), flush=True)
            if i % 50 == 0 or i == len(songs):
                print(f"{i}/{len(songs)} after {time.time() - t0:.0f} s", flush=True)
    counts = {}
    for r in out:
        counts[r["status"]] = counts.get(r["status"], 0) + 1
    print(json.dumps(counts))
    if a.report:
        a.report.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    return 1 if counts.get("failed") else 0


if __name__ == "__main__":
    sys.exit(main())
