// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-or-later
// The Studio queue folds finished songs away while others are still queued (D-285).
import { render } from "preact";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { MockApi } from "../api/mock";
import type { StudioJob } from "../api/types";
import { init } from "../state/app";
import { QueueList } from "./Studio";

const root = document.createElement("div");
document.body.appendChild(root);
beforeAll(() => init(new MockApi({ latencyMs: 0, skin: false })));
afterEach(() => render(null, root));

const job = (id: string, state: StudioJob["state"]): StudioJob => ({
  job_id: id,
  input_name: `${id}.wav`,
  state,
  stage: null,
  overall: state === "done" ? 1 : 0,
  message: null,
  output_song_id: null,
  error: state === "failed" ? "it went wrong" : null,
});
const names = () => Array.from(root.querySelectorAll(".studio__jobs > li")).map((li) => li.textContent ?? "");
const button = (text: string) => Array.from(root.querySelectorAll("button")).find((b) => b.textContent?.trim() === text);
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("Studio queue (D-285)", () => {
  it("hides finished songs while others are queued, keeps failed ones, and shows them on request", async () => {
    render(<QueueList queue={[job("a", "done"), job("b", "cancelled"), job("c", "failed"), job("d", "running"), job("e", "queued")]} />, root);
    const shown = names();
    expect(shown.some((t) => t.includes("a.wav"))).toBe(false);
    expect(shown.some((t) => t.includes("b.wav"))).toBe(false);
    for (const n of ["c.wav", "d.wav", "e.wav"]) expect(shown.some((t) => t.includes(n))).toBe(true);
    button("Show finished songs (2)")!.click();
    await tick();
    expect(names().some((t) => t.includes("a.wav"))).toBe(true);
    expect(button("Hide finished songs")).toBeTruthy();
  });

  it("lists finished songs when nothing else is queued", () => {
    render(<QueueList queue={[job("a", "done"), job("b", "done")]} />, root);
    expect(names()).toHaveLength(2);
    expect(button("Show finished songs (2)")).toBeUndefined();
  });
});
