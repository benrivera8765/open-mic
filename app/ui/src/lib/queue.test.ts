// SPDX-License-Identifier: GPL-3.0-or-later
// "Up next" and playlists (D-288).
import { describe, expect, it } from "vitest";
import type { SongSummary } from "../api/types";
import { deletePlaylist, enqueue, move, playable, savePlaylist, takeNext } from "./queue";

const song = (id: string, error: string | null = null) => ({ song_id: id, error }) as unknown as SongSummary;
const lib = [song("a"), song("b"), song("c"), song("bad", "damaged")];

describe("queue (D-288)", () => {
  it("adds each song once, in order", () => {
    expect(enqueue(["a"], ["b", "a", "c", "b"])).toEqual(["a", "b", "c"]);
  });
  it("moves a song up and down, clamped", () => {
    expect(move(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"]);
    expect(move(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
    expect(move(["a", "b", "c"], 0, 5)).toEqual(["b", "c", "a"]);
  });
  it("takes the next song, skipping songs gone or damaged", () => {
    expect(takeNext(["gone", "bad", "b", "x", "c"], lib)).toEqual({ next: "b", rest: ["c"] });
    expect(takeNext(["gone"], lib)).toEqual({ next: null, rest: [] });
    expect(playable(["c", "gone", "a"], lib)).toEqual(["c", "a"]);
  });
  it("saves playlists by name (replacing the same name in any case), sorted, and deletes them", () => {
    let l = savePlaylist([], "  Road trip ", ["a", "b"]);
    l = savePlaylist(l, "Ballads", ["c"]);
    l = savePlaylist(l, "road TRIP", ["c", "a"]);
    expect(l).toEqual([
      { name: "Ballads", songs: ["c"] },
      { name: "road TRIP", songs: ["c", "a"] },
    ]);
    expect(savePlaylist(l, "   ", ["a"])).toEqual(l);
    expect(deletePlaylist(l, "Ballads")).toEqual([{ name: "road TRIP", songs: ["c", "a"] }]);
  });
});
