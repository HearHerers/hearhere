import { describe, expect, test } from "bun:test";
import {
  MAX_CACHED_MAP_BUFFERS,
  PLAY_ENTER_BUFFER_METERS,
  PLAY_EXIT_BUFFER_METERS,
  residentBufferBudget,
  selectNearbyPreloadShapes,
  selectShapesToEvict,
  shouldPlayZoneInRange,
  type CachedShapeEntry,
  type PreloadCandidate,
} from "../mapAudioCache";

describe("shouldPlayZoneInRange", () => {
  test("activates inside falloff and within the enter buffer", () => {
    expect(shouldPlayZoneInRange({ distanceMeters: 0, falloffMeters: 20, isCurrentlyPlaying: false })).toBe(true);
    expect(
      shouldPlayZoneInRange({
        distanceMeters: 20 + PLAY_ENTER_BUFFER_METERS,
        falloffMeters: 20,
        isCurrentlyPlaying: false,
      })
    ).toBe(true);
    expect(
      shouldPlayZoneInRange({
        distanceMeters: 20 + PLAY_ENTER_BUFFER_METERS + 0.5,
        falloffMeters: 20,
        isCurrentlyPlaying: false,
      })
    ).toBe(false);
  });

  test("applies hysteresis band so playing zones stay alive until exit buffer", () => {
    const midBand = 20 + (PLAY_ENTER_BUFFER_METERS + PLAY_EXIT_BUFFER_METERS) / 2;
    expect(shouldPlayZoneInRange({ distanceMeters: midBand, falloffMeters: 20, isCurrentlyPlaying: false })).toBe(
      false
    );
    expect(shouldPlayZoneInRange({ distanceMeters: midBand, falloffMeters: 20, isCurrentlyPlaying: true })).toBe(true);
    expect(
      shouldPlayZoneInRange({
        distanceMeters: 20 + PLAY_EXIT_BUFFER_METERS + 0.5,
        falloffMeters: 20,
        isCurrentlyPlaying: true,
      })
    ).toBe(false);
  });

  test("still gives approach lead time when falloffMeters is 0 (hard cutoff)", () => {
    expect(
      shouldPlayZoneInRange({
        distanceMeters: PLAY_ENTER_BUFFER_METERS,
        falloffMeters: 0,
        isCurrentlyPlaying: false,
      })
    ).toBe(true);
    expect(
      shouldPlayZoneInRange({
        distanceMeters: PLAY_EXIT_BUFFER_METERS + 1,
        falloffMeters: 0,
        isCurrentlyPlaying: true,
      })
    ).toBe(false);
  });
});

describe("selectShapesToEvict", () => {
  test("returns empty when unique buffered URLs are within budget", () => {
    const entries: CachedShapeEntry[] = [
      { shapeId: "s1", url: "u1", isProtected: true, distanceMeters: 0, lastAccessedAt: 1 },
      { shapeId: "s2", url: "u2", isProtected: false, distanceMeters: 30, lastAccessedAt: 2 },
      { shapeId: "s3", url: "u3", isProtected: false, distanceMeters: 60, lastAccessedAt: 3 },
    ];
    expect(selectShapesToEvict(entries, 3)).toEqual([]);
  });

  test("evicts farthest non-protected zones first to meet budget", () => {
    const entries: CachedShapeEntry[] = [
      { shapeId: "playing", url: "u1", isProtected: true, distanceMeters: 0, lastAccessedAt: 10 },
      { shapeId: "near", url: "u2", isProtected: false, distanceMeters: 25, lastAccessedAt: 1 },
      { shapeId: "mid", url: "u3", isProtected: false, distanceMeters: 50, lastAccessedAt: 8 },
      { shapeId: "far1", url: "u4", isProtected: false, distanceMeters: 120, lastAccessedAt: 9 },
      { shapeId: "far2", url: "u5", isProtected: false, distanceMeters: 200, lastAccessedAt: 5 },
    ];
    expect(selectShapesToEvict(entries, MAX_CACHED_MAP_BUFFERS)).toEqual(["far2", "far1"]);
  });

  test("never evicts protected shapes even when protected count exceeds budget", () => {
    const entries: CachedShapeEntry[] = [
      { shapeId: "p1", url: "u1", isProtected: true, distanceMeters: 0, lastAccessedAt: 1 },
      { shapeId: "p2", url: "u2", isProtected: true, distanceMeters: 5, lastAccessedAt: 2 },
      { shapeId: "p3", url: "u3", isProtected: true, distanceMeters: 10, lastAccessedAt: 3 },
      { shapeId: "p4", url: "u4", isProtected: true, distanceMeters: 15, lastAccessedAt: 4 },
      { shapeId: "idle", url: "u5", isProtected: false, distanceMeters: 100, lastAccessedAt: 5 },
    ];
    expect(selectShapesToEvict(entries, 3)).toEqual(["idle"]);
  });

  test("treats shared URLs as one buffer and protects URLs shared with a playing zone", () => {
    const entries: CachedShapeEntry[] = [
      { shapeId: "playing", url: "shared", isProtected: true, distanceMeters: 0, lastAccessedAt: 5 },
      { shapeId: "far-sharer", url: "shared", isProtected: false, distanceMeters: 500, lastAccessedAt: 1 },
      { shapeId: "a", url: "u2", isProtected: false, distanceMeters: 30, lastAccessedAt: 2 },
      { shapeId: "b", url: "u3", isProtected: false, distanceMeters: 60, lastAccessedAt: 3 },
      { shapeId: "c", url: "u4", isProtected: false, distanceMeters: 90, lastAccessedAt: 4 },
    ];
    // 4 unique URLs total (shared, u2, u3, u4), budget 3 → must evict u4, NOT far-sharer
    expect(selectShapesToEvict(entries, 3)).toEqual(["c"]);
  });

  test("evicts all shapes sharing an evictable URL together so the AudioBuffer is freed", () => {
    const entries: CachedShapeEntry[] = [
      { shapeId: "playing", url: "u1", isProtected: true, distanceMeters: 0, lastAccessedAt: 10 },
      { shapeId: "near", url: "u2", isProtected: false, distanceMeters: 20, lastAccessedAt: 9 },
      { shapeId: "farA", url: "u3", isProtected: false, distanceMeters: 100, lastAccessedAt: 1 },
      { shapeId: "farB", url: "u3", isProtected: false, distanceMeters: 140, lastAccessedAt: 2 },
    ];
    // Reserve 1 slot (budget 2): 3 unique URLs → evict u3 (both farA and farB)
    expect(selectShapesToEvict(entries, 2)).toEqual(["farA", "farB"]);
  });

  test("falls back to LRU when distances are equal or unknown (Infinity)", () => {
    const entries: CachedShapeEntry[] = [
      { shapeId: "oldest", url: "u1", isProtected: false, distanceMeters: Infinity, lastAccessedAt: 1 },
      { shapeId: "mid", url: "u2", isProtected: false, distanceMeters: Infinity, lastAccessedAt: 2 },
      { shapeId: "recent", url: "u3", isProtected: false, distanceMeters: Infinity, lastAccessedAt: 3 },
      { shapeId: "newest", url: "u4", isProtected: false, distanceMeters: Infinity, lastAccessedAt: 4 },
    ];
    expect(selectShapesToEvict(entries, 2)).toEqual(["oldest", "mid"]);
  });
});

describe("selectNearbyPreloadShapes", () => {
  test("caps preloads to the nearest maxUniqueBuffers zones", () => {
    const candidates: PreloadCandidate[] = [
      { shapeId: "far", url: "u4", distanceMeters: 150, alreadyBufferedOrInFlight: false },
      { shapeId: "near1", url: "u1", distanceMeters: 5, alreadyBufferedOrInFlight: true },
      { shapeId: "near3", url: "u3", distanceMeters: 40, alreadyBufferedOrInFlight: false },
      { shapeId: "near2", url: "u2", distanceMeters: 18, alreadyBufferedOrInFlight: false },
      { shapeId: "veryfar", url: "u5", distanceMeters: 300, alreadyBufferedOrInFlight: false },
    ];
    const result = selectNearbyPreloadShapes(candidates, 3);
    expect(result.targetZoneCount).toBe(3);
    expect(result.alreadyLoadedCount).toBe(1);
    expect(result.toStart.map((c) => c.shapeId)).toEqual(["near2", "near3"]);
  });

  test("allows multiple zones sharing a URL within one unique-buffer slot", () => {
    const candidates: PreloadCandidate[] = [
      { shapeId: "z1", url: "shared", distanceMeters: 5, alreadyBufferedOrInFlight: false },
      { shapeId: "z2", url: "shared", distanceMeters: 10, alreadyBufferedOrInFlight: false },
      { shapeId: "z3", url: "u2", distanceMeters: 20, alreadyBufferedOrInFlight: false },
      { shapeId: "z4", url: "u3", distanceMeters: 30, alreadyBufferedOrInFlight: false },
    ];
    const result = selectNearbyPreloadShapes(candidates, 2);
    expect(result.targetZoneCount).toBe(3);
    expect(result.toStart.map((c) => c.shapeId)).toEqual(["z1", "z2", "z3"]);
  });
});

describe("residentBufferBudget", () => {
  test("in-flight URLs not yet resident each take a slot", () => {
    expect(residentBufferBudget({ maxUniqueBuffers: 3, residentUrls: ["a", "b", "c"], inFlightUrls: [] })).toBe(3);
    expect(residentBufferBudget({ maxUniqueBuffers: 3, residentUrls: ["a"], inFlightUrls: ["x"] })).toBe(2);
    expect(residentBufferBudget({ maxUniqueBuffers: 3, residentUrls: [], inFlightUrls: ["x", "y"] })).toBe(1);
  });

  test("a URL in flight on two zones counts once", () => {
    expect(residentBufferBudget({ maxUniqueBuffers: 3, residentUrls: [], inFlightUrls: ["x", "x"] })).toBe(2);
  });

  test("an in-flight URL that is already resident costs nothing extra", () => {
    expect(residentBufferBudget({ maxUniqueBuffers: 3, residentUrls: ["x"], inFlightUrls: ["x"] })).toBe(3);
  });

  test("never negative", () => {
    expect(residentBufferBudget({ maxUniqueBuffers: 3, residentUrls: [], inFlightUrls: ["w", "x", "y", "z"] })).toBe(0);
  });

  // Mirrors mapAudio.evictBuffers: each load evicts against the budget before
  // its decode starts, and no decode settles until all loads have started
  // (Preload / Play All). Peak = resident + in flight once they all land.
  test("concurrent loads cannot push peak decoded buffers past the cap", () => {
    let resident: CachedShapeEntry[] = ["far1", "far2", "far3"].map((url, i) => ({
      shapeId: url,
      url,
      isProtected: false,
      distanceMeters: 500 + i,
      lastAccessedAt: i,
    }));
    const inFlight: string[] = [];
    for (const incoming of ["near1", "near2", "near3"]) {
      const budget = residentBufferBudget({
        maxUniqueBuffers: MAX_CACHED_MAP_BUFFERS,
        residentUrls: resident.map((e) => e.url),
        inFlightUrls: [...inFlight, incoming],
      });
      const evicted = new Set(selectShapesToEvict(resident, budget));
      resident = resident.filter((e) => !evicted.has(e.shapeId));
      inFlight.push(incoming);
    }
    const peak = new Set([...resident.map((e) => e.url), ...inFlight]).size;
    expect(peak).toBeLessThanOrEqual(MAX_CACHED_MAP_BUFFERS);
    // The old fixed one-slot reserve let this reach 5 (2 resident + 3 decoding).
  });
});
