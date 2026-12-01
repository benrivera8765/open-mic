// SPDX-License-Identifier: GPL-3.0-or-later
// The singing queue ("Up next") and saved playlists (owner, 2026-12-01, D-288). Both
// are lists of song ids kept in the settings file (ui.queue, ui.playlists), so they
// travel with the songs. Songs no longer in the Library are skipped, never an error.

import type { SongSummary } from "../api/types";

export interface Playlist {
  name: string;
  songs: string[];
}

/** The ids of `ids` that are songs in the Library (damaged ones skipped), in order. */
export function playable(ids: readonly string[], library: readonly SongSummary[]): string[] {
  const ok = new Set(library.filter((s) => s.error === null).map((s) => s.song_id));
  return ids.filter((id) => ok.has(id));
}

/** Adds songs to the end of the queue (a song already queued is not added twice). */
export function enqueue(queue: readonly string[], ids: readonly string[]): string[] {
  const out = [...queue];
  for (const id of ids) if (!out.includes(id)) out.push(id);
  return out;
}

/** Moves the song at `from` by `by` places (clamped). */
export function move(queue: readonly string[], from: number, by: number): string[] {
  const out = [...queue];
  const to = Math.max(0, Math.min(out.length - 1, from + by));
  if (from < 0 || from >= out.length || to === from) return out;
  const [x] = out.splice(from, 1);
  out.splice(to, 0, x);
  return out;
}

/** The next song to sing and the queue after it, skipping songs no longer there. */
export function takeNext(queue: readonly string[], library: readonly SongSummary[]): { next: string | null; rest: string[] } {
  const ok = playable(queue, library);
  if (ok.length === 0) return { next: null, rest: [] };
  const next = ok[0];
  return { next, rest: queue.slice(queue.indexOf(next) + 1).filter((id) => ok.includes(id)) };
}

/** Saves a playlist under `name` (trimmed), replacing one with the same name (any case). */
export function savePlaylist(lists: readonly Playlist[], name: string, songs: readonly string[]): Playlist[] {
  const n = name.trim();
  if (!n) return [...lists];
  const rest = lists.filter((p) => p.name.toLowerCase() !== n.toLowerCase());
  return [...rest, { name: n, songs: [...songs] }].sort((a, b) => a.name.localeCompare(b.name));
}

export function deletePlaylist(lists: readonly Playlist[], name: string): Playlist[] {
  return lists.filter((p) => p.name !== name);
}
