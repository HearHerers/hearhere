// Pure buffer-budget, range-culling, and nearby-preload selection logic for
// map rooms (#138). Kept free of DOM / AudioContext / Zustand imports so every
// eviction and hysteresis edge case can be unit-tested directly with `bun test`.

/**
 * Maximum number of unique decoded AudioBuffers retained in mapAudio at once.
 * Mirrors global.tsx's MAX_CACHED_BUFFERS (3): keeps the currently audible zone
 * plus the 1–2 nearest adjacent zones (~117 MB/track at 48 kHz stereo float32)
 * instead of pinning every visited zone for the session (which OOM-reloads
 * mobile Safari around ~300–500 MB).
 */
export const MAX_CACHED_MAP_BUFFERS = 3;

/**
 * Start playing (and fetching, if unloaded) once the listener is within
 * `falloffMeters + PLAY_ENTER_BUFFER_METERS` of a zone's edge (~7s of walking
 * lead before becoming audible at `falloffMeters`).
 */
export const PLAY_ENTER_BUFFER_METERS = 10;

/**
 * Hysteresis margin past `PLAY_ENTER_BUFFER_METERS` before pausing/culling a
 * locally playing zone. Prevents GPS jitter near the boundary from thrashing
 * play/pause while staying much tighter than the old `max(falloff * 3, 50m)`
 * window (which kept 6–10 silent zones "playing" in a compact venue).
 */
export const PLAY_EXIT_BUFFER_METERS = 20;

/**
 * Whether a zone should be locally active (loading/playing) given the
 * listener's distance to its edge. Uses a 10m/20m hysteresis band past the
 * audible falloff boundary so entering pre-warms playback smoothly without
 * keeping far-away silent zones alive.
 */
export function shouldPlayZoneInRange({
  distanceMeters,
  falloffMeters,
  isCurrentlyPlaying,
}: {
  distanceMeters: number;
  falloffMeters: number;
  isCurrentlyPlaying: boolean;
}): boolean {
  const safeFalloff = Math.max(0, falloffMeters);
  const threshold = safeFalloff + (isCurrentlyPlaying ? PLAY_EXIT_BUFFER_METERS : PLAY_ENTER_BUFFER_METERS);
  return distanceMeters <= threshold;
}

/**
 * How many unique decoded buffers may stay resident right now, so that once
 * every decode already in flight lands (including one about to start, which
 * the caller lists in `inFlightUrls`) the total stays within `maxUniqueBuffers`.
 *
 * A URL that is downloading/decoding but not yet resident will occupy a slot
 * when it settles, so it counts against the budget now. Without this, N loads
 * started together (Preload, Play All in a dense venue) each saw the same
 * resident set, each freed a single slot, and peak RAM reached
 * resident + N buffers before any post-decode cleanup ran.
 */
export function residentBufferBudget({
  maxUniqueBuffers,
  residentUrls,
  inFlightUrls,
}: {
  maxUniqueBuffers: number;
  residentUrls: Iterable<string>;
  inFlightUrls: Iterable<string>;
}): number {
  const resident = new Set(residentUrls);
  let pending = 0;
  for (const url of new Set(inFlightUrls)) {
    if (!resident.has(url)) pending++;
  }
  return Math.max(0, maxUniqueBuffers - pending);
}

export interface CachedShapeEntry {
  shapeId: string;
  url: string;
  /** Protected from eviction: currently playing, has a pending play, or audible. */
  isProtected: boolean;
  /** Distance from listener to shape edge in meters, or Infinity if unknown. */
  distanceMeters: number;
  /** Monotonic access sequence; higher = more recently used. */
  lastAccessedAt: number;
}

/**
 * Choose which buffered shapes to evict so the number of unique decoded track
 * URLs held in RAM stays within `maxUniqueBuffers`.
 *
 * Rules:
 *  - Never evict a protected shape (actively playing, pending play, or audible)
 *    or any URL shared with a protected shape (evicting only the non-protected
 *    sharer wouldn't free the underlying AudioBuffer).
 *  - Among evictable URLs, evict farthest from the listener first (keeping the
 *    nearest adjacent zones warm for instant walk-in).
 *  - Tie-break equal/unknown distances by LRU (lowest `lastAccessedAt` first).
 *  - When an evictable URL is shared by multiple non-protected shapes, evict
 *    all of them together so the AudioBuffer drops to zero references.
 */
export function selectShapesToEvict(entries: CachedShapeEntry[], maxUniqueBuffers: number): string[] {
  const cap = Math.max(0, maxUniqueBuffers);
  if (entries.length === 0) return [];

  // Group shapes by URL so shared AudioBuffers count once and are freed cleanly.
  const byUrl = new Map<
    string,
    {
      shapeIds: string[];
      isProtected: boolean;
      minDistance: number;
      maxLastAccessedAt: number;
    }
  >();

  for (const entry of entries) {
    const existing = byUrl.get(entry.url);
    if (!existing) {
      byUrl.set(entry.url, {
        shapeIds: [entry.shapeId],
        isProtected: entry.isProtected,
        minDistance: entry.distanceMeters,
        maxLastAccessedAt: entry.lastAccessedAt,
      });
    } else {
      existing.shapeIds.push(entry.shapeId);
      if (entry.isProtected) existing.isProtected = true;
      if (entry.distanceMeters < existing.minDistance) existing.minDistance = entry.distanceMeters;
      if (entry.lastAccessedAt > existing.maxLastAccessedAt) existing.maxLastAccessedAt = entry.lastAccessedAt;
    }
  }

  let uniqueCount = byUrl.size;
  if (uniqueCount <= cap) return [];

  // Evictable URLs sorted worst-first: farthest distance first, then oldest LRU.
  const evictable = Array.from(byUrl.values())
    .filter((group) => !group.isProtected)
    .sort((a, b) => {
      if (a.minDistance !== b.minDistance) {
        return b.minDistance - a.minDistance;
      }
      return a.maxLastAccessedAt - b.maxLastAccessedAt;
    });

  const toEvict: string[] = [];
  for (const group of evictable) {
    if (uniqueCount <= cap) break;
    toEvict.push(...group.shapeIds);
    uniqueCount--;
  }

  return toEvict;
}

export interface PreloadCandidate {
  shapeId: string;
  url: string;
  distanceMeters: number;
  alreadyBufferedOrInFlight: boolean;
}

/**
 * Select the nearest zones to preload within the buffer budget `maxUniqueBuffers`.
 * Counts distinct URLs so preloading never kicks off more decodes than the cache
 * can actually retain (preventing the old "Preload all 14 zones → instant Safari
 * OOM" failure mode).
 */
export function selectNearbyPreloadShapes(
  candidates: PreloadCandidate[],
  maxUniqueBuffers: number
): { toStart: PreloadCandidate[]; alreadyLoadedCount: number; targetZoneCount: number } {
  const cap = Math.max(0, maxUniqueBuffers);
  if (candidates.length === 0 || cap === 0) {
    return { toStart: [], alreadyLoadedCount: 0, targetZoneCount: 0 };
  }

  const sorted = [...candidates].sort((a, b) => a.distanceMeters - b.distanceMeters);
  const selectedUrls = new Set<string>();
  const toStart: PreloadCandidate[] = [];
  let alreadyLoadedCount = 0;
  let targetZoneCount = 0;

  for (const candidate of sorted) {
    const isNewUrl = !selectedUrls.has(candidate.url);
    if (isNewUrl && selectedUrls.size >= cap) {
      break;
    }
    selectedUrls.add(candidate.url);
    targetZoneCount++;
    if (candidate.alreadyBufferedOrInFlight) {
      alreadyLoadedCount++;
    } else {
      toStart.push(candidate);
    }
  }

  return { toStart, alreadyLoadedCount, targetZoneCount };
}
