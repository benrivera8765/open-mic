// SPDX-License-Identifier: GPL-3.0-or-later
// Studio panel (WORKING ORDER 4.1, STUDIO_PROTOCOL): drag-and-drop or pick files,
// inspect each one so the title, artist, album and cover picture can be corrected (the
// cover replaced by a JPEG / PNG or removed: `metadata.cover_path`), choose where the lyrics
// come from (paste, .lrc, automatic, none, or an online lookup the user asks for),
// pick the quality preset, then queue it. The queue shows every stage, and a file
// that fails shows its own error without stopping the others.
// Where the Studio cannot run, the panel says why in plain words.
// Class hooks: .studio, .studio__drop, .studio__drop--over, .studio__item,
// .studio__cover, .studio__cover-img, .studio__queue, .studio__job, .studio__job--failed, .studio__job--done,
// .studio__stages, .studio__stage, .studio__stage--done, .studio__stage--current.
import { useEffect, useState } from "preact/hooks";
import type { InspectResult, LookupResult, StudioJob, StudioLyricsMode, StudioModelsStatus, StudioPreset } from "../api/types";
import { STUDIO_STAGES } from "../api/types";
import { errorMessage } from "../api/client";
import { formatBytes, formatRate, formatTime } from "../lib/format";
import { addToStudio, buildGuide, getApiSync, loadSong, refreshStudio, removeFromStudio, toast, useApp } from "../state/app";
import { Note, Progress, Section, Select } from "./common";

// What each preset does, in the measured terms of docs/benchmarks/separation.md (ccMixter
// lead/backing set, 18 mixes): lead singer left in the karaoke mix -15.9 dB with "full"
// against -14.8 dB with "clean" (lower is less voice); "full" loses about 0.6-1 dB at
// 4-16 kHz against the true karaoke mix (the vocal estimate carries some cymbal energy),
// "clean" 0.3-0.6 dB less than that, and "clean" widens the stereo image (side-to-mid
// +0.38 dB on average, up to +3.1 dB). "permissive" was not measured against these, so
// "full" is compared with "clean" only (D-215).
// Licences: MODELS.md; studio/jukeoke_studio/presets.py PRESET_INFO says the same.
export const PRESETS: { value: StudioPreset; label: string; hint: string }[] = [
  {
    value: "full",
    label: "Full (recommended)",
    hint: "Subtracts the lead singer from the original recording, so the band is not rebuilt, though a little cymbal brightness can go with the voice. Leaves less of the singer than Clean (a faint trace can remain); backing vocals are kept. Licences GPL-3.0 and Apache-2.0: commercial use allowed.",
  },
  {
    value: "clean",
    label: "Clean",
    hint: "A model rebuilds the music without the singing. Leaves slightly more of the singer than Full, keeps cymbals a little brighter, and can make the sound wider than the recording; backing vocals are kept. One model has no published licence: commercial use unclear.",
  },
  {
    value: "permissive",
    label: "Permissive licences only",
    hint: "Only MIT and Apache-2.0 models. None of them can tell the lead singer from the backing singers, so every voice is removed: backing vocals and harmonies are missing. Commercial use allowed.",
  },
];

const STAGE_LABELS: Record<string, string> = { decode: "Read", separate: "Separate", lyrics: "Lyrics", align: "Align", analyse: "Key & tempo", write: "Save", guide: "Practice data" };

const LANGUAGES = [
  { value: "en", label: "English" },
  { value: "fr", label: "French" },
  { value: "de", label: "German" },
  { value: "es", label: "Spanish" },
  { value: "it", label: "Italian" },
  { value: "pt", label: "Portuguese" },
  { value: "nl", label: "Dutch" },
];

/**
 * The core and the Studio end every reason with "Songs are created on a stronger computer
 * and can be played anywhere." so each reason stands on its own (Settings, logs). The panel
 * says it once, in bold, above the list: drop it from the reasons and drop repeats (D-174).
 */
const TAGLINE = /\s*Songs are created on a stronger computer and (?:can be )?played anywhere\.?/gi;
export function reasonsForPanel(reasons: string[]): string[] {
  const out: string[] = [];
  for (const r of reasons) {
    const s = r.replace(TAGLINE, "").trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function Unavailable({ reasons }: { reasons: string[] }) {
  const shown = reasonsForPanel(reasons);
  return (
    <Section title="Studio" class="studio studio--unavailable">
      <p>
        <strong>Songs are created on a stronger computer and can be played anywhere.</strong> The Studio turns an ordinary song into a karaoke song; it needs a Windows computer with an NVIDIA
        graphics card. Everything else (playing, changing the key, fixing lyrics timing, recording) works here.
      </p>
      {shown.length > 0 && (
        <ul class="studio__reasons">
          {shown.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** "licence: GPL-3.0; commercial use allowed", "licence: none published; commercial use unclear". */
export function licenceWords(m: { licence: string; commercial: string }): string {
  const licence = !m.licence || /^none/i.test(m.licence) ? "none published" : m.licence;
  const use = m.commercial === "yes" ? "commercial use allowed" : m.commercial === "no" ? "non-commercial use only" : "commercial use unclear";
  return `licence: ${licence}; ${use}`;
}

/** Every notice re-reads its status after any download (two forms can share models). */
const modelsChanged = new Set<() => void>();

/**
 * The models of one quality preset (the one chosen in the form; STUDIO_PROTOCOL 4): shown
 * only when some are missing from this drive. It names each missing model with its size
 * and licence, and downloads them only when the user presses the button: nothing is
 * downloaded silently, and a song whose models are missing fails with "models missing".
 */
export function ModelsNotice({ preset }: { preset: StudioPreset }) {
  const [status, setStatus] = useState<StudioModelsStatus | null>(null);
  const [progress, setProgress] = useState<{ name: string; done: number; total: number } | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [seq, setSeq] = useState(0);
  useEffect(() => {
    const bump = () => setSeq((n) => n + 1);
    modelsChanged.add(bump);
    return () => void modelsChanged.delete(bump);
  }, []);
  useEffect(() => {
    let cancelled = false;
    setStatus(null);
    getApiSync()
      .studioModelsStatus(preset)
      .then((r) => !cancelled && setStatus(r))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [preset, seq]);
  useEffect(() => {
    if (!downloading) return;
    return getApiSync().on("studio://models", (e) => setProgress({ name: e.name, done: e.done_bytes, total: e.total_bytes }));
  }, [downloading]);
  const missing = status?.models.filter((m) => !m.present) ?? [];
  if (!status || missing.length === 0) return null;
  const bytes = missing.reduce((a, m) => a + m.size_bytes, 0);
  const presetName = PRESETS.find((p) => p.value === preset)?.label.replace(/ \(recommended\)$/, "") ?? preset;
  const download = async () => {
    setDownloading(true);
    setProgress(null);
    try {
      await getApiSync().studioModelsDownload(preset);
      toast(`Models for the ${presetName} preset downloaded and checked.`);
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setDownloading(false);
      setProgress(null);
      for (const f of modelsChanged) f();
      void refreshStudio();
    }
  };
  return (
    <div class="note note--warn studio__models-notice" data-preset={preset}>
      <p>
        {missing.length === 1 ? "One model" : `${missing.length} models`} for the <strong>{presetName}</strong> preset {missing.length === 1 ? "is" : "are"} not on this drive yet: {formatBytes(bytes)} to download, once. Nothing is downloaded until you press the button.
      </p>
      <ul class="studio__models">
        {missing.map((m) => (
          <li key={m.file}>
            {m.title ?? m.name}, {formatBytes(m.size_bytes)}
            {m.needed_for ? ` (needed for ${m.needed_for})` : ""}: {licenceWords(m)}
          </li>
        ))}
      </ul>
      {downloading ? (
        <Progress value={progress && progress.total ? progress.done / progress.total : 0} label={progress ? `Downloading ${progress.name}` : "Starting the download"} />
      ) : (
        <button type="button" class="button button--small" onClick={() => void download()}>
          Download {formatBytes(bytes)}
        </button>
      )}
    </div>
  );
}

const COVER_PREVIEW_PX = 192;

/**
 * The cover in the form (WORKING ORDER 4.1 step 1): the one read from the file, or the
 * picture the user chose instead, or none. `choice` undefined = the file's own cover
 * (nothing is sent), a path = that picture, null = removed (STUDIO_PROTOCOL 7
 * `metadata.cover_path`).
 */
function CoverField({ id, fromFile, choice, onChoice }: { id: string; fromFile: string | null; choice: string | null | undefined; onChoice: (c: string | null | undefined) => void }) {
  const api = getApiSync();
  const shown = choice === undefined ? fromFile : choice;
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    setUrl(null);
    if (!shown || !api.studioCoverPreview) return;
    let cancelled = false;
    api
      .studioCoverPreview(shown, COVER_PREVIEW_PX)
      .then((r) => !cancelled && setUrl(r.data_url))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [shown]);
  const pick = async () => {
    try {
      const p = await api.pickCoverImage!();
      if (!p) return;
      await api.studioCoverPreview?.(p, COVER_PREVIEW_PX); // refuses anything but JPEG / PNG
      onChoice(p);
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  };
  const label = choice === undefined ? (fromFile ? "From the file" : "The file has no cover") : choice === null ? "No cover" : `Your picture: ${choice.split(/[\\/]/).pop()}`;
  return (
    <>
      <span id={id}>Cover</span>
      <div class="studio__cover row" role="group" aria-labelledby={id}>
        {shown && url ? (
          <img class="studio__cover-img" src={url} alt="Cover picture" width={96} height={96} style={{ objectFit: "cover", borderRadius: "var(--radius)" }} />
        ) : null}
        <span class="hint">{label}</span>
        {api.pickCoverImage && (
          <button type="button" class="button button--small" onClick={() => void pick()}>
            {shown ? "Replace cover…" : "Choose a cover picture…"}
          </button>
        )}
        {shown && (
          <button type="button" class="button button--small" onClick={() => onChoice(null)}>
            Remove cover
          </button>
        )}
        {choice !== undefined && fromFile && (
          <button type="button" class="button button--small" onClick={() => onChoice(undefined)}>
            Use the file's cover
          </button>
        )}
      </div>
    </>
  );
}

/** One file waiting to be queued: inspect, correct, choose lyrics and preset, submit. */
function ImportItem({ path }: { path: string }) {
  const studioOnline = useApp((s) => s.info?.capabilities.studio.available ?? false);
  const [insp, setInsp] = useState<InspectResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [artist, setArtist] = useState("");
  const [album, setAlbum] = useState("");
  const [cover, setCover] = useState<string | null | undefined>(undefined);
  const [mode, setMode] = useState<StudioLyricsMode>("auto");
  const [text, setText] = useState("");
  const [lrc, setLrc] = useState("");
  // Where the text / LRC came from (STUDIO_PROTOCOL 7 `lyrics.source`): "online:<service>"
  // after "Use timed lyrics" / "Use text" on a lookup result; null means the Studio's
  // default (`user_text` for pasted text, `lrc` for a chosen file). Choosing another mode
  // or another file resets it, so a song is never labelled with a source it did not use.
  const [lyricsSource, setLyricsSource] = useState<string | null>(null);
  const [preset, setPreset] = useState<StudioPreset>("full");
  const [language, setLanguage] = useState("en");
  const [lookup, setLookup] = useState<LookupResult[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const name = path.split(/[\\/]/).pop() ?? path;

  useEffect(() => {
    let cancelled = false;
    getApiSync()
      .studioInspect(path)
      .then((r) => {
        if (cancelled) return;
        setInsp(r);
        setTitle(r.title ?? name.replace(/\.[^.]+$/, ""));
        setArtist(r.artist ?? "");
        setAlbum(r.album ?? "");
      })
      .catch((e) => !cancelled && setErr(errorMessage(e)));
    return () => {
      cancelled = true;
    };
  }, [path]);

  const doLookup = async () => {
    setBusy("Looking up lyrics online…");
    try {
      const r = await getApiSync().studioLyricsLookup({ artist, title, album: album || null, duration_s: insp?.duration_seconds ?? null });
      setLookup(r.results);
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(null);
    }
  };

  const submit = async () => {
    setBusy("Adding to the queue…");
    try {
      await getApiSync().studioSubmit({
        input: path,
        preset,
        language,
        metadata: { title: title.trim(), artist: artist.trim(), album: album.trim() || null, ...(cover !== undefined ? { cover_path: cover } : {}) },
        lyrics: {
          mode,
          text: mode === "text" ? text : null,
          lrc: mode === "lrc" ? lrc : null,
          source: mode === "text" || mode === "lrc" ? lyricsSource : null,
        },
      });
      removeFromStudio(path);
      void refreshStudio();
    } catch (e) {
      toast(`${name}: ${errorMessage(e)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  if (err) {
    return (
      <li class="studio__item studio__item--failed">
        <strong>{name}</strong>
        <Note kind="error">{err}</Note>
        <button type="button" class="button button--small" onClick={() => removeFromStudio(path)}>
          Remove
        </button>
      </li>
    );
  }
  if (!insp) {
    return (
      <li class="studio__item" aria-busy="true">
        <strong>{name}</strong> <span class="hint">Reading the file…</span>
      </li>
    );
  }
  const id = (k: string) => `studio-${k}-${path.length}-${name.length}`;
  return (
    <li class="studio__item">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <p class="studio__file">
          <strong>{name}</strong>
          <span class="hint">
            {" "}
            {[insp.container, insp.codec].filter(Boolean).join(" / ")}
            {insp.sample_rate ? `, ${formatRate(insp.sample_rate)}` : ""}
            {insp.channels ? `, ${insp.channels} ch` : ""}
            {insp.bits_per_sample ? `, ${insp.bits_per_sample}-bit` : ""}
            {insp.lossy ? ", lossy source (decoded once, never re-encoded)" : ", lossless"}
            {insp.has_video ? ", video (sound only is used)" : ""}
            {insp.duration_seconds ? `, ${formatTime(insp.duration_seconds)}` : ""}
          </span>
        </p>
        <div class="studio__fields">
          <label for={id("title")}>Title</label>
          <input id={id("title")} value={title} required onInput={(e) => setTitle((e.currentTarget as HTMLInputElement).value)} />
          <label for={id("artist")}>Artist</label>
          <input id={id("artist")} value={artist} onInput={(e) => setArtist((e.currentTarget as HTMLInputElement).value)} />
          <label for={id("album")}>Album</label>
          <input id={id("album")} value={album} onInput={(e) => setAlbum((e.currentTarget as HTMLInputElement).value)} />
          <CoverField id={id("cover")} fromFile={insp.cover_path} choice={cover} onChoice={setCover} />
        </div>

        <fieldset class="studio__lyrics">
          <legend>Lyrics</legend>
          {(
            [
              ["auto", insp.embedded_lyrics?.present ? "Automatic: use the lyrics inside the file" : "Automatic: write down what is sung (marked as unchecked)"],
              ["text", "Paste the lyrics"],
              ["lrc", "Choose an .lrc file (timed lyrics)"],
              ["none", "No lyrics (instrumental)"],
            ] as [StudioLyricsMode, string][]
          ).map(([v, label]) => (
            <label key={v} class="radio">
              <input
                type="radio"
                name={id("mode")}
                value={v}
                checked={mode === v}
                onChange={() => {
                  setMode(v);
                  setLyricsSource(null);
                }}
              />{" "}
              {label}
            </label>
          ))}
          {mode === "text" && (
            <textarea aria-label="Lyrics text, one sung line per line" rows={8} value={text} placeholder="One sung line per line" onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)} />
          )}
          {mode === "lrc" && (
            <div>
              <input
                type="file"
                accept=".lrc,.txt,text/plain"
                aria-label="Choose an .lrc file"
                onChange={(e) => {
                  const f = (e.currentTarget as HTMLInputElement).files?.[0];
                  if (f) {
                    setLyricsSource(null);
                    void f.text().then(setLrc);
                  }
                }}
              />
              {lrc && <pre class="studio__lrc">{lrc.slice(0, 400)}{lrc.length > 400 ? "…" : ""}</pre>}
            </div>
          )}
          <div class="row">
            <button type="button" class="button button--small" disabled={!studioOnline || busy !== null || !title.trim()} onClick={() => void doLookup()}>
              Look up lyrics online
            </button>
            <span class="hint">Sends only the title, artist and length to a lyrics service, and only when you press it.</span>
          </div>
          {lookup && lookup.length === 0 && <p class="hint">Nothing found online for this title and artist.</p>}
          {lookup && lookup.length > 0 && (
            <ul class="studio__lookup">
              {lookup.map((r, k) => (
                <li key={k}>
                  <span>
                    {r.service}
                    {r.duration_seconds ? ` (${formatTime(r.duration_seconds)})` : ""}: {(r.plain ?? r.synced_lrc ?? "").split("\n")[0]}…
                  </span>
                  {r.synced_lrc && (
                    <button type="button" class="button button--small" onClick={() => { setMode("lrc"); setLrc(r.synced_lrc!); setLyricsSource(`online:${r.service}`); }}>
                      Use timed lyrics
                    </button>
                  )}
                  {r.plain && (
                    <button type="button" class="button button--small" onClick={() => { setMode("text"); setText(r.plain!); setLyricsSource(`online:${r.service}`); }}>
                      Use text
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </fieldset>

        <fieldset class="studio__preset">
          <legend>Quality preset</legend>
          {PRESETS.map((p) => (
            <label key={p.value} class="radio">
              <input type="radio" name={id("preset")} value={p.value} checked={preset === p.value} onChange={() => setPreset(p.value)} /> <strong>{p.label}</strong>
              <span class="hint"> {p.hint}</span>
            </label>
          ))}
        </fieldset>
        {studioOnline && <ModelsNotice preset={preset} />}
        <Select label="Language" value={language} options={LANGUAGES} onChange={setLanguage} />

        <div class="row">
          <button type="submit" class="button button--primary" disabled={busy !== null || !title.trim() || (mode === "text" && !text.trim()) || (mode === "lrc" && !lrc.trim())}>
            Add to queue
          </button>
          <button type="button" class="button" onClick={() => removeFromStudio(path)}>
            Remove
          </button>
          {busy && <span role="status">{busy}</span>}
        </div>
      </form>
    </li>
  );
}

/** One job of the queue (exported for tests). */
/** A waiting song's lyrics: automatic, or the singer's own (owner 2026-11-22). */
function JobLyrics({ job }: { job: StudioJob }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const api = getApiSync();
  if (!api.studioSetLyrics || job.state !== "queued") return null;
  const own = job.lyrics === "text";
  const set = async (mode: "auto" | "text") => {
    setBusy(true);
    try {
      await api.studioSetLyrics!(job.job_id, { mode, text: mode === "text" ? text : null });
      setOpen(false);
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="studio__job-lyrics">
      <span class="hint">Lyrics: {own ? "your own (lined up with the singing)" : job.lyrics === "lrc" ? "from an .lrc file" : job.lyrics === "none" ? "none" : "found automatically"}</span>{" "}
      {!open && job.lyrics !== "lrc" && job.lyrics !== "none" && (
        <button type="button" class="button button--small studio__job-lyrics-edit" onClick={() => setOpen(true)}>
          {own ? "Change lyrics" : "Add your lyrics"}
        </button>
      )}
      {open && (
        <div class="studio__job-lyrics-editor">
          <textarea
            aria-label={`Lyrics for ${job.input_name}, one sung line per line`}
            rows={7}
            value={text}
            placeholder="Paste or type the lyrics, one sung line per line. They are lined up with the singing."
            onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)}
          />
          <div class="row">
            <button type="button" class="button button--primary button--small" disabled={busy || !text.trim()} onClick={() => void set("text")}>
              Use these lyrics
            </button>
            {own && (
              <button type="button" class="button button--small" disabled={busy} onClick={() => void set("auto")}>
                Find them automatically instead
              </button>
            )}
            <button type="button" class="button button--small" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The queue (D-285): while songs are still waiting or being made, finished ones
 * (done or cancelled) fold away behind "Show finished songs (n)"; they are listed only
 * when nothing else is queued. Failed songs always stay in view.
 */
export function QueueList({ queue }: { queue: StudioJob[] }) {
  const [showFinished, setShowFinished] = useState(false);
  const busy = queue.some((j) => j.state === "queued" || j.state === "running");
  const isFinished = (j: StudioJob) => j.state === "done" || j.state === "cancelled";
  const finished = queue.filter(isFinished).length;
  const shown = busy && !showFinished ? queue.filter((j) => !isFinished(j)) : queue;
  return (
    <>
      {busy && finished > 0 && (
        <div class="row studio__queue-toolbar">
          <span class="hint">
            {finished} finished song{finished === 1 ? "" : "s"} {showFinished ? "shown" : "hidden while the others are made"}
          </span>
          <button type="button" class="button button--small studio__show-finished" aria-pressed={showFinished} onClick={() => setShowFinished(!showFinished)}>
            {showFinished ? "Hide finished songs" : `Show finished songs (${finished})`}
          </button>
        </div>
      )}
      <ul class="studio__jobs">
        {shown.map((j) => (
          <Job key={j.job_id} job={j} />
        ))}
      </ul>
    </>
  );
}

export function Job({ job }: { job: StudioJob & { stage_progress?: number } }) {
  // WO2: an app core that makes practice data adds its own last stage, "guide"
  // (STUDIO_PROTOCOL 12; the job carries `guide`).
  const stages: string[] = job.guide !== undefined ? [...STUDIO_STAGES, "guide"] : [...STUDIO_STAGES];
  const idx = job.stage ? stages.indexOf(job.stage) : job.state === "done" ? stages.length : -1;
  const guideFailed = job.state === "done" && job.guide?.state === "failed";
  return (
    <li class={`studio__job studio__job--${job.state}`}>
      <p>
        <strong>{job.input_name}</strong>{" "}
        <span class="studio__job-state">
          {{ queued: "Waiting", running: "Working", done: "Done", failed: "Failed", cancelled: "Cancelled" }[job.state]}
        </span>
      </p>
      <ol class="studio__stages" aria-label="Stages">
        {stages.map((s, k) => (
          <li key={s} class={`studio__stage${k < idx || job.state === "done" ? " studio__stage--done" : ""}${k === idx && job.state === "running" ? " studio__stage--current" : ""}`}>
            {STAGE_LABELS[s]}
            {k === idx && job.state === "running" && job.stage_progress !== undefined ? ` ${Math.round(job.stage_progress * 100)} %` : ""}
          </li>
        ))}
      </ol>
      {(job.state === "running" || job.state === "queued") && <Progress value={job.overall} label={`${job.input_name}: overall progress`} />}
      {job.message && job.state === "running" && <p class="hint">{job.message}</p>}
      <JobLyrics job={job} />
      {job.state === "failed" && job.error && <Note kind="error">{job.error}</Note>}
      {guideFailed && (
        <Note kind="warn">
          The song is ready to sing, but practice data could not be added: {job.guide?.reason ?? "unknown reason"}
        </Note>
      )}
      <div class="row">
        {(job.state === "queued" || job.state === "running") && (
          <button type="button" class="button button--small" onClick={() => void getApiSync().studioCancel(job.job_id).catch((e) => toast(errorMessage(e), "error"))}>
            Cancel
          </button>
        )}
        {job.state === "done" && job.output_song_id && (
          <button type="button" class="button button--small" onClick={() => void loadSong(job.output_song_id!)}>
            Sing it now
          </button>
        )}
        {guideFailed && job.output_song_id && job.guide?.error_code !== "guide_no_lead" && (
          <button type="button" class="button button--small studio__guide-retry" onClick={() => void buildGuide(job.output_song_id!)}>
            Add practice data again
          </button>
        )}
      </div>
    </li>
  );
}

export function Studio() {
  const info = useApp((s) => s.info);
  const studio = useApp((s) => s.studio);
  const inbox = useApp((s) => s.studioInbox);
  const [over, setOver] = useState(false);
  if (!info) return null;
  const available = info.capabilities.studio.available && (studio?.available ?? true);
  if (!available) return <Unavailable reasons={[...new Set([...info.capabilities.studio.reasons, ...(studio?.reasons ?? [])])]} />;
  const api = getApiSync();

  const pick = async () => {
    try {
      addToStudio(await api.pickFiles());
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  };

  return (
    <div class="studio">
      <Section title="Studio: make a karaoke song">
        {inbox.length === 0 && !(studio?.models_present ?? true) && <ModelsNotice preset="full" />}
        <div
          class={`studio__drop${over ? " studio__drop--over" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            const files = Array.from(e.dataTransfer?.files ?? []).map((f) => f.name);
            if (files.length && api.htmlDropGivesPaths && api.acceptBrowserFiles) addToStudio(api.acceptBrowserFiles(files));
          }}
        >
          <p>
            <strong>Drop audio or video files here</strong>
            <br />
            mp3, m4a, flac, wav, ogg, opus, aiff, wma, mp4, mkv, mov, webm, avi. Several at once is fine.
          </p>
          <button type="button" class="button button--primary" onClick={() => void pick()}>
            Choose files…
          </button>
          {info.capabilities.studio.gpu && <p class="hint">Runs on {info.capabilities.studio.gpu}{info.capabilities.studio.vram_mb ? ` (${Math.round(info.capabilities.studio.vram_mb / 1024)} GB)` : ""}.</p>}
        </div>
        {inbox.length > 0 && (
          <ul class="studio__inbox" aria-label="Files to prepare">
            {inbox.map((p) => (
              <ImportItem key={p} path={p} />
            ))}
          </ul>
        )}
      </Section>
      <Section title="Queue" class="studio__queue">
        {(studio?.queue.length ?? 0) === 0 ? (
          <p>Nothing queued. Songs are made one at a time; you can leave them running.</p>
        ) : (
          <QueueList queue={studio!.queue} />
        )}
      </Section>
    </div>
  );
}
