// SPDX-License-Identifier: GPL-3.0-or-later
// D-294: a long "Record songs separately" session (the owner's 240 songs) made into
// karaoke songs without clicking. When a session started with "make them automatically"
// has been split into songs, every complete song still to make is looked up online
// (LRCLIB, through the Studio, the same lookup as "Search the web for the lyrics") and
// added to the Studio queue with the lyrics found, one by one, so the Studio starts on
// the first song while the rest are still being looked up. A song with no lyrics online
// is skipped and stays in the Recorder, marked, to be made by hand. The request is
// remembered per session folder (localStorage), so a session finished after a restart
// (recovered at start-up, or split again by hand) is still made.
import { errorMessage } from "../api/client";
import type { RecordedSong, RecordingSession, StudioSubmitRequest } from "../api/types";
import { type FoundLyrics, findLyricsOnline } from "../components/LyricsChoice";
import { getApiSync, refreshStudio, store, toast } from "./app";

const PENDING_KEY = "jk.recorder.autoMakePending";
const NO_LYRICS_KEY = "jk.recorder.noLyrics";
/** A recording and the library song made from it match when their lengths agree this closely (s). */
const SAME_LENGTH_S = 1.0;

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

/** Asks for the session's songs to be made automatically once it has been split. */
export function markAutoMake(folder: string): void {
  const p = new Set(readJson<string[]>(PENDING_KEY, []));
  p.add(folder);
  writeJson(PENDING_KEY, [...p]);
}
export function autoMakePending(folder: string): boolean {
  return readJson<string[]>(PENDING_KEY, []).includes(folder);
}
function clearPending(folder: string): void {
  writeJson(
    PENDING_KEY,
    readJson<string[]>(PENDING_KEY, []).filter((f) => f !== folder),
  );
}

/** File names of the session's songs skipped because no lyrics were found online. */
export function noLyricsSongs(folder: string): string[] {
  return readJson<Record<string, string[]>>(NO_LYRICS_KEY, {})[folder] ?? [];
}
function rememberNoLyrics(folder: string, names: string[]): void {
  const all = readJson<Record<string, string[]>>(NO_LYRICS_KEY, {});
  if (names.length > 0) all[folder] = names;
  else delete all[folder];
  writeJson(NO_LYRICS_KEY, all);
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

/** Looks up and queues every complete song of a split session that is still to make. */
export async function autoMakeSession(s: RecordingSession): Promise<void> {
  if (running.has(s.folder)) return;
  running.add(s.folder);
  clearPending(s.folder);
  try {
    const st = store.get();
    const library = st.library?.songs ?? [];
    const jobs = st.studio?.queue ?? [];
    const songs = s.songs.filter(
      (song) =>
        song.status === "complete" &&
        !jobs.some((j) => (j.state === "queued" || j.state === "running") && j.input_name === song.name) &&
        !library.some((x) => !x.error && x.source != null && x.source.file_name === song.name && Math.abs(x.source.seconds - song.duration_s) <= SAME_LENGTH_S),
    );
    if (songs.length === 0) return;
    const none: string[] = [];
    const failed: string[] = [];
    let queued = 0;
    const progress = (done: number) => store.set({ lyricsRun: { folder: s.folder, done, total: songs.length, queued, skipped: none.length + failed.length } });
    progress(0);
    for (const [k, song] of songs.entries()) {
      if (k > 0) await sleep(timing.betweenMs);
      const r = await lookupSong(song);
      if (r.found) {
        try {
          await getApiSync().studioSubmit(studioRequest(song, { mode: "text", text: r.found.text, lrc: null, source: `online:${r.found.service}` }));
          queued += 1;
          if (queued === 1 || queued % 10 === 0) void refreshStudio();
        } catch (err) {
          failed.push(`${songLabel(song)}: ${errorMessage(err)}`);
        }
      } else if (r.error) {
        failed.push(`${songLabel(song)}: ${r.error}`);
      } else {
        none.push(song.name);
      }
      progress(k + 1);
    }
    rememberNoLyrics(s.folder, none);
    const parts = [`Added ${queued} song${queued === 1 ? "" : "s"} to the Studio queue with lyrics found online`];
    if (none.length > 0) parts.push(`${none.length} skipped: no lyrics online (they stay in the Recorder)`);
    toast(`${parts.join("; ")}.`, "info", 15000);
    if (failed.length > 0) toast(`${failed.length} song${failed.length === 1 ? "" : "s"} could not be looked up or added: ${failed[0]}`, "error", 15000);
  } finally {
    running.delete(s.folder);
    store.set({ lyricsRun: null });
    void refreshStudio();
  }
}

/** Starts the automatic making for every split session that asked for it. A session
 *  whose split failed keeps its request, for when it is split again. */
export function autoMakeFinished(sessions: RecordingSession[]): void {
  const st = store.get();
  if (!st.info?.capabilities.studio.available) return;
  // Wait for the Library and the Studio queue, so songs already made or waiting are not sent twice.
  if (!st.library || !st.studio) return;
  for (const s of sessions) {
    if (!autoMakePending(s.folder) || running.has(s.folder)) continue;
    if (s.state !== "split" && s.state !== "kept_master") continue;
    if (s.songs.length > 0) void autoMakeSession(s);
    else clearPending(s.folder);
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
