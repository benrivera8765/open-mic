// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-or-later
// The owner's requests of 3 Dec 2026 (DECISIONS D-290, D-291): "delete songs that there
// are duplicates of, and make sure that remixes and covers of songs are deleted", and
// "pick and choose which songs ... to make a karaoke version of so you dont have to do
// all or nothing". On the mock: the Library's Duplicates dialog (copies ticked, one copy
// always kept, deleting moves only the ticked ones) and the Recorder's tick boxes.
import { render } from "preact";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../App";
import { MockApi, type MockOptions } from "../api/mock";
import type { StudioSubmitRequest } from "../api/types";
import { store } from "../state/app";

const root = document.createElement("div");
document.body.appendChild(root);
let current: MockApi | null = null;
afterEach(() => {
  render(null, root);
  current?.dispose();
  current = null;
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

async function open(screen: "library" | "recorder", options: Partial<MockOptions> = {}): Promise<MockApi> {
  render(null, root);
  store.set({ ready: false, info: null, settings: null, library: null, deleted: null, screen, song: null, songSettings: null, modal: false, toasts: [], recordingSessions: [], previewPath: null, recorder: null });
  current?.dispose();
  const api = new MockApi({ latencyMs: 0, ...options });
  current = api;
  render(<App api={api} scriptStartMs={0} />, root);
  await until(() => store.get().ready && (screen === "recorder" ? !!q(".recorder") : qa(".library__duplicates").length > 0));
  return api;
}

describe("Library: duplicates", () => {
  for (const skin of [true, false]) {
    it(`ticks the extra copies, keeps one of each song, and deletes only the ticked (${skin ? "jukebox" : "plain"} look)`, async () => {
      const api = await open("library", { skin });
      const ids = (await api.libraryList()).songs.map((s) => s.song_id);
      const [keep, copy, remix] = ids;
      api.libraryDuplicates = async () => ({
        groups: [
          {
            songs: [
              { song_id: keep, version: "original", delete: false },
              { song_id: copy, version: "copy", delete: true },
              { song_id: remix, version: "remix", delete: true },
            ],
          },
        ],
      });
      q(".library__duplicates")!.click();
      await until(() => !!q("dialog.confirm .duplicates__group"));
      expect(q("dialog.confirm")!.textContent).toMatch(/1 song is in the library more than once/);
      const boxes = qa(".duplicates__copy input") as HTMLInputElement[];
      expect(boxes.map((b) => b.checked)).toEqual([false, true, true]);
      expect(qa(".duplicates__badge").map((b) => b.textContent)).toEqual(["Original", "Extra copy", "Remix"]);
      // The only copy left unticked cannot be ticked too.
      expect(boxes[0].disabled).toBe(true);
      // Keep the remix instead: now the original could go, and only one copy is deleted.
      boxes[2].click();
      await until(() => !(qa(".duplicates__copy input")[2] as HTMLInputElement).checked);
      expect((qa(".duplicates__copy input")[0] as HTMLInputElement).disabled).toBe(false);
      expect(qa(".confirm__ok")[0].textContent).toMatch(/Delete 1 copy/);
      (qa(".confirm__ok")[0] as HTMLButtonElement).click();
      await until(() => !q("dialog.confirm"));
      const left = (await api.libraryList()).songs.map((s) => s.song_id);
      expect(left).toContain(keep);
      expect(left).toContain(remix);
      expect(left).not.toContain(copy);
      await until(() => /moved to Deleted songs/.test(toasts()));
    });
  }

  it("says so when every song is there once", async () => {
    const api = await open("library");
    api.libraryDuplicates = async () => ({ groups: [] });
    q(".library__duplicates")!.click();
    await until(() => /No duplicates: every song is in the library once/.test(toasts()));
    expect(q("dialog.confirm")).toBeNull();
  });
});

describe("Recorder: pick which songs to make", () => {
  it("makes just the ticked songs, and the rest stay to make later", async () => {
    const api = await open("recorder", { skin: false });
    const sent: StudioSubmitRequest[] = [];
    const orig = api.studioSubmit.bind(api);
    api.studioSubmit = (r) => {
      sent.push(JSON.parse(JSON.stringify(r)));
      return orig(r);
    };
    await until(() => qa(".rec-song").length === 3);
    const picks = () => qa(".rec-song__pick") as HTMLInputElement[];
    expect(picks().length).toBe(3);
    expect(button(/or tick just the songs you want/) ?? q(".rec-session__pick-hint")).toBeTruthy();
    expect(button("Make karaoke songs from all complete songs (2)")).toBeTruthy();
    picks()[1].click();
    await until(() => !!button("Make karaoke songs from the ticked songs (1)"));
    expect(button(/from all complete songs/)).toBeUndefined();
    // Untick all brings back the button for all of them.
    button("Untick all")!.click();
    await until(() => !!button("Make karaoke songs from all complete songs (2)"));
    picks()[1].click();
    await until(() => !!button("Make karaoke songs from the ticked songs (1)"));
    button("Make karaoke songs from the ticked songs (1)")!.click();
    await until(() => root.querySelectorAll(".lyrics-choice").length === 1);
    button("Add to the Studio queue")!.click();
    await until(() => sent.length === 1);
    expect(sent[0].metadata.title).toBe("Paper Boats");
    // Paper Boats is in the Studio now: no tick box; the other two can still be made.
    await until(() => picks().length === 2);
    expect(button("Make karaoke songs from all complete songs (1)")).toBeTruthy();
  });
});
