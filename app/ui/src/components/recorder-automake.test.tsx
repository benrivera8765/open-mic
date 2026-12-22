// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-or-later
// D-294, the owner's request of 18 Dec 2026 (240 songs from Spotify): "queue all the songs
// in studio and ... search the internet for lyrics so I dont have to", "if there are songs
// with lyrics that cant be found on the internet skip them", and "an option that allows
// people to search the internet for lyrics for all songs". On the mock: the session option,
// the automatic lookup and Studio queueing of a split session (found -> sent with the
// lyrics, not found -> skipped and marked), and "Find lyrics online for all" in the Make
// dialog. Then (same day): "after a song is recorded its sent to the studio and the
// lyrics are looked up for it so that while its recording its also making other karaoke
// songs in the studio": the songs written while the session records go at once.
// Lyrics here are made-up words.
import { render } from "preact";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../App";
import { MockApi } from "../api/mock";
import type { LookupResult, LyricsLookupQuery, RecordingSession, StudioSubmitRequest } from "../api/types";
import { refreshRecordingSessions, store } from "../state/app";
import { autoMakeLive, autoMakePending, markAutoMake, noLyricsSongs, timing } from "../state/automake";

const root = document.createElement("div");
document.body.appendChild(root);
let current: MockApi | null = null;
afterEach(() => {
  render(null, root);
  current?.dispose();
  current = null;
  localStorage.clear();
});

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for the UI");
    await wait(10);
  }
}
const q = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel);
const qa = (sel: string) => Array.from(root.querySelectorAll<HTMLElement>(sel));
const button = (text: string | RegExp) =>
  qa("button").find((e) => (typeof text === "string" ? e.textContent?.trim() === text : text.test(e.textContent ?? "")));
const toasts = () => store.get().toasts.map((t) => t.text).join("\n");

const WORDS = "silver kites dance above harbour lights\nmorning trains carry quiet letters";
// Line times that came with the words (D-296): sent along to guide the timing.
const TIMED = "[00:04.10]silver kites dance above harbour lights\n[00:09.30]morning trains carry quiet letters";
const DEMO = "2026-11-17 20-15-03";

async function open(found: (q: LyricsLookupQuery) => boolean): Promise<{ api: MockApi; sent: StudioSubmitRequest[]; asked: string[]; fake: (sessions: RecordingSession[]) => void }> {
  render(null, root);
  store.set({ ready: false, info: null, screen: "recorder", song: null, songSettings: null, recordingSessions: [], players: null, previewPath: null, recorder: null, toasts: [], lyricsRun: null });
  const api = new MockApi({ latencyMs: 0, skin: false });
  current = api;
  const sent: StudioSubmitRequest[] = [];
  const asked: string[] = [];
  const submit = api.studioSubmit.bind(api);
  api.studioSubmit = (r) => {
    sent.push(JSON.parse(JSON.stringify(r)));
    return submit(r);
  };
  api.studioLyricsLookup = async (query) => {
    asked.push(query.title);
    const results: LookupResult[] = found(query) ? [{ service: "lrclib", synced_lrc: TIMED, plain: WORDS, duration_seconds: query.duration_s }] : [];
    return { results };
  };
  timing.betweenMs = 0;
  timing.retryMs = 0;
  render(<App api={api} scriptStartMs={0} />, root);
  await until(() => store.get().ready && !!q(".recorder"));
  // The sessions a test sets by hand must not be replaced by a list that was asked for
  // when the screen opened and arrives late (seen on a busy computer).
  await until(() => store.get().recordingSessions.length > 0);
  await wait(30);
  const list = api.recorderSessionsList.bind(api);
  let mine = false;
  const set = store.set.bind(store);
  api.recorderSessionsList = async () => (mine ? { sessions: store.get().recordingSessions } : list());
  return { api, sent, asked, fake: (sessions: RecordingSession[]) => { mine = true; set({ recordingSessions: sessions }); } };
}

describe("D-294: songs recorded separately go to the Studio by themselves", () => {
  it("offers the options, on by default, and remembers the session that asked", async () => {
    const { api } = await open(() => false);
    const started: unknown[] = [];
    const start = api.recorderSessionStart.bind(api);
    api.recorderSessionStart = (o) => {
      started.push(o);
      return start(o);
    };
    await until(() => !!q(".recorder__auto-make input"));
    const box = q<HTMLInputElement>(".recorder__auto-make input")!;
    expect(box.checked).toBe(true);
    expect(q(".recorder__auto-make")!.textContent).toMatch(/find each song's lyrics online and send it to the Studio \(songs with no lyrics online are skipped\)/);
    expect(q<HTMLInputElement>(".recorder__auto-live input")!.checked).toBe(true);
    expect(q(".recorder__auto-live")!.textContent).toMatch(/while still recording: each song about a minute after it ends/);
    await until(() => !!button("Record songs separately") && !button("Record songs separately")!.hasAttribute("disabled"));
    button("Record songs separately")!.click();
    await until(() => store.get().recorder?.mode === "session");
    await until(() => store.get().recordingSessions.some((x) => x.state === "recording"));
    const folder = store.get().recordingSessions.find((x) => x.state === "recording")!.folder;
    await until(() => autoMakePending(folder));
    expect(autoMakeLive(folder)).toBe(true);
    expect(started).toEqual([expect.objectContaining({ split_while_recording: true })]);
    await until(() => /about a minute after it ends, while the recording goes on/.test(q(".rec-session__auto")?.textContent ?? ""));
  });

  it("sends each song while the session still records, and reports once it is split", async () => {
    const { sent, asked, fake } = await open((query) => query.title === "Morning Light");
    await until(() => qa(".rec-song").length === 3);
    const demo = store.get().recordingSessions.find((x) => x.folder === DEMO)!;
    // The recorder has written the first song; the session goes on.
    fake([{ ...demo, state: "recording", songs: demo.songs.slice(0, 1) }]);
    markAutoMake(DEMO, true);
    store.set({ recordingSessions: [...store.get().recordingSessions] });
    await until(() => sent.length === 1);
    expect(sent[0].metadata.title).toBe("Morning Light");
    expect(sent[0].lyrics).toEqual({ mode: "text", text: WORDS, lrc: TIMED, source: "online:lrclib" });
    // The second one is written a few minutes later: no lyrics online, so it is skipped.
    fake([{ ...demo, state: "recording", songs: demo.songs.slice(0, 2) }]);
    await until(() => asked.length === 2 && !store.get().lyricsRun);
    expect(noLyricsSongs(DEMO)).toEqual(["02 The Demo Band - Paper Boats.wav"]);
    expect(toasts()).not.toMatch(/Added/);
    expect(autoMakePending(DEMO)).toBe(true);
    // The session ends and is split: nothing is looked up or sent twice; the totals are reported.
    fake([{ ...demo }]);
    await until(() => /Added 1 song to the Studio queue with lyrics found online; 1 skipped: no lyrics online/.test(toasts()));
    expect(sent.length).toBe(1);
    expect(asked).toEqual(["Morning Light", "Paper Boats"]);
    expect(autoMakePending(DEMO)).toBe(false);
  });

  it("leaves a session made at the end alone while it records", async () => {
    const { asked, fake } = await open(() => true);
    await until(() => qa(".rec-song").length === 3);
    const demo = store.get().recordingSessions.find((x) => x.folder === DEMO)!;
    fake([{ ...demo, state: "recording", songs: demo.songs.slice(0, 2) }]);
    markAutoMake(DEMO, false);
    store.set({ recordingSessions: [...store.get().recordingSessions] });
    await wait(200);
    expect(asked).toEqual([]);
    fake([{ ...demo }]);
    await until(() => asked.length === 2);
    // Let it finish: what is left running here would reach the next test's Studio.
    await until(() => !autoMakePending(DEMO) && !store.get().lyricsRun);
  });

  it("looks every complete song up when the session is split: found ones go to the Studio, the rest are skipped and marked", async () => {
    const { sent, asked } = await open((query) => query.title === "Morning Light");
    await until(() => qa(".rec-song").length === 3);
    markAutoMake(DEMO);
    await refreshRecordingSessions();
    store.set({ recordingSessions: [...store.get().recordingSessions] });
    await until(() => sent.length === 1 && !store.get().lyricsRun);
    // Only the two complete songs were looked up; the partial one was not.
    expect(asked).toEqual(["Morning Light", "Paper Boats"]);
    expect(sent[0].metadata.title).toBe("Morning Light");
    expect(sent[0].lyrics).toEqual({ mode: "text", text: WORDS, lrc: TIMED, source: "online:lrclib" });
    expect(autoMakePending(DEMO)).toBe(false);
    expect(noLyricsSongs(DEMO)).toEqual(["02 The Demo Band - Paper Boats.wav"]);
    await until(() => /Added 1 song to the Studio queue with lyrics found online; 1 skipped: no lyrics online/.test(toasts()));
    await until(() => /No lyrics were found online for 1 song, so it was skipped/.test(q(".rec-session")?.textContent ?? ""));
    const paper = qa(".rec-song").find((r) => /Paper Boats/.test(r.textContent ?? ""))!;
    expect(paper.querySelector(".rec-song__no-lyrics")).not.toBeNull();
  });
});

describe("D-294: Find lyrics online for all", () => {
  it("fills in every song it finds and leaves out the ones it does not", async () => {
    const { sent } = await open((query) => query.title === "Paper Boats");
    await until(() => !!button(/Make karaoke songs from all complete songs \(2\)/));
    button(/Make karaoke songs from all complete songs \(2\)/)!.click();
    await until(() => !!button("Find lyrics online for all 2 songs"));
    button("Find lyrics online for all 2 songs")!.click();
    await until(() => !!q(".make-songs__skip"));
    const boxes = qa(".lyrics-choice");
    expect(boxes[0].textContent).toMatch(/Nothing found online/);
    expect(boxes[0].textContent).toMatch(/\(left out\)/);
    expect(boxes[1].querySelector<HTMLTextAreaElement>("textarea")!.value).toBe(WORDS);
    expect(q(".make-songs__skip")!.textContent).toMatch(/Leave out the 1 song with no lyrics online/);
    expect(q<HTMLInputElement>(".make-songs__skip input")!.checked).toBe(true);
    button("Add 1 to the Studio queue")!.click();
    await until(() => sent.length === 1);
    expect(sent[0].metadata.title).toBe("Paper Boats");
    expect(sent[0].lyrics.mode).toBe("text");
    expect(sent[0].lyrics.text).toBe(WORDS);
    expect(sent[0].lyrics.lrc).toBe(TIMED);
  });
});
