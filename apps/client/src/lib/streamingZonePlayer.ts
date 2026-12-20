// WebCodecs AudioDecoder + AudioWorklet ring-buffer streaming player (#140).
//
// Decodes ~10 seconds ahead per active zone (~3.8 MB PCM instead of ~117 MB
// whole-track AudioBuffer) while preserving AudioContext-clock sample accuracy,
// 44.1 → 48 kHz resampling, and SYNC_ZONES playbackRate ≠ 1 tempo matching.
//
// Any format/browser/server that isn't eligible (non-MP3, missing AudioDecoder
// on iOS ≤ 18, server not returning 206 + Content-Range, or a runtime decoder
// error) falls back cleanly to #138's bounded whole-buffer path in mapAudio.ts.

import {
  parseContentRangeTotal,
  parseId3v2Size,
  parseMp3Frames,
  planMp3Seek,
  probeMp3Metadata,
  type Mp3TrackMeta,
} from "@/lib/mp3Parser";

// Content-versioned (see next.config.ts) so a cached worklet from an older
// deploy is never paired with newer main-thread code.
const WORKLET_URL = `/worklets/ring-player.js?v=${process.env.NEXT_PUBLIC_RING_PLAYER_VERSION ?? "dev"}`;
const PROBE_BYTES = 16 * 1024; // 16 KB header probe
const FETCH_CHUNK_BYTES = 64 * 1024; // 64 KB (~1.6s @ 320 kbps)
const AHEAD_TARGET_S = 10; // ~3.8 MB stereo float32 per active zone
const BLOCK_FRAMES = 4800; // 100ms @ 48 kHz; uniform size enables zero-GC recycling
const MAX_POOL_BLOCKS = 64;
const LATE_START_PAD_S = 0.08;

/** Fast synchronous check for WebCodecs + AudioWorklet browser APIs. */
export function canStreamAudio(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof AudioDecoder !== "undefined" &&
    typeof EncodedAudioChunk !== "undefined" &&
    typeof AudioWorkletNode !== "undefined" &&
    typeof AudioContext !== "undefined"
  );
}

// Per-AudioContext module registration cache (re-registers if context is recreated).
const workletModules = new WeakMap<AudioContext, Promise<void>>();

export function ensureRingWorklet(ctx: AudioContext): Promise<void> {
  const existing = workletModules.get(ctx);
  if (existing) return existing;
  if (!ctx.audioWorklet) {
    return Promise.reject(new Error("AudioWorklet unavailable on AudioContext"));
  }
  const p = ctx.audioWorklet.addModule(WORKLET_URL).catch((err) => {
    workletModules.delete(ctx);
    throw err;
  });
  workletModules.set(ctx, p);
  return p;
}

// URL → Mp3TrackMeta | null cache (tiny metadata only — zero PCM retained).
const metaCache = new Map<string, Promise<Mp3TrackMeta | null>>();
// URLs that failed at runtime during real decode (e.g. Safari false-positive
// isConfigSupported) — skip streaming and go straight to #138 fallback.
const failedStreamingUrls = new Set<string>();

export function markUrlNonStreamable(url: string): void {
  failedStreamingUrls.add(url);
  metaCache.set(url, Promise.resolve(null));
}

/** Non-2xx HTTP response; `status` lets callers tell transient from definite failures. */
export class HttpStatusError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/** Network errors, 5xx and 429 are worth retrying later; other statuses are definite. */
export function isTransientFetchError(err: unknown): boolean {
  if (err instanceof HttpStatusError) return err.status >= 500 || err.status === 429;
  return true;
}

/**
 * GET one byte range. Only a 206 (or 416 past EOF) carries usable bytes: a 200
 * means the host ignored `Range` and is sending the WHOLE file, so its body is
 * cancelled unread (never buffered) and reported as `status: 200` with no bytes.
 */
async function fetchRange(
  resolvedUrl: string,
  start: number,
  end: number,
  signal?: AbortSignal
): Promise<{ status: number; bytes: Uint8Array; totalBytes: number | null }> {
  const res = await fetch(resolvedUrl, {
    headers: { Range: `bytes=${start}-${end}` },
    signal,
  });
  if (res.status === 416) {
    return {
      status: 416,
      bytes: new Uint8Array(0),
      totalBytes: parseContentRangeTotal(res.headers.get("content-range")),
    };
  }
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new HttpStatusError(res.status);
  }
  if (res.status !== 206) {
    void res.body?.cancel().catch(() => {});
    return { status: res.status, bytes: new Uint8Array(0), totalBytes: null };
  }
  const buf = await res.arrayBuffer();
  return {
    status: 206,
    bytes: new Uint8Array(buf),
    totalBytes: parseContentRangeTotal(res.headers.get("content-range")),
  };
}

/**
 * Probe whether `resolvedUrl` is a byte-range-streamable MP3 supported by this
 * browser's WebCodecs `AudioDecoder`. Costs one 16 KB Range GET (two if the
 * file carries a large ID3v2 album-art header) and is cached per URL.
 *
 * Returns `Mp3TrackMeta` if eligible, or `null` to signal fallback to #138.
 */
export function probeStreamableMp3(resolvedUrl: string): Promise<Mp3TrackMeta | null> {
  if (!canStreamAudio() || failedStreamingUrls.has(resolvedUrl)) {
    return Promise.resolve(null);
  }
  const cached = metaCache.get(resolvedUrl);
  if (cached) return cached;

  let transientFailure = false;
  const probePromise = (async (): Promise<Mp3TrackMeta | null> => {
    try {
      const first = await fetchRange(resolvedUrl, 0, PROBE_BYTES - 1);
      // Require genuine 206 Partial Content with a known total size; otherwise
      // the host/CORS doesn't expose Range requests and we should fall back.
      if (first.status !== 206 || !first.totalBytes) {
        return null;
      }

      let meta = probeMp3Metadata(first.bytes, first.totalBytes, 0);

      // Large ID3v2 tag (e.g. embedded album artwork > 16 KB): fetch a second
      // 16 KB window starting right after the ID3v2 header.
      if (!meta) {
        const id3Size = parseId3v2Size(first.bytes);
        if (id3Size > 0 && id3Size < first.totalBytes) {
          const secondEnd = Math.min(first.totalBytes - 1, id3Size + PROBE_BYTES - 1);
          const second = await fetchRange(resolvedUrl, id3Size, secondEnd);
          if (second.status === 206) {
            meta = probeMp3Metadata(second.bytes, first.totalBytes, id3Size);
          }
        }
      }

      if (!meta) return null;

      // Verify WebCodecs AudioDecoder claims support for this exact stream config.
      const support = await AudioDecoder.isConfigSupported({
        codec: "mp3",
        sampleRate: meta.sampleRate,
        numberOfChannels: meta.numberOfChannels,
      });
      if (!support.supported) return null;

      return meta;
    } catch (err) {
      transientFailure = isTransientFetchError(err);
      return null;
    }
  })();

  metaCache.set(resolvedUrl, probePromise);
  // Don't let a transient failure (network blip, 5xx) disable streaming for
  // this URL for the rest of the session: drop it so the next load probes
  // again. Definite answers (non-MP3, no Range support, 4xx, unsupported
  // codec) stay cached as null.
  void probePromise.then(() => {
    if (transientFailure && metaCache.get(resolvedUrl) === probePromise) metaCache.delete(resolvedUrl);
  });
  return probePromise;
}

export interface StreamingStartParams {
  resolvedUrl: string;
  meta: Mp3TrackMeta;
  /** Target AudioContext.currentTime at which `offsetSec` should become audible. */
  startAtCtxTime: number;
  /** Track position (seconds) corresponding to `startAtCtxTime`. */
  offsetSec: number;
  /** Tempo-sync playback rate (1 = normal; != 1 for SYNC_ZONES). */
  playbackRate: number;
  /** True for single-track looping zones; false triggers `onEnded` at EOF. */
  loop: boolean;
  /** Called if slow network delayed the first chunk past `startAtCtxTime` and
   *  the player advanced the start/offset to remain sample-accurate. */
  onStartAdjusted?: (adjustedStartAtCtxTime: number, adjustedOffsetSec: number) => void;
  /** Called once the worklet start time is locked in (possibly adjusted late).
   *  The caller uses it to stop whatever this stream replaces at that exact
   *  ctx time, so reschedules are gapless. */
  onScheduled?: (startCtxTime: number) => void;
  /** Called when a non-looping track finishes draining cleanly. */
  onEnded?: () => void;
  /** Called if AudioDecoder or Range streaming fails mid-flight so mapAudio
   *  can transparently fall back to #138's whole-buffer decode path. */
  onRuntimeError?: (err: Error) => void;
}

export interface StreamingTelemetry {
  aheadSeconds: number;
  underruns: number;
  fetchedBytes: number;
}

/**
 * Per-zone streaming player owning one `AudioWorkletNode` (`ring-player`),
 * one `AudioDecoder`, and a bounded 100ms block pool. Connected directly to
 * the shape's `proximityGain` node.
 */
export class StreamingZonePlayer {
  private readonly ctx: AudioContext;
  private readonly destination: AudioNode;
  private workletNode: AudioWorkletNode | null = null;
  private decoder: AudioDecoder | null = null;
  private abortController: AbortController | null = null;

  private generation = 0;
  private active = false;
  private pool: [Float32Array, Float32Array][] = [];
  private pushedInputFrames = 0;
  private consumedInputFrames = 0;
  private underruns = 0;
  private fetchedBytes = 0;
  private inputSampleRate = 48000;
  private playbackRate = 1;
  private scheduled = false;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private onEndedCb?: () => void;

  constructor(ctx: AudioContext, destination: AudioNode) {
    this.ctx = ctx;
    this.destination = destination;
  }

  get isActive(): boolean {
    return this.active;
  }

  getTelemetry(): StreamingTelemetry {
    const rateDenom = Math.max(1, this.inputSampleRate * this.playbackRate);
    const aheadSeconds = Math.max(0, (this.pushedInputFrames - this.consumedInputFrames) / rateDenom);
    return {
      aheadSeconds,
      underruns: this.underruns,
      fetchedBytes: this.fetchedBytes,
    };
  }

  async start(params: StreamingStartParams): Promise<void> {
    this.stop();
    const myGen = ++this.generation;
    this.active = true;
    this.pushedInputFrames = 0;
    this.consumedInputFrames = 0;
    this.underruns = 0;
    this.fetchedBytes = 0;
    this.scheduled = false;
    this.inputSampleRate = params.meta.sampleRate;
    this.playbackRate = params.playbackRate;
    this.onEndedCb = params.onEnded;

    const abort = new AbortController();
    this.abortController = abort;

    try {
      await ensureRingWorklet(this.ctx);
      if (this.generation !== myGen || !this.active) return;

      const node = new AudioWorkletNode(this.ctx, "ring-player", { outputChannelCount: [2] });
      node.connect(this.destination);
      this.workletNode = node;

      node.port.onmessage = (e: MessageEvent) => {
        const d = e.data;
        if (!d || typeof d.type !== "string") return;
        if (d.type === "recycle" && d.chunk) {
          if (this.pool.length < MAX_POOL_BLOCKS) this.pool.push(d.chunk);
          return;
        }
        if (d.generation !== myGen) return;
        if (d.type === "stats") {
          this.consumedInputFrames = d.consumedInputFrames ?? this.consumedInputFrames;
          this.underruns = d.underruns ?? this.underruns;
        } else if (d.type === "underrun") {
          this.consumedInputFrames = d.consumedInputFrames ?? this.consumedInputFrames;
          this.underruns = d.underruns ?? this.underruns + 1;
        } else if (d.type === "ended") {
          if (this.generation === myGen && this.active) {
            this.active = false;
            this.onEndedCb?.();
          }
        }
      };

      node.port.postMessage({ type: "reset", generation: myGen });

      // Block accumulator (100ms fixed stereo planar blocks, recycled via worklet).
      let curBlock: [Float32Array, Float32Array] | null = null;
      let curOff = 0;
      let scratchL = new Float32Array(BLOCK_FRAMES);
      let scratchR = new Float32Array(BLOCK_FRAMES);

      const takeBlock = (): [Float32Array, Float32Array] =>
        this.pool.pop() ?? [new Float32Array(BLOCK_FRAMES), new Float32Array(BLOCK_FRAMES)];

      const seekPlan = planMp3Seek(params.meta, params.offsetSec);
      let prerollLeft = seekPlan.prerollFrames;
      let trimSamplesLeft = seekPlan.trimSamples;
      let scheduledOnWorklet = false;
      let runtimeFailed = false;

      const ensureScheduled = () => {
        if (scheduledOnWorklet || this.generation !== myGen || !this.workletNode) return;
        scheduledOnWorklet = true;

        let effectiveStartAt = params.startAtCtxTime;
        const now = this.ctx.currentTime;
        if (effectiveStartAt <= now + 0.04) {
          // First Range fetch + decode took longer than initial lead time:
          // advance start slightly into the future and discard the exact
          // elapsed input samples on the main thread before pushing blocks,
          // so audible phase still lands sample-accurately with zero underrun.
          effectiveStartAt = now + LATE_START_PAD_S;
          const lateWallSec = effectiveStartAt - params.startAtCtxTime;
          const skipFrames = Math.round(lateWallSec * params.meta.sampleRate * params.playbackRate);
          if (skipFrames > 0) {
            trimSamplesLeft += skipFrames;
          }
          const adjustedOffset =
            params.meta.durationSec > 0
              ? (((params.offsetSec + lateWallSec * params.playbackRate) % params.meta.durationSec) +
                  params.meta.durationSec) %
                params.meta.durationSec
              : params.offsetSec + lateWallSec * params.playbackRate;
          params.onStartAdjusted?.(effectiveStartAt, adjustedOffset);
        }

        this.workletNode.port.postMessage({
          type: "schedule",
          generation: myGen,
          startCtxTime: effectiveStartAt,
          inputSampleRate: params.meta.sampleRate,
          playbackRate: params.playbackRate,
        });
        this.scheduled = true;
        params.onScheduled?.(effectiveStartAt);
      };

      const sendBlock = () => {
        if (!curBlock || curOff === 0 || this.generation !== myGen || !this.workletNode) return;
        const chunk = curBlock;
        const frames = curOff;
        curBlock = null;
        curOff = 0;
        this.workletNode.port.postMessage({ type: "push", generation: myGen, chunk, frames }, [
          chunk[0].buffer,
          chunk[1].buffer,
        ]);
        this.pushedInputFrames += frames;
      };

      const failAndFallback = (err: Error) => {
        if (runtimeFailed || this.generation !== myGen) return;
        runtimeFailed = true;
        markUrlNonStreamable(params.resolvedUrl);
        this.stop();
        params.onRuntimeError?.(err);
      };

      const decoder = new AudioDecoder({
        output: (audioData: AudioData) => {
          try {
            if (this.generation !== myGen || !this.active) return;

            // Discard bit-reservoir preroll frames before emitting samples.
            if (prerollLeft > 0) {
              prerollLeft--;
              return;
            }

            // Lock the worklet schedule on the first audible decoded frame so
            // any late-arrival trim is absorbed right here before pushing.
            ensureScheduled();

            const n = audioData.numberOfFrames;
            if (n <= 0) return;

            if (scratchL.length < n) scratchL = new Float32Array(n);
            if (scratchR.length < n) scratchR = new Float32Array(n);

            // WebCodecs AudioData can be planar (f32-planar) or interleaved (f32/s16).
            // copyTo with format: 'f32-planar' works on planar buffers; fall back to
            // de-interleaving if the browser hands out interleaved f32.
            const chs = audioData.numberOfChannels;
            if (audioData.format?.endsWith("-planar")) {
              audioData.copyTo(scratchL.subarray(0, n), { planeIndex: 0, format: "f32-planar" });
              audioData.copyTo(scratchR.subarray(0, n), { planeIndex: chs > 1 ? 1 : 0, format: "f32-planar" });
            } else {
              const interleaved = new Float32Array(n * chs);
              audioData.copyTo(interleaved, { planeIndex: 0, format: "f32" });
              if (chs === 1) {
                scratchL.set(interleaved.subarray(0, n));
                scratchR.set(interleaved.subarray(0, n));
              } else {
                for (let i = 0; i < n; i++) {
                  scratchL[i] = interleaved[i * chs];
                  scratchR[i] = interleaved[i * chs + 1];
                }
              }
            }

            let src = 0;
            if (trimSamplesLeft > 0) {
              const drop = Math.min(trimSamplesLeft, n);
              src = drop;
              trimSamplesLeft -= drop;
            }

            while (src < n) {
              if (!curBlock) {
                curBlock = takeBlock();
                curOff = 0;
              }
              const take = Math.min(BLOCK_FRAMES - curOff, n - src);
              curBlock[0].set(scratchL.subarray(src, src + take), curOff);
              curBlock[1].set(scratchR.subarray(src, src + take), curOff);
              curOff += take;
              src += take;
              if (curOff === BLOCK_FRAMES) sendBlock();
            }
          } catch (err) {
            failAndFallback(err instanceof Error ? err : new Error(String(err)));
          } finally {
            audioData.close();
          }
        },
        error: (err: DOMException) => {
          failAndFallback(new Error(`AudioDecoder error: ${err.message}`));
        },
      });
      this.decoder = decoder;

      decoder.configure({
        codec: "mp3",
        sampleRate: params.meta.sampleRate,
        numberOfChannels: params.meta.numberOfChannels,
      });

      // Producer loop: fetch 64 KB byte ranges and feed AudioDecoder, gated by
      // exact main-thread backpressure (~10s decoded ahead).
      const aheadSecs = () =>
        (this.pushedInputFrames - this.consumedInputFrames) / Math.max(1, params.meta.sampleRate * params.playbackRate);

      let bytePos = seekPlan.fetchByteOffset;
      let tsUs = Math.round(params.offsetSec * 1e6);
      let emptyChunkStreak = 0;

      while (this.active && this.generation === myGen && !runtimeFailed) {
        while (
          this.active &&
          this.generation === myGen &&
          (aheadSecs() > AHEAD_TARGET_S || decoder.decodeQueueSize > 32)
        ) {
          await new Promise((r) => setTimeout(r, 100));
        }
        if (!this.active || this.generation !== myGen || runtimeFailed) break;

        if (bytePos >= params.meta.totalFileBytes) {
          if (params.loop) {
            bytePos = params.meta.firstAudioFrameByte;
            continue;
          }
          break;
        }

        const rangeEnd = Math.min(params.meta.totalFileBytes - 1, bytePos + FETCH_CHUNK_BYTES - 1);
        const chunk = await fetchRange(params.resolvedUrl, bytePos, rangeEnd, abort.signal);
        if (!this.active || this.generation !== myGen || runtimeFailed) break;

        if (chunk.status !== 206 && chunk.status !== 416) {
          // Host stopped honouring Range mid-stream (e.g. a cache MISS answered
          // with the full object). Treating those bytes as starting at bytePos
          // would play the wrong audio, so fall back to whole-buffer decode.
          failAndFallback(new Error(`Expected 206 Partial Content, got ${chunk.status}`));
          return;
        }
        if (chunk.status === 416 || chunk.bytes.byteLength === 0) {
          if (params.loop) {
            bytePos = params.meta.firstAudioFrameByte;
            continue;
          }
          break;
        }

        this.fetchedBytes += chunk.bytes.byteLength;
        const { frames, consumed } = parseMp3Frames(chunk.bytes);

        if (frames.length === 0) {
          emptyChunkStreak++;
          // If we're at the very end of the file (e.g. trailing 128-byte ID3v1
          // tag with no audio frames), treat cleanly as EOF / loop wrap.
          if (rangeEnd >= params.meta.totalFileBytes - 1) {
            if (params.loop) {
              bytePos = params.meta.firstAudioFrameByte;
              emptyChunkStreak = 0;
              continue;
            }
            break;
          }
          if (emptyChunkStreak >= 3) {
            failAndFallback(new Error("No valid MP3 frames found while streaming"));
            return;
          }
          bytePos = rangeEnd + 1;
          continue;
        }

        emptyChunkStreak = 0;
        for (const f of frames) {
          if (!this.active || this.generation !== myGen || runtimeFailed) break;
          decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: tsUs, data: f.data }));
          tsUs += Math.round((f.samples / f.sampleRate) * 1e6);
        }

        bytePos += consumed;
        // Guard against stalled progress if consumed === 0.
        if (consumed === 0) bytePos = rangeEnd + 1;
      }

      if (!this.active || this.generation !== myGen || runtimeFailed) return;

      // Flush final decoded frames + partial block, then signal EOF so
      // RingPlayer fires `ended` once the queued tail finishes playing.
      await decoder.flush();
      if (!this.active || this.generation !== myGen || runtimeFailed) return;
      sendBlock();
      this.workletNode?.port.postMessage({ type: "eof", generation: myGen });
    } catch (err) {
      if (abort.signal.aborted || this.generation !== myGen) return;
      console.warn("[StreamingZonePlayer] stream error, falling back to whole-buffer decode:", err);
      markUrlNonStreamable(params.resolvedUrl);
      this.stop();
      params.onRuntimeError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Keep playing until `ctxTime`, then stop at exactly that frame (used to hand
   * over gaplessly to a replacement stream). A stream that has not scheduled
   * yet is not audible, so it just stops now.
   */
  stopAt(ctxTime: number): void {
    if (!this.active || !this.scheduled || !this.workletNode) {
      this.stop();
      return;
    }
    this.workletNode.port.postMessage({ type: "stopAt", generation: this.generation, ctxTime });
    // The worklet cuts audio sample-accurately; tear the node and decoder down
    // shortly after that moment.
    const delayMs = Math.max(0, (ctxTime - this.ctx.currentTime) * 1000) + 100;
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => {
      this.stopTimer = null;
      this.stop();
    }, delayMs);
  }

  stop(): void {
    this.generation++;
    this.active = false;
    this.scheduled = false;
    this.onEndedCb = undefined;
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }

    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch {
        /* ignore */
      }
      this.abortController = null;
    }

    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") this.decoder.close();
      } catch {
        /* ignore */
      }
      this.decoder = null;
    }

    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: "reset", generation: this.generation });
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {
        /* ignore */
      }
      this.workletNode = null;
    }

    this.pool = [];
  }
}
