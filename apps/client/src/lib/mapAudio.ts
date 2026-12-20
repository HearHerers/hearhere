// Per-shape Web Audio engine for map rooms. Each shape gets one
// AudioBufferSourceNode → proximityGain → masterGain → destination chain.
//
// Scheduling math + buffer loading delegate to globalStore so map rooms inherit
// beatsync's NTP offset, output-latency compensation, and decode pipeline exactly —
// the only thing we add on top is per-shape storage (multiple parallel chains).

import { audioContextManager } from "@/lib/audioContextManager";
import { backgroundKeepalive } from "@/lib/backgroundKeepalive";
import { distanceToShapeEdgeMeters } from "@/lib/geo";
import {
  MAX_CACHED_MAP_BUFFERS,
  residentBufferBudget,
  selectNearbyPreloadShapes,
  selectShapesToEvict,
  shouldPlayZoneInRange,
  type CachedShapeEntry,
  type PreloadCandidate,
} from "@/lib/mapAudioCache";
import type { Mp3TrackMeta } from "@/lib/mp3Parser";
import { canStreamAudio, probeStreamableMp3, StreamingZonePlayer } from "@/lib/streamingZonePlayer";
import { extractFileNameFromUrl } from "@/lib/utils";
import { computeScheduleTiming, downloadBufferFromURL, resolveAudioUrl, useGlobalStore } from "@/store/global";
import { useMapStore } from "@/store/map";
import { onLocalPlayRequest, sendWSRequest } from "@/utils/ws";
import { epochNow, ClientActionEnum, MAIN_CONTEXT_ID, MAP_CONSTANTS } from "@beatsync/shared";
import { toast } from "sonner";

// Minimum lead time we want between calling source.start() and the audio thread
// actually starting playback. Below this, start() is racy and tabs drift by a few ms
// from each other. Mirrors the 50ms threshold beatsync's schedulePlay uses.
const MIN_SCHEDULE_LEAD_MS = 50;
// When we're genuinely late (network/decode), how much extra delay to ask the audio
// thread for so the start lands sample-accurately. The buffer offset is advanced by
// the same amount so the playback position still tracks the server's timeline.
const LATE_RETRY_DELAY_MS = 250;
// Pause before the single download/decode retry, so a transient network or
// storage hiccup has a moment to clear before we re-request the same URL.
const DOWNLOAD_RETRY_DELAY_MS = 1000;

// Track name for user-facing errors. extractFileNameFromUrl strips the R2
// timestamp suffix but throws on URLs without a path segment — fall back to
// the raw URL rather than crash an error path.
function trackNameFromUrl(url: string): string {
  try {
    return extractFileNameFromUrl(url);
  } catch {
    return url;
  }
}

interface ShapeChain {
  buffer?: AudioBuffer;
  bufferPromise?: Promise<AudioBuffer>; // in-flight whole-buffer decode (#138 fallback)
  /** Streaming MP3 metadata (tiny ~100 B; zero PCM held while idle) (#140). */
  streamMeta?: Mp3TrackMeta;
  /** In-flight 16 KB Range header probe for streaming eligibility. */
  probePromise?: Promise<Mp3TrackMeta | null>;
  /** Active WebCodecs + AudioWorklet ring-buffer stream player (#140). */
  streamPlayer?: StreamingZonePlayer;
  /** Playback (streams or buffer sources) being replaced by a reschedule. It
   *  keeps sounding until the replacement locks its start time, then stops at
   *  exactly that frame. */
  retiring: Retiring[];
  url?: string; // URL the CURRENT buffer/streamMeta actually belongs to
  requestedUrl?: string; // latest URL asked for; leads `url` while a load/probe is in flight
  // Live download progress (bytes) of the in-flight fetch. Present only while
  // the response is streaming in and carried a content-length; sits at 100%
  // through the decode phase, cleared when the load settles either way.
  loadProgress?: { loaded: number; total: number };
  sourceNode?: AudioBufferSourceNode;
  proximityGain: GainNode; // 0..1 controlled by GPS distance
  lastGain: number; // latest proximity gain (0..1) for eviction protection
  lastAccessedAt: number; // monotonic access sequence for LRU tie-breaking
  hasKeepalive: boolean; // tracks balanced acquire/release on backgroundKeepalive
  // A play() that arrived before the buffer was ready (typical for late joiners who
  // get a unicast SCHEDULED_ACTION/PLAY in the initial burst without a prior LOAD).
  // Re-invoked from loadAudioForShape() once decode completes.
  pendingPlay?: { audioSource: string; trackTimeSeconds: number; targetServerTime: number; playbackRate: number };
  // Diagnostics: what we last scheduled, so getDebugInfo can compare actual vs
  // intended playback position across tabs.
  lastSchedule?: {
    startedAtCtxTime: number; // audioContext.currentTime when source.start() was called
    startedAtOffset: number; // the second arg to source.start (track position at start)
    targetServerTime: number; // server time the play was scheduled for
    requestedTrackTime: number; // trackTimeSeconds the server requested
    playbackRate: number; // tempo-sync rate; buffer advances at rate × wall-clock
    path: "on-time" | "late"; // which branch playShape took
    // NTP / latency snapshot at the time of scheduling — useful for diagnosing why
    // a tab landed at the wrong wall time. If offsetEstimateMs / outputLatencyMs
    // differ between tabs at schedule time, drift follows.
    offsetEstimateMs: number;
    outputLatencyMs: number;
    isSynced: boolean;
  };
}

const chains = new Map<string, ShapeChain>();
let accessSeq = 0;

function touchChain(chain: ShapeChain): void {
  chain.lastAccessedAt = ++accessSeq;
}

function getOrCreateChain(shapeId: string): ShapeChain {
  const existing = chains.get(shapeId);
  if (existing) return existing;
  const ctx = audioContextManager.getContext();
  const gain = ctx.createGain();
  gain.gain.value = 0;
  // Connect to beatsync's input node (the head of low-pass → master-gain → destination)
  // so map-room audio inherits the room's low-pass + master volume controls just like
  // audio-room playback does.
  gain.connect(audioContextManager.getInputNode());
  const chain: ShapeChain = {
    proximityGain: gain,
    lastGain: 0,
    lastAccessedAt: ++accessSeq,
    hasKeepalive: false,
    retiring: [],
  };
  chains.set(shapeId, chain);
  return chain;
}

// Lock-screen Pause mutes THIS device only (it must not pause the room for
// everyone). While set, playShape refuses to start anything, so the next GPS
// tick's range-resume or a server PLAY can't silently undo the pause. Cleared by
// lock-screen Play, or by this device sending a play request from the app.
let lockScreenPaused = false;

function handleLockScreenPause(): void {
  lockScreenPaused = true;
  for (const id of Array.from(chains.keys())) pauseShape(id);
}

function clearLockScreenPause(): void {
  if (!lockScreenPaused) return;
  lockScreenPaused = false;
  resumeFromServerState();
}

/** Restart every in-range zone the server says is playing, at its server timeline. */
function resumeFromServerState(): void {
  for (const p of useGlobalStore.getState().playlists.values()) {
    const pb = p.playbackState;
    if (pb?.type !== "playing" || !pb.audioSource) continue;
    if (isShapePlaying(p.id) || !isShapeInRange(p.id)) continue;
    playShape(p.id, pb.audioSource, pb.trackPositionSeconds, pb.serverTimeToExecute, pb.playbackRate ?? 1);
  }
}

backgroundKeepalive.setHandlers({ onPause: handleLockScreenPause, onPlay: clearLockScreenPause });
onLocalPlayRequest(clearLockScreenPause);

function acquireChainKeepalive(chain: ShapeChain): void {
  if (chain.hasKeepalive) return;
  chain.hasKeepalive = true;
  backgroundKeepalive.acquire();
}

function releaseChainKeepalive(chain: ShapeChain): void {
  if (!chain.hasKeepalive) return;
  chain.hasKeepalive = false;
  backgroundKeepalive.release();
}

/** Playback that is on its way out: cut at a ctx time, or right now. */
interface Retiring {
  stopAt(ctxTime: number): void;
  stop(): void;
}

function retiringBufferSource(source: AudioBufferSourceNode): Retiring {
  return {
    stopAt(ctxTime) {
      source.onended = () => source.disconnect();
      try {
        source.stop(ctxTime);
      } catch {
        stopSource(source);
      }
    },
    stop: () => stopSource(source),
  };
}

/** Move whatever is sounding now (stream or buffer source) into `retiring`. */
function retireCurrent(chain: ShapeChain): void {
  if (chain.streamPlayer) chain.retiring.push(chain.streamPlayer);
  chain.streamPlayer = undefined;
  if (chain.sourceNode) chain.retiring.push(retiringBufferSource(chain.sourceNode));
  chain.sourceNode = undefined;
}

/** Stop the active stream and everything still handing over, immediately. */
function stopAllStreams(chain: ShapeChain): void {
  chain.streamPlayer?.stop();
  chain.streamPlayer = undefined;
  for (const r of chain.retiring) r.stop();
  chain.retiring = [];
}

/** Hand over at `ctxTime`: everything still sounding on this chain from before
 *  stops at exactly that frame. */
function retireAllAt(chain: ShapeChain, ctxTime: number): void {
  for (const r of chain.retiring) r.stopAt(ctxTime);
  chain.retiring = [];
}

function isChainReadyForUrl(chain: ShapeChain, url: string): boolean {
  return chain.url === url && (!!chain.streamMeta || !!chain.buffer);
}

function chainDurationSec(chain: ShapeChain): number | undefined {
  return chain.streamMeta?.durationSec ?? chain.buffer?.duration;
}

/** Reuse an already-decoded AudioBuffer if another shape currently holds the same URL. */
function findBufferedByUrl(url: string): AudioBuffer | undefined {
  for (const chain of chains.values()) {
    if (chain.url === url && chain.buffer) return chain.buffer;
  }
  return undefined;
}

/**
 * Evict farthest / least-recently-used non-playing zone buffers so unique
 * decoded AudioBuffers stay within MAX_CACHED_MAP_BUFFERS once every decode
 * already in flight lands, including `incomingUrl`, a decode about to start.
 * Gain nodes remain wired so re-entering an evicted zone cleanly re-fetches (#138).
 */
function evictBuffers(opts: { incomingUrl?: string; protectShapeIds?: Set<string> } = {}): number {
  const { ownPosition, shapes } = useMapStore.getState();
  const entries: CachedShapeEntry[] = [];
  // A decode about to start counts like one in flight; if another zone is
  // already decoding the same URL the two share one slot.
  const inFlightUrls: string[] = opts.incomingUrl ? [opts.incomingUrl] : [];

  for (const [shapeId, chain] of chains.entries()) {
    if (chain.bufferPromise && chain.requestedUrl) inFlightUrls.push(chain.requestedUrl);
    if (!chain.buffer || !chain.url) continue;
    const shape = shapes.get(shapeId);
    const distanceMeters = ownPosition && shape ? distanceToShapeEdgeMeters(ownPosition, shape) : Infinity;
    const isProtected =
      !!chain.sourceNode || !!chain.pendingPlay || chain.lastGain > 0 || (opts.protectShapeIds?.has(shapeId) ?? false);
    entries.push({
      shapeId,
      url: chain.url,
      isProtected,
      distanceMeters,
      lastAccessedAt: chain.lastAccessedAt,
    });
  }

  const maxUnique = residentBufferBudget({
    maxUniqueBuffers: MAX_CACHED_MAP_BUFFERS,
    residentUrls: entries.map((e) => e.url),
    inFlightUrls,
  });
  const evictedIds = selectShapesToEvict(entries, maxUnique);
  if (evictedIds.length === 0) return 0;

  for (const shapeId of evictedIds) {
    const chain = chains.get(shapeId);
    if (!chain) continue;
    chain.buffer = undefined;
    chain.url = undefined;
    if (!chain.bufferPromise) {
      chain.requestedUrl = undefined;
    }
  }
  console.log(`[mapAudio] Evicted ${evictedIds.length} zone buffer(s) (budget=${MAX_CACHED_MAP_BUFFERS})`);
  return evictedIds.length;
}

/**
 * Fetch + decode an audio source for a shape. Uses beatsync's downloadBufferFromURL
 * helper so map rooms share the same fetch / decode pipeline as the audio room.
 * Sends AUDIO_SOURCE_LOADED to the server when ready so the per-shape load gate
 * can advance.
 */
async function loadAudioForShape(
  shapeId: string,
  url: string,
  opts?: { protectShapeIds?: Set<string>; forceWholeBuffer?: boolean }
): Promise<void> {
  const chain = getOrCreateChain(shapeId);
  touchChain(chain);
  if (!opts?.forceWholeBuffer && isChainReadyForUrl(chain, url)) {
    notifyLoaded(shapeId, url, chainDurationSec(chain));
    return;
  }

  // Same URL already downloading or probing — don't start a duplicate fetch.
  if (chain.requestedUrl === url && (chain.bufferPromise || chain.probePromise)) return;

  // Streaming path (#140): probe 16 KB MP3 header + WebCodecs support first.
  // If eligible, we skip whole-file download/decode entirely (~4 MB active PCM
  // vs ~117 MB) and become ready in ~50ms. Non-MP3 / iOS ≤ 18 / non-206 servers
  // return null and fall right through to #138's bounded whole-buffer path.
  if (!opts?.forceWholeBuffer && canStreamAudio()) {
    chain.requestedUrl = url;
    const probe = probeStreamableMp3(resolveAudioUrl(url));
    chain.probePromise = probe;
    const meta = await probe;
    if (chain.probePromise === probe) chain.probePromise = undefined;
    if (chains.get(shapeId)?.requestedUrl !== url) return;

    if (meta) {
      // Clear any stale whole-track PCM buffer from a previous track on this zone.
      if (!chain.sourceNode) chain.buffer = undefined;
      chain.streamMeta = meta;
      chain.url = url;
      touchChain(chain);
      useGlobalStore.getState().setTrackDuration(url, meta.durationSec);
      notifyLoaded(shapeId, url, meta.durationSec);

      if (chain.pendingPlay && chain.pendingPlay.audioSource === url) {
        const { audioSource, trackTimeSeconds, targetServerTime, playbackRate } = chain.pendingPlay;
        chain.pendingPlay = undefined;
        playShape(shapeId, audioSource, trackTimeSeconds, targetServerTime, playbackRate);
      }
      return;
    }
  }

  // Fallback whole-buffer path (#138): clear any stale streamMeta for this zone.
  chain.streamMeta = undefined;

  // Deduplicate across shapes: if another zone already holds the decoded
  // AudioBuffer for this URL, share it with zero network/RAM cost.
  const sharedBuffer = findBufferedByUrl(url);
  if (sharedBuffer) {
    chain.buffer = sharedBuffer;
    chain.url = url;
    chain.requestedUrl = url;
    useGlobalStore.getState().setTrackDuration(url, sharedBuffer.duration);
    notifyLoaded(shapeId, url, sharedBuffer.duration);
    if (chain.pendingPlay && chain.pendingPlay.audioSource === url) {
      const { audioSource, trackTimeSeconds, targetServerTime, playbackRate } = chain.pendingPlay;
      chain.pendingPlay = undefined;
      playShape(shapeId, audioSource, trackTimeSeconds, targetServerTime, playbackRate);
    }
    return;
  }

  // Release any stale non-playing buffer on this shape before fetching a new
  // track, and free a slot in the global map budget BEFORE decoding so peak
  // RAM doesn't spike to (MAX + 1) × ~117 MB on mobile Safari (#138).
  if (!chain.sourceNode && chain.buffer && chain.url !== url) {
    chain.buffer = undefined;
    chain.url = undefined;
  }
  const protectedIds = new Set(opts?.protectShapeIds);
  protectedIds.add(shapeId);
  evictBuffers({ incomingUrl: url, protectShapeIds: protectedIds });

  // One delayed retry absorbs transient download failures (flaky network,
  // storage hiccup); a second consecutive failure falls through to the catch
  // below and is surfaced instead of leaving the zone silently "playing".
  // onProgress feeds the load-status UI (bottom bar / zone header) — on slow
  // connections the download IS the wait, so surface how far along it is. A
  // retry's progress restarts from 0, which is honest.
  const attemptDownload = () =>
    downloadBufferFromURL({
      url,
      onProgress: (loaded, total) => {
        chain.loadProgress = { loaded, total };
      },
    }).then((r) => r.audioBuffer);
  const decode = attemptDownload().catch(async (err) => {
    console.warn(`[mapAudio] download/decode failed for shape ${shapeId}, retrying once`, err);
    await new Promise((resolve) => setTimeout(resolve, DOWNLOAD_RETRY_DELAY_MS));
    return attemptDownload();
  });

  // Mark this as the latest requested URL, but DON'T touch chain.url yet — that
  // names the track the current buffer actually holds, and until decode finishes
  // the buffer is still the previous track's. Setting chain.url early is what let
  // a scheduled PLAY play the stale buffer while the UI showed the new track (#97).
  chain.requestedUrl = url;
  chain.bufferPromise = decode;
  try {
    const buffer = await decode;
    if (chains.get(shapeId)?.requestedUrl !== url) {
      // A newer load superseded this one before decode finished — drop it.
      return;
    }
    chain.buffer = buffer;
    chain.url = url; // buffer and its URL now agree
    touchChain(chain);
    // Record lightweight duration metadata in globalStore (without pinning the
    // ~117 MB AudioBuffer there, which would defeat #138 eviction).
    useGlobalStore.getState().setTrackDuration(url, buffer.duration);
    notifyLoaded(shapeId, url, buffer.duration);

    // If a play() arrived while we were decoding (late-join resume), re-fire it now
    // that the buffer is ready. Only honor it if the URL still matches the pending
    // play's source — otherwise a newer play has superseded it.
    if (chain.pendingPlay && chain.pendingPlay.audioSource === url) {
      const { audioSource, trackTimeSeconds, targetServerTime, playbackRate } = chain.pendingPlay;
      chain.pendingPlay = undefined;
      playShape(shapeId, audioSource, trackTimeSeconds, targetServerTime, playbackRate);
    }

    // Re-enforce the cap in case concurrent decodes settled together.
    evictBuffers({ protectShapeIds: protectedIds });
  } catch (err) {
    console.error(`[mapAudio] decode failed for shape ${shapeId}`, err);
    // Surface the failure — without this the zone shows "playing" while its
    // pendingPlay never fires and stays silent with no explanation. Skip the
    // toast when a newer load superseded this one (its outcome is moot).
    if (chains.get(shapeId)?.requestedUrl === url) {
      // decodeAudioData rejects with a DOMException (EncodingError) — that
      // means the bytes arrived but this browser can't decode the format.
      const reason =
        err instanceof DOMException
          ? "this browser can't decode the file format"
          : err instanceof Error
            ? err.message
            : "download failed";
      toast.error(`Can't play "${trackNameFromUrl(url)}" — ${reason}`);
    }
  } finally {
    if (chain.bufferPromise === decode) {
      chain.bufferPromise = undefined;
      chain.loadProgress = undefined;
    }
  }
}

function notifyLoaded(shapeId: string, url: string, durationSec?: number): void {
  const ws = useGlobalStore.getState().socket;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  // shapeId IS the contextId — every shape owns a playlist context with id =
  // shape.id, so the per-context load gate keys on the same string.
  // durationSec (the decoded buffer's length) lets the server duration-verify
  // beatgrid matches for this track.
  sendWSRequest({
    ws,
    request: {
      type: ClientActionEnum.enum.AUDIO_SOURCE_LOADED,
      source: { url, ...(durationSec !== undefined && durationSec > 0 && { durationSec }) },
      contextId: shapeId,
    },
  });
}

/** Stop + disconnect a source immediately, tolerating already-stopped nodes. */
function stopSource(source: AudioBufferSourceNode | undefined): void {
  if (!source) return;
  source.onended = null;
  try {
    source.stop();
  } catch {
    /* already stopped */
  }
  source.disconnect();
}

/**
 * Schedule playback of a shape at the given server-time. Uses globalStore's
 * computeScheduleTiming so the math (NTP offset + nudge + output-latency
 * compensation + clamping) is identical to audio-room scheduling.
 *
 * playbackRate ≠ 1 = zone beat-matching (SYNC_ZONES): the buffer position
 * advances at rate × wall-clock, so every conversion between elapsed wall time
 * and buffer offset below must scale by the rate.
 */
function playShape(
  shapeId: string,
  audioSource: string,
  trackTimeSeconds: number,
  targetServerTime: number,
  playbackRate: number = 1
): void {
  const chain = getOrCreateChain(shapeId);
  touchChain(chain);

  // Track not ready (neither stream metadata nor whole AudioBuffer). Stash the
  // play parameters; loadAudioForShape will replay once probe/decode completes.
  if (!isChainReadyForUrl(chain, audioSource)) {
    // Switching to a different track: stop any current playback NOW. Otherwise it
    // keeps playing audibly while the new track loads (#97).
    if (chain.url !== audioSource) {
      if (chain.sourceNode) {
        stopSource(chain.sourceNode);
        chain.sourceNode = undefined;
      }
      stopAllStreams(chain);
      releaseChainKeepalive(chain);
    }
    chain.pendingPlay = { audioSource, trackTimeSeconds, targetServerTime, playbackRate };
    void loadAudioForShape(shapeId, audioSource);
    return;
  }

  // Lock-screen Pause holds this device silent until the user resumes it.
  if (lockScreenPaused) return;

  // NTP not synced yet (typical for a freshly-opened tab). Scheduling now would use
  // a stale offsetEstimate and land at the wrong wall time. Poll for sync, then re-fire.
  if (!useGlobalStore.getState().isSynced) {
    chain.pendingPlay = { audioSource, trackTimeSeconds, targetServerTime, playbackRate };
    waitForNtpSyncThenReplay(shapeId);
    return;
  }

  // AudioContext is suspended until the user makes a gesture. While suspended,
  // ctx.currentTime DOES NOT ADVANCE (Web Audio spec). If we call source.start(t)
  // now, the source won't actually play until t units of ctx-time have elapsed *after*
  // resume — which means audible playback is delayed by however long the context
  // remained suspended. That's the late-join-drift bug: new tab opens, server sends
  // the resume PLAY, NTP syncs, decode finishes, schedule is computed correctly, then
  // we wait for the user to click → context resumes → playback is N seconds late.
  //
  // Defer scheduling until the context is running. The autoplay-unlock effect in
  // MapRoom calls resume() on the first user gesture; once it fires, the statechange
  // listener below re-invokes playShape with the original args.
  if (audioContextManager.getContext().state !== "running") {
    chain.pendingPlay = { audioSource, trackTimeSeconds, targetServerTime, playbackRate };
    waitForAudioContextRunningThenReplay(shapeId);
    return;
  }

  chain.pendingPlay = undefined;

  const ctx = audioContextManager.getContext();
  // Zone loop semantics (#99): "loop" loops the whole PLAYLIST, not one song.
  //  - A single-track looping zone loops seamlessly (gapless) — no advance needed.
  //  - A multi-track zone (or a non-looping zone) plays each track once and
  //    advances on end (wrapping to the top iff loop).
  const playlistNow = useGlobalStore.getState().playlists.get(shapeId);
  const trackCount = playlistNow?.tracks.length ?? 1;
  const zoneLoops = playlistNow?.loop ?? false;
  const shouldLoopSingleTrack = trackCount <= 1 && zoneLoops;

  // Beatsync's exact scheduling logic, shared across streaming and whole-buffer paths.
  const { waitSeconds, rawWaitMs, outputLatencyMs } = computeScheduleTiming(targetServerTime);
  const duration = chainDurationSec(chain) ?? 0;
  const state = useGlobalStore.getState();

  let startAt: number;
  let offsetRaw: number;
  let path: "on-time" | "late";

  if (rawWaitMs >= MIN_SCHEDULE_LEAD_MS) {
    startAt = ctx.currentTime + waitSeconds;
    offsetRaw = trackTimeSeconds;
    path = "on-time";
  } else {
    const effectiveOffsetMs = state.offsetEstimate + state.nudgeOffsetMs;
    const elapsedSinceTargetMs = epochNow() + effectiveOffsetMs - targetServerTime;
    startAt = ctx.currentTime + LATE_RETRY_DELAY_MS / 1000;
    offsetRaw =
      trackTimeSeconds + (playbackRate * (elapsedSinceTargetMs + LATE_RETRY_DELAY_MS + outputLatencyMs)) / 1000;
    path = "late";
  }

  // Wrap into the track's range.
  const offset = duration > 0 ? ((offsetRaw % duration) + duration) % duration : 0;

  // ── Streaming path (#140: WebCodecs AudioDecoder + AudioWorklet ring buffer) ──
  if (chain.streamMeta && chain.url === audioSource) {
    // Reschedule (seek, SYNC_ZONES tempo change, restart): whatever is playing
    // now keeps playing until the new stream's first sample, so the handover
    // is gapless like the whole-buffer path's source.stop(startAt). The
    // replacement only knows its real start once its first chunk is decoded
    // (it may push the start later on a slow fetch), so the cut happens in
    // onScheduled below, not here.
    retireCurrent(chain);

    const player = new StreamingZonePlayer(ctx, chain.proximityGain);
    chain.streamPlayer = player;
    acquireChainKeepalive(chain);

    chain.lastSchedule = {
      startedAtCtxTime: startAt,
      startedAtOffset: offset,
      targetServerTime,
      requestedTrackTime: trackTimeSeconds,
      playbackRate,
      path,
      offsetEstimateMs: state.offsetEstimate,
      outputLatencyMs,
      isSynced: state.isSynced,
    };

    void player.start({
      resolvedUrl: resolveAudioUrl(audioSource),
      meta: chain.streamMeta,
      startAtCtxTime: startAt,
      offsetSec: offset,
      playbackRate,
      loop: shouldLoopSingleTrack,
      onScheduled: (ctxTime) => {
        if (chain.streamPlayer === player) retireAllAt(chain, ctxTime);
      },
      onStartAdjusted: (adjustedStartAt, adjustedOffset) => {
        if (chain.streamPlayer === player && chain.lastSchedule) {
          chain.lastSchedule = {
            ...chain.lastSchedule,
            startedAtCtxTime: adjustedStartAt,
            startedAtOffset: adjustedOffset,
          };
        }
      },
      onEnded: !shouldLoopSingleTrack
        ? () => {
            if (chain.streamPlayer === player) {
              chain.streamPlayer = undefined;
              releaseChainKeepalive(chain);
              advanceZonePlaylist(shapeId);
            }
          }
        : undefined,
      onRuntimeError: () => {
        if (chain.streamPlayer !== player) return;
        // The replacement never became audible: cut anything still handing
        // over now, the whole-buffer fallback will take its place.
        retireAllAt(chain, ctx.currentTime);
        chain.streamPlayer = undefined;
        chain.streamMeta = undefined;
        chain.url = undefined;
        releaseChainKeepalive(chain);
        // Transparent runtime fallback to #138 whole-buffer decode.
        chain.pendingPlay = { audioSource, trackTimeSeconds, targetServerTime, playbackRate };
        void loadAudioForShape(shapeId, audioSource, { forceWholeBuffer: true });
      },
    });
    return;
  }

  // ── Fallback whole-buffer path (#138: AudioBufferSourceNode) ──
  if (!chain.buffer) return;
  // Any stream on this chain hands over at the buffer source's start (below).
  if (chain.streamPlayer) chain.retiring.push(chain.streamPlayer);
  chain.streamPlayer = undefined;

  // Previous source (reschedules: track change, seek, SYNC_ZONES). Don't stop it
  // yet — it keeps playing until the new schedule's start moment so reschedules
  // are gapless; we stop it at exactly startAt below.
  const oldSource = chain.sourceNode;
  chain.sourceNode = undefined;

  const source = audioContextManager.createBufferSource();
  source.buffer = chain.buffer;
  source.loop = shouldLoopSingleTrack;
  source.playbackRate.value = playbackRate; // beat-sync tempo (SYNC_ZONES); 1 = normal
  source.connect(chain.proximityGain);

  try {
    source.start(startAt, offset);
  } catch (err) {
    console.error(`[mapAudio] failed to start shape ${shapeId}`, err);
    stopSource(oldSource); // new source failed — don't leave the old one orphaned
    stopAllStreams(chain);
    releaseChainKeepalive(chain);
    return;
  }
  retireAllAt(chain, startAt);
  // Hand over at the exact moment the new source begins (sample-accurate,
  // audio-thread timed) so reschedules/syncs are gapless.
  if (oldSource) {
    oldSource.onended = () => oldSource.disconnect();
    try {
      oldSource.stop(startAt);
    } catch {
      stopSource(oldSource); // already stopped
    }
  }
  chain.sourceNode = source;
  acquireChainKeepalive(chain);
  // Non-seamless sources advance the playlist when they finish (#99). Seamless
  // single-track loops (source.loop === true) never end, so no handler.
  if (!source.loop) {
    source.onended = () => {
      if (chain.sourceNode === source) {
        chain.sourceNode = undefined;
        releaseChainKeepalive(chain);
        advanceZonePlaylist(shapeId);
      }
    };
  }
  chain.lastSchedule = {
    startedAtCtxTime: startAt,
    startedAtOffset: offset,
    targetServerTime,
    requestedTrackTime: trackTimeSeconds,
    playbackRate,
    path,
    offsetEstimateMs: state.offsetEstimate,
    outputLatencyMs,
    isSynced: state.isSynced,
  };
}

/**
 * A zone track finished playing — advance to the next track in the zone's
 * playlist (#99). Wraps to the top only if the zone's loop flag is set; a
 * non-looping zone stops at the end of its playlist.
 *
 * Every in-range client runs this at ~the same instant (they all started the
 * track at the same server time), so they all broadcast the next PLAY. The
 * server collapses the duplicate requests (last-write-wins in the play batch),
 * exactly like the audio room's onended → skipToNextTrack → broadcastPlay path.
 * Clients that are range-culled tore their source down (no onended), so a zone
 * only advances while at least one listener is near it.
 */
function advanceZonePlaylist(shapeId: string): void {
  const chain = chains.get(shapeId);
  if (!chain) return;

  const state = useGlobalStore.getState();
  const playlist = state.playlists.get(shapeId);
  if (!playlist || playlist.tracks.length === 0) return;

  const idx = playlist.tracks.findIndex((t) => t.url === chain.url);
  let nextIdx = idx + 1;
  if (nextIdx >= playlist.tracks.length) {
    if (!playlist.loop) return; // end of a non-looping playlist → stop
    nextIdx = 0;
  }
  const nextUrl = playlist.tracks[nextIdx]?.url;
  if (!nextUrl) return;

  const ws = state.socket;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  sendWSRequest({
    ws,
    request: {
      type: ClientActionEnum.enum.PLAY,
      contextId: shapeId,
      audioSource: nextUrl,
      trackTimeSeconds: 0,
    },
  });
}

/**
 * Stop a shape's local playback.
 *
 * `holdKeepalive`: for range-cull pauses (walked out of earshot while the zone
 * is still playing for the room). Keeping the background keepalive held means
 * a screen-off phone keeps its media-playback status between zones, so audio
 * can resume when the listener walks back in. Server pauses, lock-screen
 * pauses and unloads release it.
 */
function pauseShape(shapeId: string, opts?: { holdKeepalive?: boolean }): void {
  const chain = chains.get(shapeId);
  if (!chain) return;
  // Clear any pending play that's waiting on decode / NTP / autoplay-unlock.
  // Without this, pressing pause during the URL-change decode interval would
  // let the queued play fire once decode finishes — audio plays despite the
  // user having paused. Also clear the NTP / context-state waiters so they
  // don't trigger after pause.
  chain.pendingPlay = undefined;
  const ntpWaiter = ntpWaiters.get(shapeId);
  if (ntpWaiter) {
    clearInterval(ntpWaiter);
    ntpWaiters.delete(shapeId);
  }
  const ctxWaiter = ctxWaiters.get(shapeId);
  if (ctxWaiter) {
    audioContextManager.getContext().removeEventListener("statechange", ctxWaiter);
    ctxWaiters.delete(shapeId);
  }
  if (chain.sourceNode) {
    stopSource(chain.sourceNode);
    chain.sourceNode = undefined;
  }
  stopAllStreams(chain);
  if (!opts?.holdKeepalive) releaseChainKeepalive(chain);
}

/**
 * Set the proximity gain for a shape (0..1). Uses linearRampToValueAtTime with a
 * short ramp to avoid zipper noise on rapid GPS updates.
 */
function setProximityGain(shapeId: string, gain: number): void {
  const chain = getOrCreateChain(shapeId);
  const ctx = audioContextManager.getContext();
  const clamped = Math.max(0, Math.min(1, gain));
  chain.lastGain = clamped;
  const param = chain.proximityGain.gain;
  param.cancelScheduledValues(ctx.currentTime);
  param.setValueAtTime(param.value, ctx.currentTime);
  param.linearRampToValueAtTime(clamped, ctx.currentTime + MAP_CONSTANTS.PROXIMITY_GAIN_RAMP_SECONDS);
}

function unloadShape(shapeId: string): void {
  const chain = chains.get(shapeId);
  if (!chain) return;
  pauseShape(shapeId);
  chain.proximityGain.disconnect();
  chains.delete(shapeId);
  useMapStore.getState().setShapeAudioChain(shapeId, undefined);
}

/** Replay a shape's pending play once it's stored. Used by both the NTP and the
 *  AudioContext-state gates so they share one re-entry point. */
function replayPendingPlay(shapeId: string): void {
  const chain = chains.get(shapeId);
  if (!chain?.pendingPlay) return;
  // Carry playbackRate through the replay — dropping it here reset beat-synced
  // zones (rate ≠ 1) to normal speed when a play resumed via the NTP or
  // autoplay-unlock gates.
  const { audioSource, trackTimeSeconds, targetServerTime, playbackRate } = chain.pendingPlay;
  chain.pendingPlay = undefined;
  playShape(shapeId, audioSource, trackTimeSeconds, targetServerTime, playbackRate);
}

/**
 * Poll the global store every 100ms until NTP is synced, then re-fire the pending
 * play for the given shape. Each shape can have at most one pending wait at a time.
 */
const ntpWaiters = new Map<string, ReturnType<typeof setInterval>>();
function waitForNtpSyncThenReplay(shapeId: string): void {
  if (ntpWaiters.has(shapeId)) return;
  const id = setInterval(() => {
    if (!useGlobalStore.getState().isSynced) return;
    clearInterval(id);
    ntpWaiters.delete(shapeId);
    replayPendingPlay(shapeId);
  }, 100);
  ntpWaiters.set(shapeId, id);
}

/**
 * Listen for the AudioContext to transition to "running" (which happens after the
 * first user gesture unlocks autoplay), then re-fire the pending play. We attach a
 * statechange listener per shape — once it fires for any shape, all pending shapes
 * become eligible, but we keep them per-shape so the cleanup is straightforward.
 */
const ctxWaiters = new Map<string, () => void>();
function waitForAudioContextRunningThenReplay(shapeId: string): void {
  if (ctxWaiters.has(shapeId)) return;
  const ctx = audioContextManager.getContext();
  const handler = () => {
    if (ctx.state !== "running") return;
    ctx.removeEventListener("statechange", handler);
    ctxWaiters.delete(shapeId);
    replayPendingPlay(shapeId);
  };
  ctx.addEventListener("statechange", handler);
  ctxWaiters.set(shapeId, handler);
}

function reset(): void {
  for (const id of ntpWaiters.values()) clearInterval(id);
  ntpWaiters.clear();
  const ctx = audioContextManager.getContext();
  for (const handler of ctxWaiters.values()) ctx.removeEventListener("statechange", handler);
  ctxWaiters.clear();
  for (const shapeId of Array.from(chains.keys())) unloadShape(shapeId);
  lockScreenPaused = false;
  backgroundKeepalive.reset();
}

export interface ShapePlaybackDebug {
  shapeId: string;
  isPlaying: boolean;
  /** Which audio engine backs this zone: WebCodecs ring-buffer stream (#140) or whole AudioBuffer (#138). */
  mode?: "stream" | "buffer";
  /** Seconds of decoded PCM currently buffered ahead (streaming mode only). */
  aheadSeconds?: number;
  /** AudioWorklet underrun count (streaming mode only). */
  underruns?: number;
  bufferDuration?: number;
  /** Where in the buffer we're playing RIGHT NOW (mod duration), based on ctx clock. */
  currentPosition?: number;
  /** Same as currentPosition but where the SERVER would say we should be — for comparison. */
  intendedPosition?: number;
  /** Difference: positive = we're ahead of server, negative = behind. In seconds. */
  driftSeconds?: number;
  /** Tempo-sync rate of the current schedule (1 = normal). */
  playbackRate?: number;
  /** Fraction of the current beat elapsed [0,1), from the track's beatgrid if known.
   *  Two beat-matched zones should show matching values (mod 1). */
  beatPhase?: number;
  lastSchedule?: ShapeChain["lastSchedule"];
}

/**
 * Snapshot of each shape's current playback state for the debug UI. Compare across
 * tabs to spot drift: currentPosition values should match within a few ms.
 */
function getDebugInfo(): ShapePlaybackDebug[] {
  const ctx = audioContextManager.getContext();
  const state = useGlobalStore.getState();
  const effectiveOffsetMs = state.offsetEstimate + state.nudgeOffsetMs;
  const serverNowMs = Date.now() + effectiveOffsetMs;

  const out: ShapePlaybackDebug[] = [];
  for (const [shapeId, chain] of chains.entries()) {
    const duration = chainDurationSec(chain);
    const streamingActive = !!chain.streamPlayer?.isActive;
    const isPlaying = !!chain.sourceNode || streamingActive;
    const streamTelemetry = streamingActive ? chain.streamPlayer?.getTelemetry() : undefined;
    const info: ShapePlaybackDebug = {
      shapeId,
      isPlaying,
      mode: chain.streamMeta ? "stream" : chain.buffer ? "buffer" : undefined,
      aheadSeconds: streamTelemetry?.aheadSeconds,
      underruns: streamTelemetry?.underruns,
      bufferDuration: duration,
      lastSchedule: chain.lastSchedule,
    };
    if (isPlaying && chain.lastSchedule && duration && duration > 0) {
      // Track position advances at playbackRate × wall-clock (tempo-synced zones).
      const rate = chain.lastSchedule.playbackRate;
      info.playbackRate = rate;
      const elapsedSinceStart = ctx.currentTime - chain.lastSchedule.startedAtCtxTime;
      const rawPos = chain.lastSchedule.startedAtOffset + rate * Math.max(0, elapsedSinceStart);
      info.currentPosition = ((rawPos % duration) + duration) % duration;

      // What the server would say the position should be at the current moment.
      const elapsedSinceTargetMs = serverNowMs - chain.lastSchedule.targetServerTime;
      const intendedRaw = chain.lastSchedule.requestedTrackTime + (rate * Math.max(0, elapsedSinceTargetMs)) / 1000;
      info.intendedPosition = ((intendedRaw % duration) + duration) % duration;

      // Drift = current - intended. Wrap into [-duration/2, duration/2] for sane sign.
      const d = info.currentPosition - info.intendedPosition;
      const half = duration / 2;
      info.driftSeconds = d > half ? d - duration : d < -half ? d + duration : d;

      // Beat phase from the track's beatgrid (when imported): fraction of the
      // current beat elapsed. Beat-matched zones should agree on this number.
      const track = state.playlists.get(shapeId)?.tracks.find((t) => t.url === chain.url);
      if (track?.beatgrid && info.currentPosition !== undefined) {
        const beatsIn = ((info.currentPosition - track.beatgrid.firstDownbeatSec) * track.beatgrid.bpm) / 60;
        info.beatPhase = ((beatsIn % 1) + 1) % 1;
      }
    }
    out.push(info);
  }
  return out;
}

/** Snapshot of every shape id with an active audio chain. Used by the React
 *  layer to detect shapes that disappeared from the server and tear them down. */
function knownShapeIds(): string[] {
  return Array.from(chains.keys());
}

/** True if we're locally playing this shape (source node is alive). The
 *  server may say a shape is "playing" while we're locally paused (because
 *  we're far away and the listener is range-culling). */
function isShapePlaying(shapeId: string): boolean {
  const chain = chains.get(shapeId);
  return !!chain?.sourceNode || !!chain?.streamPlayer?.isActive;
}

/** True if this shape has a deferred play waiting on decode, NTP, or AudioContext unlock. */
function hasPendingPlay(shapeId: string): boolean {
  return !!chains.get(shapeId)?.pendingPlay;
}

/**
 * True if the listener's current position is close enough to the shape to
 * warrant loading/playing its audio (within `falloff + enter/exit buffer`).
 * Returns false before the listener has a position — audio gain is 0 until
 * then anyway, and loading all 14+ zones before GPS locks causes immediate
 * mobile Safari OOM reloads (#138).
 */
function isShapeInRange(shapeId: string): boolean {
  const { ownPosition, shapes } = useMapStore.getState();
  if (!ownPosition) return false;
  const shape = shapes.get(shapeId);
  if (!shape) return false;
  const distanceMeters = distanceToShapeEdgeMeters(ownPosition, shape);
  return shouldPlayZoneInRange({
    distanceMeters,
    falloffMeters: shape.falloffMeters,
    isCurrentlyPlaying: isShapePlaying(shapeId),
  });
}

/**
 * Acknowledge a server LOAD_AUDIO_SOURCE for an out-of-range zone without
 * fetching its bytes, so distant listeners never stall the server's 3s load
 * gate for listeners who are actually inside that zone.
 */
function ackOutOfRangeLoad(shapeId: string, url: string): void {
  notifyLoaded(shapeId, url);
}

/** Enforce the buffer budget after range-culling or position updates. */
function evictExcessBuffers(): number {
  return evictBuffers();
}

/** What THIS device is doing with a zone's audio right now — the server's
 *  playbackState says what SHOULD be playing; this says what IS:
 *   - "playing": a source node is live (sound is/will be produced here)
 *   - "loading": download/decode in flight, or a play stashed waiting on it —
 *     sound is coming, not yet (the slow-connection silent gap)
 *   - "idle": nothing local (paused, range-culled, or load failed) */
export type ShapeLocalState = "playing" | "loading" | "idle";
export interface ZoneLoadInfo {
  state: ShapeLocalState;
  /** Download progress in bytes; present only while "loading" with a known
   *  content-length. Reads 100% during the decode phase. */
  loadedBytes?: number;
  totalBytes?: number;
  /** URL of the track this zone has DECODED and ready. Consumers compare it to
   *  the zone's current track to tell "loaded, plays instantly" (map: green)
   *  from "would need a download first" (map: gray). Absent while nothing is
   *  buffered — a zone with no chain at all is simply missing from the Map. */
  bufferedUrl?: string;
}

/** Per-shape local snapshot for the load-status UI (polled — mapAudio is
 *  imperative, so there's nothing to subscribe to). */
function getLocalStates(): Map<string, ZoneLoadInfo> {
  const out = new Map<string, ZoneLoadInfo>();
  for (const [shapeId, chain] of chains.entries()) {
    const isPlaying = !!chain.sourceNode || !!chain.streamPlayer?.isActive;
    const state: ShapeLocalState = isPlaying
      ? "playing"
      : chain.bufferPromise || chain.probePromise || chain.pendingPlay
        ? "loading"
        : "idle";
    const info: ZoneLoadInfo = { state };
    if (state === "loading" && chain.loadProgress?.total) {
      info.loadedBytes = chain.loadProgress.loaded;
      info.totalBytes = chain.loadProgress.total;
    }
    if ((chain.buffer || chain.streamMeta) && chain.url) {
      info.bufferedUrl = chain.url;
    }
    out.set(shapeId, info);
  }
  return out;
}

/**
 * Download + decode the nearest zones' current tracks (capped to
 * MAX_CACHED_MAP_BUFFERS) so walking into adjacent zones starts instantly
 * without blowing past mobile Safari's memory ceiling (#138).
 */
function preloadNearbyZones(): {
  started: number;
  alreadyLoaded: number;
  targetCount: number;
  totalInRoom: number;
  needsPosition: boolean;
} {
  const { playlists } = useGlobalStore.getState();
  const { ownPosition, shapes } = useMapStore.getState();
  const candidates: PreloadCandidate[] = [];

  for (const p of playlists.values()) {
    if (p.id === MAIN_CONTEXT_ID) continue; // Room Pool is a library, not a zone
    // The track we'd hear on entry: the scheduled one, else the queue head.
    const url = p.playbackState.audioSource || p.tracks[0]?.url;
    if (!url) continue;
    const shape = shapes.get(p.id);
    const distanceMeters = ownPosition && shape ? distanceToShapeEdgeMeters(ownPosition, shape) : Infinity;
    const chain = chains.get(p.id);
    const decoded = chain?.url === url && (!!chain.buffer || !!chain.streamMeta);
    // In-flight requires a live promise — a failed load leaves requestedUrl
    // set with no promise, and preload should retry those.
    const inFlight = chain?.requestedUrl === url && (!!chain.bufferPromise || !!chain.probePromise);
    candidates.push({
      shapeId: p.id,
      url,
      distanceMeters,
      alreadyBufferedOrInFlight: decoded || inFlight,
    });
  }

  if (candidates.length === 0) {
    return { started: 0, alreadyLoaded: 0, targetCount: 0, totalInRoom: 0, needsPosition: false };
  }

  if (!ownPosition && candidates.length > MAX_CACHED_MAP_BUFFERS) {
    return {
      started: 0,
      alreadyLoaded: 0,
      targetCount: 0,
      totalInRoom: candidates.length,
      needsPosition: true,
    };
  }

  const { toStart, alreadyLoadedCount, targetZoneCount } = selectNearbyPreloadShapes(
    candidates,
    MAX_CACHED_MAP_BUFFERS
  );
  const protectShapeIds = new Set(toStart.map((c) => c.shapeId));
  for (const c of candidates) {
    if (c.alreadyBufferedOrInFlight && protectShapeIds.size < MAX_CACHED_MAP_BUFFERS) {
      protectShapeIds.add(c.shapeId);
    }
  }
  for (const c of toStart) {
    void loadAudioForShape(c.shapeId, c.url, { protectShapeIds });
  }
  return {
    started: toStart.length,
    alreadyLoaded: alreadyLoadedCount,
    targetCount: targetZoneCount,
    totalInRoom: candidates.length,
    needsPosition: false,
  };
}

export const mapAudio = {
  loadAudioForShape,
  ackOutOfRangeLoad,
  playShape,
  pauseShape,
  isShapePlaying,
  hasPendingPlay,
  isShapeInRange,
  evictExcessBuffers,
  getLocalStates,
  preloadNearbyZones,
  setProximityGain,
  unloadShape,
  knownShapeIds,
  reset,
  getDebugInfo,
};
