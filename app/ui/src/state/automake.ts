// SPDX-License-Identifier: GPL-3.0-or-later
// D-294, D-295: a long "Record songs separately" session (the owner's 240 songs) made into
// karaoke songs without clicking. Every complete song of a session started with "make
// them automatically" is looked up online (LRCLIB, through the Studio, the same lookup
// as "Search the web for the lyrics") and added to the Studio queue with the lyrics
// found, one by one. With "while still recording" the recorder writes each song about
// a minute after it ends, while the session goes on, and each one is sent as soon as
// it appears, so the Studio makes songs during the recording; otherwise the songs go
// once the session has been split. A song with no lyrics online is skipped and stays
// in the Recorder, marked, to be made by hand. What was asked and what was done are
// remembered per session folder (localStorage), so a session finished after a restart
// (recovered at start-up, or split again by hand) is still made, and no song is sent
// twice.
import { errorMessage } from "../api/client";
import type { RecordedSong, RecordingSession, StudioSubmitRequest } from "../api/types";
import { type FoundLyrics, findLyricsOnline } from "../components/LyricsChoice";
import { getApiSync, refreshStudio, store, toast } from "./app";

const PENDING_KEY = "jk.recorder.autoMakePending";
const DONE_KEY = "jk.recorder.autoMakeDone";
/** A recording and the library song made from it match when their lengths agree this closely (s). */
const SAME_LENGTH_S = 1.0;
/** A song whose lookup failed while recording is tried again after this long (ms). */
const RETRY_AFTER_MS = 120_000;

type Pending = Record<string, { live: boolean }>;
/** Per session folder, per song file name: sent to the Studio, or no lyrics online. */
type Done = Record<string, Record<string, "sent" | "none">>;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Storage blocked: the choice lasts until the window closes.
  }
}

function pending(): Pending {
  const p = readJson<Pending | string[]>(PENDING_KEY, {});
  // The first version kept a plain list of folders (made at the end only).
  return Array.isArray(p) ? Object.fromEntries(p.map((f) => [f, { live: false }])) : p;
}

/** Asks for the session's songs to be made automatically: as each one is written while
 *  recording (`live`), or once the session has been split. */
export function markAutoMake(folder: string, live = false): void {
  writeJson(PENDING_KEY, { ...pending(), [folder]: { live } });
}
export function autoMakePending(folder: string): boolean {
  return folder in pending();
}
/** The session's songs go to the Studio while it records. */
export function autoMakeLive(folder: string): boolean {
  return pending()[folder]?.live === true;
}
function clearPending(folder: string): void {
  const p = pending();
  delete p[folder];
  writeJson(PENDING_KEY, p);
}

function doneFor(folder: string): Record<string, "sent" | "none"> {
  return readJson<Done>(DONE_KEY, {})[folder] ?? {};
}
function setDone(folder: string, name: string, what: "sent" | "none"): void {
  const all = readJson<Done>(DONE_KEY, {});
  all[folder] = { ...(all[folder] ?? {}), [name]: what };
  writeJson(DONE_KEY, all);
}

/** File names of the session's songs skipped because no lyrics were found online. */
export function noLyricsSongs(folder: string): string[] {
  return Object.entries(doneFor(folder))
    .filter(([, v]) => v === "none")
    .map(([k]) => k);
}

/** The Studio request for a recorded song (shared with the Make dialog). */
export function studioRequest(song: RecordedSong, lyrics: StudioSubmitRequest["lyrics"]): StudioSubmitRequest {
  return {
    input: song.path,
    preset: "full",
    language: "en",
    metadata: {
      title: song.title.trim() || song.name.replace(/\.[^.]+$/, ""),
      artist: song.artist.trim(),
      album: song.album.trim() || null,
      ...(song.cover_path ? { cover_path: song.cover_path } : {}),
    },
    lyrics,
  };
}

export const songLabel = (s: RecordedSong) => [s.artist, s.title].filter((x) => x.trim()).join(" – ") || s.name;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits between lookups (polite to LRCLIB) and before trying a failed lookup again (ms). */
export const timing = { betweenMs: 250, retryMs: 3000 };

/** Looks a recorded song up online. "Nothing found" is an answer; a failed lookup (no
 *  network, the Studio busy starting) is tried twice more before it counts as failed. */
export async function lookupSong(song: RecordedSong, tries = 3): Promise<{ found: FoundLyrics | null; error: string | null }> {
  const search = { artist: song.artist, title: song.title, duration_s: song.track_duration_s ?? song.duration_s };
  let error: string | null = null;
  for (let k = 0; k < tries; k++) {
    try {
      return { found: await findLyricsOnline(search), error: null };
    } catch (err) {
      error = errorMessage(err);
      if (k + 1 < tries) await sleep(timing.retryMs);
    }
  }
  return { found: null, error };
}

const running = new Set<string>();
const again = new Set<string>();
/** Songs whose lookup or hand-off failed, by `folder/name`: when (ms). */
const failedAt = new Map<string, number>();

const isFinal = (s: RecordingSession) => s.state === "split" || s.state === "kept_master";

/** The session's songs still to look up: complete, not done, not waiting in the Studio,
 *  not made already, not tried in this run. While recording, a failed one waits a while. */
function todo(s: RecordingSession, tried: Set<string>): RecordedSong[] {
  const st = store.get();
  const library = st.library?.songs ?? [];
  const jobs = st.studio?.queue ?? [];
  const done = doneFor(s.folder);
  const now = Date.now();
  return s.songs.filter(
    (song) =>
      song.status === "complete" &&
      !done[song.name] &&
      !tried.has(song.name) &&
      (isFinal(s) || now - (failedAt.get(`${s.folder}/${song.name}`) ?? -Infinity) >= RETRY_AFTER_MS) &&
      !jobs.some((j) => (j.state === "queued" || j.state === "running") && j.input_name === song.name) &&
      !library.some((x) => !x.error && x.source != null && x.source.file_name === song.name && Math.abs(x.source.seconds - song.duration_s) <= SAME_LENGTH_S),
  );
}

/** Looks up and sends the session's songs, picking up new ones as they are written,
 *  until none is left; once the session is split, reports and forgets the request. */
async function makeSession(folder: string): Promise<void> {
  running.add(folder);
  const tried = new Set<string>();
  const failed: string[] = [];
  let looked = 0;
  let worked = false;
  try {
    for (;;) {
      const s = store.get().recordingSessions.find((x) => x.folder === folder);
      if (!s || !(isFinal(s) || (s.state === "recording" && autoMakeLive(folder)))) break;
      const list = todo(s, tried);
      if (list.length === 0) {
        if (isFinal(s)) {
          clearPending(folder);
          const done = Object.values(doneFor(folder));
          const sent = done.filter((v) => v === "sent").length;
          const none = done.filter((v) => v === "none").length;
          if (sent + none > 0) {
            const parts = [`Added ${sent} song${sent === 1 ? "" : "s"} to the Studio queue with lyrics found online`];
            if (none > 0) parts.push(`${none} skipped: no lyrics online (they stay in the Recorder)`);
            toast(`${parts.join("; ")}.`, "info", 15000);
          }
          if (failed.length > 0) toast(`${failed.length} song${failed.length === 1 ? "" : "s"} could not be looked up or added: ${failed[0]}`, "error", 15000);
        }
        break;
      }
      const song = list[0];
      tried.add(song.name);
      worked = true;
      const done = Object.values(doneFor(folder));
      store.set({
        lyricsRun: {
          folder,
          done: looked,
          total: looked + list.length,
          queued: done.filter((v) => v === "sent").length,
          skipped: done.filter((v) => v === "none").length,
        },
      });
      if (looked > 0) await sleep(timing.betweenMs);
      looked += 1;
      const r = await lookupSong(song);
      if (r.found) {
        try {
          await getApiSync().studioSubmit(studioRequest(song, { mode: "text", text: r.found.text, lrc: r.found.lrc, source: `online:${r.found.service}` }));
          setDone(folder, song.name, "sent");
          void refreshStudio();
        } catch (err) {
          failed.push(`${songLabel(song)}: ${errorMessage(err)}`);
          failedAt.set(`${folder}/${song.name}`, Date.now());
        }
      } else if (r.error) {
        failed.push(`${songLabel(song)}: ${r.error}`);
        failedAt.set(`${folder}/${song.name}`, Date.now());
      } else {
        setDone(folder, song.name, "none");
      }
    }
  } finally {
    running.delete(folder);
    if (worked) {
      store.set({ lyricsRun: null });
      void refreshStudio();
    }
    if (again.delete(folder)) autoMakeFinished(store.get().recordingSessions);
  }
}

/** Starts the automatic making for every session that asked for it and has songs to
 *  send: while it records (when asked), or once it is split. A session whose split
 *  failed keeps its request, for when it is split again. */
export function autoMakeFinished(sessions: RecordingSession[]): void {
  const st = store.get();
  if (!st.info?.capabilities.studio.available) return;
  // Wait for the Library and the Studio queue, so songs already made or waiting are not sent twice.
  if (!st.library || !st.studio) return;
  for (const s of sessions) {
    if (!autoMakePending(s.folder)) continue;
    const live = s.state === "recording" && autoMakeLive(s.folder);
    if (!isFinal(s) && !live) continue;
    if (running.has(s.folder)) {
      again.add(s.folder);
      continue;
    }
    if (isFinal(s) || todo(s, new Set()).length > 0) void makeSession(s.folder);
  }
}

/** Watches the sessions (and the Studio's availability) for the rest of the app's life. */
export function watchAutoMake(): () => void {
  return store.subscribe((now, prev) => {
    if (now.recordingSessions !== prev.recordingSessions || now.info !== prev.info || now.library !== prev.library || now.studio !== prev.studio) {
      autoMakeFinished(now.recordingSessions);
    }
  });
}
