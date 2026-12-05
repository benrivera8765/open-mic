// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-or-later
// D-292: the owner dragged Open Mic.app into Applications and the library came up empty.
// An app outside its Open Mic folder (user mode, empty library) offers to choose the
// folder; the app inside its folder never shows the banner.
import { render } from "preact";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../App";
import { MockApi } from "../api/mock";
import type { AppInfo } from "../api/types";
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
const banner = () => Array.from(root.querySelectorAll(".banner")).find((b) => /isn't inside your Open Mic folder/.test(b.textContent ?? ""));

async function open(outside: boolean, empty: boolean): Promise<{ api: MockApi; chosen: () => number }> {
  render(null, root);
  store.set({ ready: false, info: null, settings: null, library: null, deleted: null, screen: "library", song: null, songSettings: null, modal: false, toasts: [], recordingSessions: [], previewPath: null, recorder: null });
  const api = new MockApi({ latencyMs: 0, platform: "macos", empty, skin: false });
  current = api;
  const info = api.appInfo.bind(api);
  api.appInfo = async () => ({ ...(await info()), ...(outside ? { portable: false, root: null, mode: "user", folder_choice: true } : { mode: "portable", folder_choice: false }) }) as AppInfo;
  let n = 0;
  (api as { rootChoose?: () => Promise<{ ok: boolean; root: string | null; message: string }> }).rootChoose = async () => {
    n++;
    return { ok: true, root: "/Users/me/Documents/Open Mic", message: "Open Mic will now restart using the chosen folder." };
  };
  render(<App api={api} scriptStartMs={0} />, root);
  await until(() => store.get().ready && store.get().library !== null);
  await wait(30);
  return { api, chosen: () => n };
}

describe("D-292: the app outside its Open Mic folder", () => {
  it("offers to choose the folder when the library is empty, and chooses it", async () => {
    const { chosen } = await open(true, true);
    await until(() => !!banner());
    const button = Array.from(banner()!.querySelectorAll("button")).find((b) => b.textContent === "Choose your Open Mic folder…")!;
    button.click();
    await until(() => /restart using the chosen folder/.test(banner()!.textContent ?? ""));
    expect(chosen()).toBe(1);
  });

  it("stays quiet inside the Open Mic folder, or once the library has songs", async () => {
    await open(false, true);
    expect(banner()).toBeUndefined();
    await open(true, false);
    expect(banner()).toBeUndefined();
  });
});
