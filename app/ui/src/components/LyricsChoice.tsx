// SPDX-License-Identifier: GPL-3.0-or-later
// Lyrics for a song about to be made (owner, 2026-11-22): find them automatically, or paste
// or type them, and the Studio lines the given words up with the singing (STUDIO_PROTOCOL 7,
// lyrics mode "text"). Used by the Recorder's "Make a karaoke song" dialog and by songs
// waiting in the Studio queue. Class hooks: .lyrics-choice, .lyrics-choice__text.
import { useState } from "preact/hooks";
import { errorMessage } from "../api/client";
import { getApiSync } from "../state/app";
import { useId } from "./common";

export interface LyricsPick {
  mode: "auto" | "text";
  text: string;
  /** Line times that came with lyrics found online (D-296): they guide the Studio's
   *  timing and are matched to the text by its words, so the text can still be edited. */
  lrc?: string | null;
}

export const AUTO_LYRICS: LyricsPick = { mode: "auto", text: "" };

/** The request's `lyrics` for a pick (pasted text that is blank counts as automatic). */
export function lyricsRequest(p: LyricsPick): { mode: "auto" | "text"; text: string | null; lrc: string | null } {
  return p.mode === "text" && p.text.trim() ? { mode: "text", text: p.text, lrc: p.lrc ?? null } : { mode: "auto", text: null, lrc: null };
}

/** What to search the web for (D-286): the song's artist, title and length. */
export interface LyricsSearch {
  artist: string;
  title: string;
  duration_s: number | null;
}

/** Synced lyrics as plain text: one line per timed line, the time tags removed. */
export function lrcToText(lrc: string): string {
  return lrc
    .split(/\r?\n/)
    .map((l) => l.replace(/\[[^\]]*\]/g, "").trim())
    .filter((l) => l)
    .join("\n");
}

/** Lyrics found online for a song (D-294): the text, the service it came from and, when
 *  the service has them, the same lyrics with a time for every line (D-296). */
export interface FoundLyrics {
  text: string;
  lrc: string | null;
  service: string;
}

/** Looks a song up online (LRCLIB, through the Studio): its first result with words, as
 *  plain text, or null when nothing was found. Throws when the lookup itself fails. */
export async function findLyricsOnline(search: LyricsSearch): Promise<FoundLyrics | null> {
  if (!search.title.trim()) return null;
  const r = await getApiSync().studioLyricsLookup({ artist: search.artist, title: search.title, album: null, duration_s: search.duration_s });
  const hit = r.results.find((x) => (x.plain ?? "").trim() || (x.synced_lrc ?? "").trim());
  if (!hit) return null;
  const timed = [hit, ...r.results].find((x) => (x.synced_lrc ?? "").trim());
  return { text: (hit.plain ?? "").trim() || lrcToText(hit.synced_lrc ?? ""), lrc: timed?.synced_lrc ?? null, service: hit.service };
}

export const NOT_FOUND_TEXT = "Nothing found online for this title and artist: paste the lyrics instead, or let them be found automatically.";

export function LyricsChoice({
  value,
  onChange,
  label,
  search,
  note,
}: {
  value: LyricsPick;
  onChange: (v: LyricsPick) => void;
  label: string;
  search?: LyricsSearch;
  /** A result shown from outside (D-294: "Find lyrics online for all"). */
  note?: string | null;
}) {
  const id = useId("lyrics");
  const [found, setFound] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const canSearch = !!search && search.title.trim() !== "";
  const searchWeb = async () => {
    if (!search) return;
    setSearching(true);
    setFound(null);
    try {
      const hit = await findLyricsOnline(search);
      if (!hit) {
        setFound(NOT_FOUND_TEXT);
        return;
      }
      onChange({ mode: "text", text: hit.text, lrc: hit.lrc });
      setFound(`Found on ${hit.service}. Check them below; they are lined up with the singing.`);
    } catch (err) {
      setFound(errorMessage(err));
    } finally {
      setSearching(false);
    }
  };
  return (
    <fieldset class="lyrics-choice">
      <legend>{label}</legend>
      <label class="radio">
        <input type="radio" name={id} checked={value.mode === "auto"} onChange={() => onChange({ ...value, mode: "auto" })} /> Find the lyrics automatically
      </label>
      <label class="radio">
        <input type="radio" name={id} checked={value.mode === "text"} onChange={() => onChange({ ...value, mode: "text" })} /> I'll paste or type the lyrics
      </label>
      {canSearch && (
        <button type="button" class="button button--small lyrics-choice__search" disabled={searching} onClick={() => void searchWeb()}>
          {searching ? "Searching…" : "Search the web for the lyrics"}
        </button>
      )}
      {(found ?? note) && <p class="hint lyrics-choice__found">{found ?? note}</p>}
      {value.mode === "text" && (
        <textarea
          class="lyrics-choice__text"
          aria-label={`Lyrics for ${label}, one sung line per line`}
          rows={7}
          value={value.text}
          placeholder="Paste or type the lyrics, one sung line per line. They are lined up with the singing."
          onInput={(e) => onChange({ ...value, mode: "text", text: (e.currentTarget as HTMLTextAreaElement).value })}
        />
      )}
      {value.mode === "text" && (
        <p class="hint">Paste them as they are: labels such as [Verse 1], [Chorus] or (Bridge), and blank lines, are ignored. A label that names the singers, such as [Verse 2: Name], also tells the app who sings that part.</p>
      )}
    </fieldset>
  );
}
