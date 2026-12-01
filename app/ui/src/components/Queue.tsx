// SPDX-License-Identifier: GPL-3.0-or-later
// "Up next" and playlists (owner, 2026-12-01, D-288): queue songs from the Library, sing
// them one after another (the next starts when a song ends), and keep lists of songs as
// playlists. Both are kept in the settings file (ui.queue, ui.playlists), so they travel
// with the songs. Class hooks: .song-queue, .song-queue__item, .song-queue__playlists.

import { useState } from "preact/hooks";
import type { SongSummary } from "../api/types";
import { deletePlaylist, enqueue, move, type Playlist, playable, savePlaylist, takeNext } from "../lib/queue";
import { changeSettings, loadSong, store, toast, useApp } from "../state/app";

export function queueOf(): string[] {
  return store.get().settings?.ui.queue ?? [];
}

/** Adds songs to "Up next" (each once). */
export function addToQueue(ids: string[]): void {
  const before = queueOf();
  const after = enqueue(before, ids);
  changeSettings({ ui: { queue: after } });
  const added = after.length - before.length;
  toast(added === 0 ? "Already in Up next" : `${added} song${added === 1 ? "" : "s"} added to Up next`);
}

/** Loads and plays the next queued song (skipping songs no longer there); false when none. */
export async function playNextInQueue(): Promise<boolean> {
  const songs = store.get().library?.songs ?? [];
  const { next, rest } = takeNext(queueOf(), songs);
  changeSettings({ ui: { queue: rest } });
  if (!next) return false;
  return loadSong(next, { play: true });
}

function label(id: string, byId: Map<string, SongSummary>): string {
  const s = byId.get(id);
  return s ? `${s.title || "Untitled"} – ${s.artist || "Unknown artist"}` : "A song no longer in the Library";
}

export function SongQueue() {
  const queue = useApp((s) => s.settings?.ui.queue ?? []);
  const lists = useApp((s) => s.settings?.ui.playlists ?? []);
  const songs = useApp((s) => s.library?.songs ?? []);
  const [name, setName] = useState("");
  const byId = new Map(songs.map((s) => [s.song_id, s]));
  const ready = playable(queue, songs);
  const setQueue = (q: string[]) => changeSettings({ ui: { queue: q } });
  const setLists = (l: Playlist[]) => changeSettings({ ui: { playlists: l } });
  const save = () => {
    if (!name.trim() || queue.length === 0) return;
    setLists(savePlaylist(lists, name, queue));
    toast(`Playlist “${name.trim()}” saved`);
    setName("");
  };
  const playList = (p: Playlist) => {
    const ok = playable(p.songs, songs);
    if (ok.length === 0) {
      toast("None of this playlist's songs are in the Library any more.", "error");
      return;
    }
    setQueue(ok);
    void playNextInQueue();
  };
  return (
    <details class="song-queue" open={queue.length > 0}>
      <summary>
        Up next ({queue.length}){lists.length > 0 ? ` · ${lists.length} playlist${lists.length === 1 ? "" : "s"}` : ""}
      </summary>
      {queue.length === 0 ? (
        <p class="hint">Nothing queued. Press “+ Up next” on a song (or select several) to sing them one after another: the next starts when a song ends.</p>
      ) : (
        <>
          <ol class="song-queue__list">
            {queue.map((id, i) => (
              <li key={`${id}-${i}`} class={`song-queue__item${byId.has(id) ? "" : " song-queue__item--missing"}`}>
                <span class="song-queue__name">{label(id, byId)}</span>
                <button type="button" class="button button--small" aria-label={`Move ${label(id, byId)} up`} disabled={i === 0} onClick={() => setQueue(move(queue, i, -1))}>
                  ↑
                </button>
                <button type="button" class="button button--small" aria-label={`Move ${label(id, byId)} down`} disabled={i === queue.length - 1} onClick={() => setQueue(move(queue, i, 1))}>
                  ↓
                </button>
                <button type="button" class="button button--small" aria-label={`Remove ${label(id, byId)} from Up next`} onClick={() => setQueue(queue.filter((_, j) => j !== i))}>
                  ✕
                </button>
              </li>
            ))}
          </ol>
          <div class="row song-queue__actions">
            <button type="button" class="button button--primary button--small" disabled={ready.length === 0} onClick={() => void playNextInQueue()}>
              Sing the queue
            </button>
            <button type="button" class="button button--small" onClick={() => setQueue([])}>
              Clear
            </button>
            <label class="song-queue__save">
              <span class="visually-hidden">Playlist name</span>
              <input type="text" placeholder="Playlist name" value={name} onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} onKeyDown={(e) => e.key === "Enter" && save()} />
            </label>
            <button type="button" class="button button--small" disabled={!name.trim()} onClick={save}>
              Save as playlist
            </button>
          </div>
        </>
      )}
      {lists.length > 0 && (
        <ul class="song-queue__playlists" aria-label="Playlists">
          {lists.map((p) => (
            <li key={p.name} class="song-queue__playlist">
              <span class="song-queue__name">
                {p.name} <span class="hint">({p.songs.length} song{p.songs.length === 1 ? "" : "s"})</span>
              </span>
              <button type="button" class="button button--small" aria-label={`Sing the playlist ${p.name}`} onClick={() => playList(p)}>
                Sing
              </button>
              <button type="button" class="button button--small" aria-label={`Add the playlist ${p.name} to Up next`} onClick={() => addToQueue(playable(p.songs, songs))}>
                + Up next
              </button>
              <button type="button" class="button button--small" aria-label={`Delete the playlist ${p.name}`} onClick={() => setLists(deletePlaylist(lists, p.name))}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}
