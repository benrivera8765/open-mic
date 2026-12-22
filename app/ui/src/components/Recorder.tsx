// SPDX-License-Identifier: GPL-3.0-or-later
// Recorder (WORKING ORDER 4.6): one big button captures everything the computer is
// playing, losslessly, at the output's own format. Shows a level meter, elapsed time,
// the real capture format with the core's note, a clip warning, the recordings, and
// "Make a karaoke song from this" where the Studio is available.
// macOS: explains the "Screen Recording" permission BEFORE asking for it (4.10).
// Class hooks: .recorder, .recorder__button, .recorder__button--on, .recorder__meter,
// .recorder__meter-bar, .recorder__meter-fill, .recorder__elapsed, .recorder__format,
// .recorder__clip, .recorder__permission, .recorder__honesty, .recordings, .recordings__item.
// Honest about the capture (4.6): Windows' own processing ("Audio enhancements") is in
// the mix; on the Mac the format shown is what ScreenCaptureKit delivers.
//
// The owner's request of 18 Nov 2026 (DECISIONS D-221..): the music player can be
// started together with the capture ("Record & play": capture first, then play, so the
// first note is never missed), and several songs can be recorded back to back and kept
// apart ("Record songs separately": one capture, cut into one file per song when it
// stops, ready for the Studio). Windows only (the system's media sessions).
// More hooks: .recorder__player, .recorder__modes, .recorder__mode-button,
// .recorder__options, .recorder__live, .recorder__player-notes, .rec-sessions,
// .rec-session, .rec-song, .rec-song__badge--partial, .rec-song__cover.
//
// Finished songs (owner, 2026-11-25: "there's currently no way to hide songs in the
// recorder so now it's just a loooong list"; DECISIONS D-281): a song is finished once it
// has been made into a karaoke song (a library song names this recording as its source:
// the same file name and length) or when the singer hides it. Finished songs fold away
// until "Show finished songs"; a session whose songs are all finished moves into
// "Finished sessions" at the bottom. Made songs offer Sing instead of Make. Hidden songs
// and the choice to show them are remembered on this computer.
// More hooks: .rec-sessions__toolbar, .rec-sessions__finished, .rec-song--made,
// .rec-song__badge--made, .rec-song__badge--queued, .rec-song__hide, .rec-song__sing.
//
// Pick and choose (owner, 2026-12-03; DECISIONS D-291: "pick and choose which songs ...
// to make a karaoke version of so you dont have to do all or nothing"): every song not
// made yet and not in the Studio has a tick box (.rec-song__pick); with songs ticked the
// session's main button makes just those (.rec-session__make-ticked).

import { useEffect, useState } from "preact/hooks";
import type { MediaPlayer, RecordedSong, Recording, RecorderStatus, RecordingSession, SongSummary, StudioJob } from "../api/types";
import { errorMessage } from "../api/client";
import { formatBytes, formatDb, formatRate, formatSampleFormat, formatTime } from "../lib/format";
import {
  addToStudio,
  getApiSync,
  loadSong,
  makeKaraokeSongs,
  refreshPlayers,
  refreshRecordings,
  refreshRecordingSessions,
  store,
  toast,
  togglePreview,
  useApp,
} from "../state/app";
import { Note, Progress, Section, useId } from "./common";
import { ConfirmDialog } from "./Library";
import { AUTO_LYRICS, findLyricsOnline, LyricsChoice, type LyricsPick, lyricsRequest, NOT_FOUND_TEXT } from "./LyricsChoice";
import { autoMakeLive, autoMakePending, markAutoMake, noLyricsSongs } from "../state/automake";

const METER_FLOOR_DB = -60;

function Meter({ status }: { status: RecorderStatus }) {
  const labels = status.peak_db.length === 2 ? ["L", "R"] : status.peak_db.map((_, i) => String(i + 1));
  return (
    <div class="recorder__meter" role="group" aria-label="Level">
      {status.peak_db.map((db, i) => {
        const v = Math.max(0, Math.min(1, (db - METER_FLOOR_DB) / -METER_FLOOR_DB));
        return (
          <div key={i} class="recorder__meter-row">
            <span class="recorder__meter-label">{labels[i]}</span>
            <div class="recorder__meter-bar" role="meter" aria-label={`Channel ${labels[i]} level`} aria-valuemin={METER_FLOOR_DB} aria-valuemax={0} aria-valuenow={Math.round(db)}>
              <div class={`recorder__meter-fill${db > -1 ? " recorder__meter-fill--hot" : ""}`} style={{ width: `${v * 100}%` }} />
            </div>
            <span class="recorder__meter-db">{formatDb(db)}</span>
          </div>
        );
      })}
    </div>
  );
}

/** macOS: why an audio recorder asks for "Screen Recording", shown before the system prompt. */
function MacPermission({ permission }: { permission: "denied" | "not_determined" }) {
  const [asking, setAsking] = useState(false);
  const ask = async () => {
    setAsking(true);
    try {
      await getApiSync().recorderRequestPermission();
      const info = await getApiSync().appInfo();
      store.set({ info });
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setAsking(false);
    }
  };
  return (
    <div class="recorder__permission">
      <h3 class="panel__subtitle">Why macOS will ask about “Screen Recording”</h3>
      <p>
        macOS only lets an app capture the computer's sound through its screen-capture system. That is why the permission is called <strong>Screen Recording</strong>, even though this recorder keeps
        only the sound.
      </p>
      <ul>
        <li>macOS insists on a picture as well, so the app asks for the smallest one possible (2 × 2 pixels, once a second) and throws it away at once. Nothing of your screen is saved.</li>
        <li>After you allow it, macOS may ask you to quit and reopen the app.</li>
        <li>This test build is not signed by Apple, so macOS may ask again after each new version.</li>
      </ul>
      {permission === "denied" ? (
        <Note kind="warn">
          Recording is switched off for this app. Open <strong>System Settings → Privacy &amp; Security → Screen Recording</strong>, turn this app on, then quit and reopen it.
        </Note>
      ) : (
        <button type="button" class="button button--primary" disabled={asking} onClick={() => void ask()}>
          {asking ? "Waiting for macOS…" : "Continue to the macOS permission prompt"}
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Remembered choices (per computer; the page works without storage)
// ---------------------------------------------------------------------------

function remembered(key: string, fallback: string): string {
  try {
    return globalThis.localStorage?.getItem(`jk.recorder.${key}`) ?? fallback;
  } catch {
    return fallback;
  }
}
function remember(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(`jk.recorder.${key}`, value);
  } catch {
    // Storage blocked: the choice lasts until the window closes.
  }
}

function playerLabel(p: MediaPlayer): string {
  const what = [p.artist, p.title].filter((x) => x.trim()).join(" – ");
  const state = p.status === "playing" ? "playing" : p.status === "paused" ? "paused" : p.status;
  return what ? `${p.app_name}: ${what} (${state})` : `${p.app_name} (${state}, nothing loaded)`;
}

/** The player to suggest: the one playing, else the one Windows calls current, else the first. */
function suggestedPlayer(players: MediaPlayer[]): string {
  return (players.find((p) => p.status === "playing") ?? players.find((p) => p.is_current) ?? players[0])?.id ?? "";
}

// ---------------------------------------------------------------------------
// Recorded songs
// ---------------------------------------------------------------------------

/** A cover thumbnail (a JPEG / PNG next to the song), or an empty square. */
function CoverThumb({ path }: { path: string | null }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    setUrl(null);
    const api = getApiSync();
    if (!path || !api.studioCoverPreview) return;
    let cancelled = false;
    api
      .studioCoverPreview(path, 96)
      .then((r) => !cancelled && setUrl(r.data_url))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [path]);
  return url ? <img class="rec-song__cover" src={url} alt="" width={48} height={48} /> : <span class="rec-song__cover rec-song__cover--none" aria-hidden="true" />;
}

const STATUS_TEXT: Record<RecordedSong["status"], string> = {
  complete: "Complete",
  partial: "Partial",
  unknown: "Length not reported",
};

function cutHint(song: RecordedSong): string | null {
  const ends = [song.start_confidence === "uncertain" ? "start" : null, song.end_confidence === "uncertain" ? "end" : null].filter(Boolean);
  if (ends.length === 0) return null;
  return `Check the ${ends.join(" and ")}: there was no silence between the songs there, so it was cut where the player said the song changed.`;
}

// ---------------------------------------------------------------------------
// Finished songs (D-281)
// ---------------------------------------------------------------------------

/** A recording and the library song made from it match when their lengths agree this closely (s). */
const SAME_LENGTH_S = 1.0;

/** One song of a session with what has become of it. */
interface RowState {
  song: RecordedSong;
  /** The library song made from this recording. */
  made: SongSummary | null;
  /** Waiting or being made in the Studio now. */
  queued: boolean;
  /** Hidden by the singer. */
  hidden: boolean;
  /** D-294: skipped by the automatic making, no lyrics online. */
  noLyrics?: boolean;
}

function madeFrom(song: RecordedSong, library: SongSummary[]): SongSummary | null {
  return (
    library.find((x) => !x.error && x.source != null && x.source.file_name === song.name && Math.abs(x.source.seconds - song.duration_s) <= SAME_LENGTH_S) ?? null
  );
}

function inStudio(song: RecordedSong, jobs: StudioJob[]): boolean {
  return jobs.some((j) => (j.state === "queued" || j.state === "running") && j.input_name === song.name);
}

/** A hidden song is remembered by its session folder and file name (not the drive letter). */
const hideKey = (s: RecordingSession, song: RecordedSong) => `${s.folder}/${song.name}`;

function rememberedHidden(): Set<string> {
  try {
    const v: unknown = JSON.parse(remembered("hidden", "[]"));
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

const isDone = (r: RowState) => r.made !== null || r.hidden;

function PreviewButton({ path, label }: { path: string; label: string }) {
  const playing = useApp((s) => s.previewPath === path);
  return (
    <button type="button" class="button button--small rec-song__preview" aria-pressed={playing} aria-label={`${playing ? "Stop" : "Play"} ${label}`} onClick={() => void togglePreview(path)}>
      {playing ? "■ Stop" : "▶ Play"}
    </button>
  );
}

/** "Make a karaoke song" for one or several songs: each gets automatic or its own lyrics first. */
function MakeSongsDialog({ songs, skin, onClose }: { songs: RecordedSong[]; skin: boolean; onClose: () => void }) {
  const [picks, setPicks] = useState<LyricsPick[]>(() => songs.map(() => AUTO_LYRICS));
  // D-294: "Find lyrics online for all": what each song's lookup gave (null = not looked up yet).
  const [results, setResults] = useState<("found" | "none" | "error" | null)[]>(() => songs.map(() => null));
  const [notes, setNotes] = useState<(string | null)[]>(() => songs.map(() => null));
  const [finding, setFinding] = useState<number | null>(null);
  const [skipMissing, setSkipMissing] = useState(true);
  const name = (s: RecordedSong) => [s.artist, s.title].filter((x) => x.trim()).join(" – ") || s.name;
  const searchFor = (s: RecordedSong) => ({ artist: s.artist, title: s.title, duration_s: s.track_duration_s ?? s.duration_s });
  const missing = results.filter((r) => r === "none" || r === "error").length;
  const findAll = async () => {
    for (const [k, s] of songs.entries()) {
      // Lyrics already pasted or found are kept.
      if (picks[k].mode === "text" && picks[k].text.trim()) continue;
      setFinding(k);
      let result: "found" | "none" | "error" = "none";
      let note: string | null = NOT_FOUND_TEXT;
      try {
        const hit = await findLyricsOnline(searchFor(s));
        if (hit) {
          setPicks((p) => p.map((x, j) => (j === k ? { mode: "text", text: hit.text, lrc: hit.lrc } : x)));
          result = "found";
          note = `Found on ${hit.service}. Check them below; they are lined up with the singing.`;
        }
      } catch (err) {
        result = "error";
        note = errorMessage(err);
      }
      setResults((r) => r.map((x, j) => (j === k ? result : x)));
      setNotes((n) => n.map((x, j) => (j === k ? note : x)));
    }
    setFinding(null);
  };
  const leftOut = (k: number) => skipMissing && (results[k] === "none" || results[k] === "error") && !(picks[k].mode === "text" && picks[k].text.trim());
  const keep = songs.map((_, k) => !leftOut(k));
  const count = keep.filter(Boolean).length;
  return (
    <ConfirmDialog
      skin={skin}
      danger={false}
      busyLabel="Adding…"
      title={songs.length === 1 ? `Make a karaoke song of “${name(songs[0])}”` : `Make ${songs.length} karaoke songs`}
      confirmLabel={count === songs.length ? "Add to the Studio queue" : `Add ${count} to the Studio queue`}
      onConfirm={async () => {
        if (finding !== null || count === 0) return;
        await makeKaraokeSongs(
          songs.filter((_, k) => keep[k]),
          picks.filter((_, k) => keep[k]).map(lyricsRequest),
        );
        onClose();
      }}
      onCancel={onClose}
    >
      <p>Choose where each song's lyrics come from. Lyrics you paste are lined up with the singing. You can still change them in the Studio queue until the song's turn comes.</p>
      {songs.length > 1 && (
        <div class="row make-songs__find-all">
          <button type="button" class="button button--small make-songs__find-all-button" disabled={finding !== null} onClick={() => void findAll()}>
            {finding !== null ? `Searching… ${finding + 1} of ${songs.length}` : `Find lyrics online for all ${songs.length} songs`}
          </button>
          {missing > 0 && finding === null && (
            <label class="make-songs__skip">
              <input type="checkbox" checked={skipMissing} onChange={(e) => setSkipMissing((e.currentTarget as HTMLInputElement).checked)} /> Leave out the {missing} song{missing === 1 ? "" : "s"} with no lyrics online
            </label>
          )}
        </div>
      )}
      <div class="make-songs__list">
        {songs.map((s, k) => (
          <LyricsChoice
            key={s.path}
            label={leftOut(k) ? `${name(s)} (left out)` : name(s)}
            value={picks[k]}
            onChange={(v) => setPicks((p) => p.map((x, j) => (j === k ? v : x)))}
            search={searchFor(s)}
            note={notes[k]}
          />
        ))}
      </div>
    </ConfirmDialog>
  );
}

function SongRow({
  row,
  studioOk,
  onMake,
  onHide,
  pick,
}: {
  row: RowState;
  studioOk: boolean;
  onMake: (songs: RecordedSong[]) => void;
  onHide: (song: RecordedSong, hide: boolean) => void;
  /** D-291: ticked to be made with the others ticked (undefined: cannot be made now). */
  pick?: { ticked: boolean; toggle: () => void };
}) {
  const { song, made, queued, hidden } = row;
  const hint = cutHint(song);
  const label = [song.artist, song.title].filter((x) => x.trim()).join(" – ") || song.name;
  const badge = made ? { text: "Made", kind: "made" } : queued ? { text: "In the Studio", kind: "queued" } : { text: STATUS_TEXT[song.status], kind: song.status };
  return (
    <li class={`rec-song rec-song--${song.status}${made ? " rec-song--made" : ""}${hidden ? " rec-song--hidden" : ""}`}>
      {pick && <input type="checkbox" class="rec-song__pick" checked={pick.ticked} onChange={pick.toggle} aria-label={`Choose ${label} to make a karaoke song`} />}
      <CoverThumb path={song.cover_path} />
      <div class="rec-song__text">
        <span class="rec-song__title">
          {String(song.number).padStart(2, "0")} {song.title || "Unknown title"}
        </span>
        <span class="rec-song__meta">
          {song.artist || "Unknown artist"}
          {song.album ? ` · ${song.album}` : ""} · {formatTime(song.duration_s)}
          {song.track_duration_s ? ` of ${formatTime(song.track_duration_s)}` : ""}
        </span>
        {!made && song.partial_reason && <span class="rec-song__reason">{song.partial_reason}</span>}
        {!made && hint && <span class="rec-song__reason">{hint}</span>}
        {!made && song.paused_s >= 1 && <span class="rec-song__reason">Includes {formatTime(song.paused_s)} while the player was paused.</span>}
        {!made && !queued && row.noLyrics && <span class="rec-song__reason rec-song__no-lyrics">No lyrics found online: skipped. Make it with lyrics you paste, or let the Studio find the words by listening.</span>}
      </div>
      <span
        class={`title-strip__badge rec-song__badge rec-song__badge--${badge.kind}${badge.kind === "partial" ? " title-strip__badge--warn" : ""}`}
        title={made ? `Made into the karaoke song “${made.title || made.song_id}”` : undefined}
      >
        {badge.text}
      </span>
      <PreviewButton path={song.path} label={label} />
      {made ? (
        <button type="button" class="button button--small rec-song__sing" aria-label={`Sing ${label}`} onClick={() => void loadSong(made.song_id, { screen: "stage" })}>
          Sing
        </button>
      ) : (
        <>
          {studioOk && !queued && (
            <button type="button" class="button button--small" onClick={() => onMake([song])}>
              Make a karaoke song
            </button>
          )}
          <button type="button" class="button button--small rec-song__hide" aria-label={`${hidden ? "Unhide" : "Hide"} ${label}`} onClick={() => onHide(song, !hidden)}>
            {hidden ? "Unhide" : "Hide"}
          </button>
        </>
      )}
    </li>
  );
}

/** One recording made with Record (D-284): made-into-a-song badge, size, Delete. */
function RecordingItem({ r, made, studioOk, skin, onMake }: { r: Recording; made: boolean; studioOk: boolean; skin: boolean; onMake: () => void }) {
  const [asking, setAsking] = useState(false);
  const remove = async () => {
    try {
      await getApiSync().recorderPreviewStop?.();
      await getApiSync().recorderRecordingDelete?.(r.path);
      await refreshRecordings();
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setAsking(false);
    }
  };
  return (
    <li class={`recordings__item${made ? " recordings__item--made" : ""}`}>
      <span class="recordings__name">{r.name}</span>
      <span class="recordings__meta">
        {formatTime(r.duration_s)} · {formatRate(r.sample_rate)} · {r.channels} ch · {formatBytes(r.bytes)}
      </span>
      {r.clipped && <span class="title-strip__badge title-strip__badge--warn">Clipped</span>}
      {made && <span class="title-strip__badge rec-song__badge rec-song__badge--made">Made · safe to delete</span>}
      {studioOk && !made && (
        <button type="button" class="button button--small" onClick={onMake}>
          Make a karaoke song from this
        </button>
      )}
      {getApiSync().recorderRecordingDelete && (
        <button type="button" class="button button--small recordings__delete" onClick={() => setAsking(true)}>
          Delete recording ({formatBytes(r.bytes)})
        </button>
      )}
      {asking && (
        <ConfirmDialog skin={skin} title={`Delete the recording ${r.name}?`} confirmLabel="Delete the recording" onConfirm={remove} onCancel={() => setAsking(false)}>
          <p>This deletes only the recorded audio file ({formatBytes(r.bytes)}). It cannot be undone.</p>
          <p>Karaoke songs are separate files in your Library with their own copy of the music and the singer's voice, so deleting a recording never removes a karaoke song and the guide vocals keep working.</p>
          {!made && (
            <p>
              <strong>No karaoke song has been made from it yet</strong>: after deleting, it can no longer be made.
            </p>
          )}
        </ConfirmDialog>
      )}
    </li>
  );
}

const STATE_TEXT: Record<RecordingSession["state"], string> = {
  recording: "Recording…",
  stopped: "Waiting to be split into songs",
  splitting: "Splitting into songs…",
  split: "Split into songs",
  kept_master: "Split, but the full recording was kept",
  failed: "Not split",
  interrupted: "Interrupted: it is split when the app starts next",
};

const STOP_TEXT: Record<string, string> = {
  user: "stopped with Stop",
  idle: "stopped by itself after the player was paused",
  max_songs: "stopped by itself after the song limit",
  player_closed: "stopped by itself: the player was closed",
  interrupted: "the app closed while recording; everything up to then was kept",
  app_closed: "the app was closed while recording",
};

function SessionItem({
  s,
  rows,
  showDone,
  finished = false,
  studioOk,
  skin,
  onMake,
  onHide,
}: {
  s: RecordingSession;
  rows: RowState[];
  showDone: boolean;
  /** Every song made into a karaoke song or hidden: safe to delete (D-284). */
  finished?: boolean;
  studioOk: boolean;
  skin: boolean;
  onMake: (songs: RecordedSong[]) => void;
  onHide: (song: RecordedSong, hide: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  // D-291: the songs ticked to make (by path); only songs that can be made now count.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const canDelete = s.state !== "recording" && s.state !== "splitting";
  const remove = async () => {
    try {
      await getApiSync().recorderPreviewStop?.();
      await getApiSync().recorderSessionDelete?.(s.folder);
      setAsking(false);
      await refreshRecordingSessions();
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  };
  // "All complete songs" means the ones still to make: not made, not in the Studio, not hidden.
  const complete = rows.filter((r) => r.song.status === "complete" && !r.made && !r.queued && !r.hidden).map((r) => r.song);
  const made = rows.filter((r) => r.made).length;
  const hidden = rows.filter((r) => r.hidden && !r.made).length;
  const notMade = rows.filter((r) => !r.made && !r.hidden).length;
  const noLyricsLeft = rows.filter((r) => r.noLyrics && !r.made && !r.queued && !r.hidden).length;
  const size = s.bytes ? ` (${formatBytes(s.bytes)})` : "";
  const shown = showDone ? rows : rows.filter((r) => !isDone(r));
  const canSplit = s.master_present && (s.state === "kept_master" || s.state === "failed" || s.state === "stopped");
  const makeAll = () => onMake(complete);
  const pickable = (r: RowState) => studioOk && !r.made && !r.queued;
  const tickedSongs = rows.filter((r) => pickable(r) && picked.has(r.song.path)).map((r) => r.song);
  const togglePick = (path: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });
  const splitAgain = async () => {
    setBusy(true);
    try {
      await getApiSync().recorderSessionSplit?.(s.folder);
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <li class={`rec-session rec-session--${s.state}`} aria-label={`Session ${s.created}`}>
      <div class="rec-session__header">
        <strong class="rec-session__title">{s.created}</strong>
        <span class="rec-session__meta">
          from {s.player} · {STATE_TEXT[s.state]}
          {s.state === "split" || s.state === "kept_master" ? ` · ${s.songs.length} song${s.songs.length === 1 ? "" : "s"}` : ""}
          {s.stop_reason && STOP_TEXT[s.stop_reason] ? ` · ${STOP_TEXT[s.stop_reason]}` : ""}
        </span>
        {(made > 0 || hidden > 0) && (
          <span class="rec-session__done">
            {[made > 0 ? `${made} made into karaoke song${made === 1 ? "" : "s"}` : "", hidden > 0 ? `${hidden} hidden` : ""].filter(Boolean).join(" · ")}
          </span>
        )}
      </div>
      {s.state === "splitting" && <Progress value={s.progress ?? 0} label={`Splitting ${s.created}`} class="rec-session__progress" />}
      {studioOk && autoMakePending(s.folder) && s.state !== "split" && s.state !== "kept_master" && (
        <p class="hint rec-session__auto">
          {s.state === "recording" && autoMakeLive(s.folder)
            ? "Each complete song's lyrics are looked up online and the song goes to the Studio by itself about a minute after it ends, while the recording goes on. Songs with no lyrics online are skipped."
            : "When this recording has been split, every complete song's lyrics are looked up online and the song goes to the Studio by itself. Songs with no lyrics online are skipped."}
        </p>
      )}
      {noLyricsLeft > 0 && (
        <Note kind="warn">
          No lyrics were found online for {noLyricsLeft} song{noLyricsLeft === 1 ? "" : "s"}, so {noLyricsLeft === 1 ? "it was" : "they were"} skipped. Make {noLyricsLeft === 1 ? "it" : "them"} with lyrics you paste, or let the Studio find the words by listening.
        </Note>
      )}
      {s.message && <Note kind={s.state === "failed" ? "error" : "warn"}>{s.message}</Note>}
      <div class="row rec-session__actions">
        {tickedSongs.length > 0 ? (
          <>
            <button type="button" class="button button--primary button--small rec-session__make-ticked" disabled={busy} onClick={() => onMake(tickedSongs)}>
              Make karaoke songs from the ticked songs ({tickedSongs.length})
            </button>
            <button type="button" class="button button--small rec-session__untick" onClick={() => setPicked(new Set())}>
              Untick all
            </button>
          </>
        ) : (
          <>
            {studioOk && complete.length > 0 && (
              <button type="button" class="button button--primary button--small rec-session__make-all" disabled={busy} onClick={() => void makeAll()}>
                Make karaoke songs from all complete songs ({complete.length})
              </button>
            )}
            {studioOk && rows.filter((r) => pickable(r) && (showDone || !isDone(r))).length > 1 && <span class="rec-session__pick-hint">or tick just the songs you want</span>}
          </>
        )}
        {canSplit && (
          <button type="button" class="button button--small" disabled={busy} onClick={() => void splitAgain()}>
            Split again
          </button>
        )}
        {canDelete && getApiSync().recorderSessionDelete && (
          <button type="button" class="button button--small rec-session__delete" disabled={busy} onClick={() => setAsking(true)}>
            Delete recording{size}
          </button>
        )}
      </div>
      {finished && canDelete && (
        <Note>
          <strong>Safe to delete:</strong> every song from this recording is already a karaoke song in your Library (or hidden). Deleting the recording frees {s.bytes ? formatBytes(s.bytes) : "its space"}; your karaoke songs, their guide vocals and practice
          history stay.
        </Note>
      )}
      {asking && (
        <ConfirmDialog skin={skin} title={`Delete the recording of ${s.created}?`} confirmLabel="Delete the recording" onConfirm={remove} onCancel={() => setAsking(false)}>
          <p>
            This deletes only the recorded audio: {s.songs.length === 1 ? "its song file" : `its ${s.songs.length} song files`}
            {s.excluded.length > 0 ? " and the parts not used as songs" : ""}
            {s.bytes ? `, ${formatBytes(s.bytes)}` : ""}. It cannot be undone.
          </p>
          <p>Karaoke songs are separate files in your Library with their own copy of the music and the singer's voice, so deleting a recording never removes a karaoke song and the guide vocals keep working.</p>
          {notMade > 0 && (
            <p>
              <strong>
                {notMade} song{notMade === 1 ? " has" : "s have"} not been made into a karaoke song yet
              </strong>
              : after deleting, {notMade === 1 ? "it" : "they"} can no longer be made.
            </p>
          )}
        </ConfirmDialog>
      )}
      {shown.length > 0 && (
        <ul class="rec-session__songs">
          {shown.map((r) => (
            <SongRow
              key={r.song.path}
              row={r}
              studioOk={studioOk}
              onMake={onMake}
              onHide={onHide}
              pick={pickable(r) ? { ticked: picked.has(r.song.path), toggle: () => togglePick(r.song.path) } : undefined}
            />
          ))}
        </ul>
      )}
      {s.excluded.length > 0 && (
        <details class="rec-session__excluded">
          <summary>
            {s.excluded.length} part{s.excluded.length === 1 ? "" : "s"} not used as songs (kept in the “_excluded” folder)
          </summary>
          <ul>
            {s.excluded.map((p) => (
              <li key={p.path} class="rec-session__part">
                <span>
                  {p.reason} · {formatTime(p.duration_s)}
                </span>
                <PreviewButton path={p.path} label={p.name} />
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}

// ---------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------

export function Recorder({ skin = false }: { skin?: boolean }) {
  const [making, setMaking] = useState<RecordedSong[] | null>(null);
  const info = useApp((s) => s.info);
  const status = useApp((s) => s.recorder);
  const recordings = useApp((s) => s.recordings);
  const players = useApp((s) => s.players);
  const sessions = useApp((s) => s.recordingSessions);
  const library = useApp((s) => s.library?.songs) ?? [];
  const jobs = useApp((s) => s.studio?.queue) ?? [];
  const [hidden, setHidden] = useState<Set<string>>(rememberedHidden);
  const [showDone, setShowDone] = useState(() => remembered("showFinished", "0") === "1");
  const [clearing, setClearing] = useState(false);
  const studioOk = useApp((s) => s.info?.capabilities.studio.available ?? false);
  const [busy, setBusy] = useState(false);
  const [playerId, setPlayerId] = useState("");
  const [idleS, setIdleS] = useState(() => remembered("idle", "30"));
  const [maxSongs, setMaxSongs] = useState(() => remembered("maxSongs", ""));
  const [pauseOnStop, setPauseOnStop] = useState(() => remembered("pause", "1") === "1");
  // D-294, D-295: make the session's songs into karaoke songs by themselves: while it still
  // records (each song about a minute after it ends), or once it is split.
  const [autoMake, setAutoMake] = useState(() => remembered("autoMake", "1") === "1");
  const [autoLive, setAutoLive] = useState(() => remembered("autoMakeLive", "1") === "1");
  const autoId = useId("rec-auto");
  const autoLiveId = useId("rec-auto-live");
  const lyricsRun = useApp((s) => s.lyricsRun);
  const idleId = useId("rec-idle");
  const maxId = useId("rec-max");
  const playerSelId = useId("rec-player");
  const pauseId = useId("rec-pause");
  const recording = status?.state === "recording" || status?.state === "starting";
  const mode = recording ? (status?.mode ?? "plain") : "plain";
  const windows = info?.platform === "windows";
  const playerLink = windows && !!getApiSync().recorderMediaSessions;

  // Which players are open changes while the screen is up: ask every few seconds.
  useEffect(() => {
    if (!playerLink) return;
    void refreshPlayers();
    void refreshRecordingSessions();
    const h = setInterval(() => void refreshPlayers(), 2500);
    return () => clearInterval(h);
  }, [playerLink]);

  const list = players?.available ? players.players : [];
  const chosen = list.find((p) => p.id === playerId) ?? list.find((p) => p.id === suggestedPlayer(list)) ?? null;

  if (!info) return null;
  const cap = info.capabilities.recorder;
  const mac = info.platform === "macos";
  const needsPermission = mac && (cap.permission === "not_determined" || cap.permission === "denied");

  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
      store.set({ recorder: await getApiSync().recorderStatus() });
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const stop = () =>
    run(async () => {
      const api = getApiSync();
      if (mode === "session" && api.recorderSessionStop) {
        const s = await api.recorderSessionStop(pauseOnStop);
        toast(`Stopped after ${formatTime(status?.elapsed_s ?? 0)}. Splitting ${s.created} into songs…`);
        await refreshRecordingSessions();
        return;
      }
      const rec = await api.recorderStop(mode === "record_and_play" && pauseOnStop);
      toast(`Saved ${rec.name} (${formatTime(rec.duration_s)}).`);
      if (rec.note) toast(rec.note, "error");
      await refreshRecordings();
    });

  const startPlain = () => run(() => getApiSync().recorderStart());

  const startRecordAndPlay = () =>
    run(async () => {
      if (!chosen) return;
      const st = await getApiSync().recorderRecordAndPlay!(chosen.id);
      if (st.note) toast(st.note, "error");
    });

  const startSession = () =>
    run(async () => {
      if (!chosen) return;
      const idle = Math.max(0, Math.min(3600, Number(idleS) || 0));
      const max = Math.floor(Number(maxSongs));
      const st = await getApiSync().recorderSessionStart!({
        player_id: chosen.id,
        auto_stop_idle_s: idle,
        max_songs: max > 0 ? max : null,
        start_player: true,
        pause_player_at_end: pauseOnStop,
        split_while_recording: autoMake && autoLive && studioOk,
      });
      if (st.note) toast(st.note, "error");
      await refreshRecordingSessions();
      if (autoMake && studioOk) {
        const folder = st.session?.folder ?? store.get().recordingSessions.find((x) => x.state === "recording")?.folder;
        if (folder) markAutoMake(folder, autoLive);
      }
    });

  const live = status?.session ?? null;
  // Finished songs (D-281).
  const hide = (s: RecordingSession, song: RecordedSong, on: boolean) =>
    setHidden((h) => {
      const next = new Set(h);
      if (on) next.add(hideKey(s, song));
      else next.delete(hideKey(s, song));
      remember("hidden", JSON.stringify([...next]));
      return next;
    });
  const views = sessions.map((s) => {
    const skipped = new Set(noLyricsSongs(s.folder));
    const rows: RowState[] = s.songs.map((song) => ({ song, made: madeFrom(song, library), queued: inStudio(song, jobs), hidden: hidden.has(hideKey(s, song)), noLyrics: skipped.has(song.name) }));
    const settled = s.state === "split" || s.state === "kept_master";
    return { s, rows, finished: settled && rows.length > 0 && rows.every(isDone) };
  });
  const doneSongs = views.reduce((n, v) => n + v.rows.filter(isDone).length, 0);
  const active = showDone ? views : views.filter((v) => !v.finished);
  const finished = showDone ? [] : views.filter((v) => v.finished);
  const finishedBytes = finished.reduce((n, v) => n + (v.s.bytes ?? 0), 0);
  const clearFinished = async () => {
    try {
      await getApiSync().recorderPreviewStop?.();
      for (const v of finished) await getApiSync().recorderSessionDelete?.(v.s.folder);
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      setClearing(false);
      await refreshRecordingSessions();
    }
  };

  return (
    <div class="recorder">
      <Section title="Recorder">
        <p class="hint">
          Records everything this computer is playing, losslessly. It captures the system mix exactly as the output device receives it, so the quality ceiling is that device's format, shown below.
          Saved to <code>{info.paths.recordings}</code>.
        </p>
        <p class="hint recorder__honesty">
          {mac
            ? "On a Mac, the format shown is the one macOS's capture service (ScreenCaptureKit) delivers; set the output to 48,000 Hz in Audio MIDI Setup to avoid a sample-rate conversion."
            : "The mix is captured after Windows' own processing, so sound-driver effects such as “Audio enhancements” are in the recording: for an exact copy, turn them off for the output device (Settings → System → Sound → your speakers or headphones)."}
        </p>
        {!cap.available && <Note kind="warn">The recorder is not available on this computer: {cap.reason ?? "no reason was given."}</Note>}
        {cap.available && needsPermission && <MacPermission permission={cap.permission as "denied" | "not_determined"} />}
        {cap.available && !needsPermission && (
          <>
            {playerLink && (
              <div class="recorder__player">
                {!recording && players && !players.available && <Note kind="warn">The music player cannot be started from here: {players.reason ?? "Windows did not say why."}</Note>}
                {!recording && players?.available && list.length === 0 && (
                  <Note kind="info">
                    No music player is open. Open your player and start a song once (Windows lists a player only after it has played something), or use <strong>Record</strong> and press play yourself.
                  </Note>
                )}
                {!recording && list.length > 0 && (
                  <div class="field field--select recorder__player-choice">
                    <label for={playerSelId} class="field__label">
                      Music player
                    </label>
                    <select id={playerSelId} value={chosen?.id ?? ""} onChange={(e) => setPlayerId((e.currentTarget as HTMLSelectElement).value)}>
                      {list.map((p) => (
                        <option key={p.id} value={p.id}>
                          {playerLabel(p)}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            )}
            <div class="recorder__main">
              <button
                type="button"
                class={`recorder__button${recording ? " recorder__button--on" : ""}`}
                aria-pressed={recording}
                aria-label={recording ? "Stop recording" : "Start recording"}
                disabled={busy || status?.state === "stopping"}
                onClick={() => void (recording ? stop() : startPlain())}
              >
                <span class="recorder__button-dot" aria-hidden="true" />
                <span>{recording ? "Stop" : "Record"}</span>
              </button>
              <div class="recorder__readout">
                <p class="recorder__elapsed" aria-live="off">
                  {formatTime(status?.elapsed_s ?? 0)}
                </p>
                {recording && mode !== "plain" && status?.player && (
                  <div class="recorder__live" aria-live="polite">
                    {mode === "record_and_play" && (
                      <p>
                        Recording, and <strong>{status.player.app_name}</strong> was told to play.
                      </p>
                    )}
                    {mode === "session" && live && (
                      <>
                        <p>
                          Recording songs separately from <strong>{status.player.app_name}</strong>: song <strong class="recorder__song-count">{live.songs}</strong>
                          {live.max_songs ? ` of ${live.max_songs}` : ""}
                          {live.current ? (
                            <>
                              {" "}
                              — <span class="recorder__current">{[live.current.artist, live.current.title].filter((x) => x.trim()).join(" – ") || "untitled"}</span>
                            </>
                          ) : null}
                          .
                        </p>
                        {live.auto_stop_in_s !== null && (
                          <p class="hint">
                            The player is {live.playback}; recording stops by itself in {Math.ceil(live.auto_stop_in_s)} s unless it plays again.
                          </p>
                        )}
                      </>
                    )}
                  </div>
                )}
                {status?.note && <Note kind="warn">{status.note}</Note>}
                {status && status.peak_db.length > 0 && <Meter status={status} />}
                {status?.format ? (
                  <p class="recorder__format">
                    Capturing <strong>{formatRate(status.format.sample_rate)}</strong>, {status.format.channels} channel{status.format.channels === 1 ? "" : "s"}, {formatSampleFormat(status.format.sample_format)}. {status.format.note}
                  </p>
                ) : (
                  <p class="recorder__format">The capture format is shown once recording starts (it is whatever the output device uses).</p>
                )}
                {status?.clipped && (
                  <Note kind="warn">
                    <span class="recorder__clip">Clipping:</span> the sound reached full scale while recording. Turn the playing app or the system volume down a little and record again.
                  </Note>
                )}
                {status && status.dropped_s > 0 && <Note kind="warn">{status.dropped_s.toFixed(2)} s went missing during capture and were filled with silence to keep the timing right.</Note>}
                {status?.error && <Note kind="error">{status.error}</Note>}
              </div>
            </div>
            {playerLink && (
              <div class="recorder__modes">
                {!recording && (
                  <div class="row">
                    <button type="button" class="button recorder__mode-button" disabled={busy || !chosen} onClick={() => void startRecordAndPlay()}>
                      Record &amp; play
                    </button>
                    <button type="button" class="button recorder__mode-button" disabled={busy || !chosen} onClick={() => void startSession()}>
                      Record songs separately
                    </button>
                  </div>
                )}
                {!recording && (
                  <div class="recorder__options">
                    <div class="field">
                      <label for={idleId} class="field__label">
                        Songs separately: stop by itself when the player is paused for (seconds, 0 = never)
                      </label>
                      <input
                        id={idleId}
                        type="number"
                        min={0}
                        max={3600}
                        step={5}
                        value={idleS}
                        onInput={(e) => {
                          const v = (e.currentTarget as HTMLInputElement).value;
                          setIdleS(v);
                          remember("idle", v);
                        }}
                      />
                    </div>
                    <div class="field">
                      <label for={maxId} class="field__label">
                        Stop after this many songs (empty = no limit)
                      </label>
                      <input
                        id={maxId}
                        type="number"
                        min={1}
                        max={999}
                        step={1}
                        value={maxSongs}
                        onInput={(e) => {
                          const v = (e.currentTarget as HTMLInputElement).value;
                          setMaxSongs(v);
                          remember("maxSongs", v);
                        }}
                      />
                    </div>
                    {studioOk && (
                      <div class="field field--toggle recorder__auto-make">
                        <input
                          id={autoId}
                          type="checkbox"
                          checked={autoMake}
                          onChange={(e) => {
                            const v = (e.currentTarget as HTMLInputElement).checked;
                            setAutoMake(v);
                            remember("autoMake", v ? "1" : "0");
                          }}
                        />
                        <label for={autoId} class="field__label">
                          Songs separately: find each song's lyrics online and send it to the Studio (songs with no lyrics online are skipped)
                        </label>
                      </div>
                    )}
                    {studioOk && autoMake && (
                      <div class="field field--toggle recorder__auto-live">
                        <input
                          id={autoLiveId}
                          type="checkbox"
                          checked={autoLive}
                          onChange={(e) => {
                            const v = (e.currentTarget as HTMLInputElement).checked;
                            setAutoLive(v);
                            remember("autoMakeLive", v ? "1" : "0");
                          }}
                        />
                        <label for={autoLiveId} class="field__label">
                          …while still recording: each song about a minute after it ends, so the Studio makes songs during the recording (otherwise all of them when the recording ends)
                        </label>
                      </div>
                    )}
                  </div>
                )}
                <div class="field field--toggle">
                  <input
                    id={pauseId}
                    type="checkbox"
                    checked={pauseOnStop}
                    onChange={(e) => {
                      const v = (e.currentTarget as HTMLInputElement).checked;
                      setPauseOnStop(v);
                      remember("pause", v ? "1" : "0");
                    }}
                  />
                  <label for={pauseId} class="field__label">
                    Pause the player when the recording stops
                  </label>
                </div>
                <ul class="hint recorder__player-notes">
                  <li>
                    <strong>Record &amp; play</strong> starts the recording first and then tells the player to play, so the start of the song is never missed. <strong>Record songs separately</strong> keeps
                    recording while the player goes from song to song, then cuts the recording into one file per song (in the quiet between songs), named after what the player shows.
                  </li>
                  <li>The recording is the computer's sound as Windows mixes it, so the player's volume and the Windows volume are in it: set them where you want them before you start, and keep other sounds quiet.</li>
                  <li>For clean cuts between songs, switch off the player's crossfade and automix. Without a quiet gap a song is cut where the player says it changed, and is marked “check the start/end”.</li>
                  <li>Advertisements are kept out of the song list (they go to an “_excluded” folder). A song you skip, or one the player was already part-way into when you started, is marked partial.</li>
                  <li>This works on Windows only. Many streaming services' terms do not allow recording their streams: record only what you may, for your own use.</li>
                </ul>
              </div>
            )}
            {!windows && (
              <p class="hint recorder__player-notes">Starting the music player from here and recording songs separately work on Windows only for now: start the song in your player, then press Record.</p>
            )}
          </>
        )}
      </Section>

      {making && <MakeSongsDialog songs={making} skin={skin} onClose={() => setMaking(null)} />}
      {playerLink && (
        <Section title="Songs recorded separately" class="rec-sessions">
          {sessions.length === 0 && <p>None yet. Press “Record songs separately”, play an album or a playlist, and the songs appear here, one file each.</p>}
          {lyricsRun && (
            <p class="note rec-automake" role="status">
              Finding lyrics online and sending songs to the Studio: {lyricsRun.done} of {lyricsRun.total} looked up · {lyricsRun.queued} sent · {lyricsRun.skipped} skipped
            </p>
          )}
          {doneSongs > 0 && (
            <div class="row rec-sessions__toolbar">
              <span class="rec-sessions__done">
                {doneSongs} song{doneSongs === 1 ? "" : "s"} made into karaoke songs or hidden
              </span>
              <button
                type="button"
                class="button button--small rec-sessions__show-done"
                aria-pressed={showDone}
                onClick={() => {
                  setShowDone(!showDone);
                  remember("showFinished", showDone ? "0" : "1");
                }}
              >
                {showDone ? "Hide finished songs" : `Show finished songs (${doneSongs})`}
              </button>
            </div>
          )}
          <ul class="rec-sessions__list">
            {active.map((v) => (
              <SessionItem
                key={v.s.folder}
                s={v.s}
                rows={v.rows}
                showDone={showDone}
                finished={v.finished}
                studioOk={studioOk}
                skin={skin}
                onMake={setMaking}
                onHide={(song, on) => hide(v.s, song, on)}
              />
            ))}
          </ul>
          {finished.length > 0 && (
            <details class="rec-sessions__finished">
              <summary>
                Finished sessions ({finished.length}): every song made into a karaoke song or hidden · safe to delete
                {finishedBytes > 0 ? `, ${formatBytes(finishedBytes)}` : ""}
              </summary>
              {getApiSync().recorderSessionDelete && (
                <div class="row rec-sessions__clear">
                  <button type="button" class="button button--small rec-sessions__delete-finished" onClick={() => setClearing(true)}>
                    Delete all finished recordings{finishedBytes > 0 ? ` (${formatBytes(finishedBytes)})` : ""}
                  </button>
                </div>
              )}
              <ul class="rec-sessions__list">
                {finished.map((v) => (
                  <SessionItem key={v.s.folder} s={v.s} rows={v.rows} showDone finished studioOk={studioOk} skin={skin} onMake={setMaking} onHide={(song, on) => hide(v.s, song, on)} />
                ))}
              </ul>
            </details>
          )}
          {clearing && (
            <ConfirmDialog
              skin={skin}
              title={`Delete ${finished.length} finished recording${finished.length === 1 ? "" : "s"}?`}
              confirmLabel="Delete the recordings"
              onConfirm={clearFinished}
              onCancel={() => setClearing(false)}
            >
              <p>
                Every song in {finished.length === 1 ? "it" : "them"} is already a karaoke song in your Library (or hidden). This deletes only the recorded audio
                {finishedBytes > 0 ? `, freeing ${formatBytes(finishedBytes)}` : ""}. It cannot be undone.
              </p>
              <p>Karaoke songs are separate files in your Library with their own copy of the music and the singer's voice, so deleting a recording never removes a karaoke song and the guide vocals keep working.</p>
            </ConfirmDialog>
          )}
        </Section>
      )}

      <Section title="Recordings" class="recordings">
        {recordings.length === 0 && <p>No recordings yet.</p>}
        <ul class="recordings__list">
          {recordings.map((r) => (
            <RecordingItem
              key={r.path}
              r={r}
              made={library.some((x) => !x.error && x.source != null && x.source.file_name === r.name && Math.abs(x.source.seconds - r.duration_s) <= SAME_LENGTH_S)}
              studioOk={studioOk}
              skin={skin}
              onMake={() => addToStudio([r.path])}
            />
          ))}
        </ul>
      </Section>
    </div>
  );
}
