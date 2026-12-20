// probeStreamableMp3 against a mocked fetch: which outcomes are cached for the
// session, and that a host ignoring Range never gets its whole body buffered.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isTransientFetchError, HttpStatusError, probeStreamableMp3 } from "@/lib/streamingZonePlayer";

const silence = new Uint8Array(readFileSync(join(import.meta.dir, "../../../public/silence.mp3")));

const g = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const STUBS = ["window", "AudioDecoder", "EncodedAudioChunk", "AudioWorkletNode", "AudioContext", "fetch"];

let calls: string[] = [];
let respond: (range: string) => Response | Promise<Response>;
let urlSeq = 0;
const freshUrl = () => `https://s3.test/audio-${++urlSeq}.mp3`;

beforeEach(() => {
  for (const k of STUBS) saved[k] = g[k];
  g.window = {};
  g.AudioDecoder = { isConfigSupported: async () => ({ supported: true }) };
  g.EncodedAudioChunk = class {};
  g.AudioWorkletNode = class {};
  g.AudioContext = class {};
  calls = [];
  g.fetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>)?.Range ?? "";
    calls.push(range);
    return respond(range);
  };
});

afterEach(() => {
  for (const k of STUBS) g[k] = saved[k];
});

function partial(bytes: Uint8Array, start: number, end: number, total: number): Response {
  return new Response(bytes.slice(start, end + 1), {
    status: 206,
    headers: { "content-range": `bytes ${start}-${end}/${total}` },
  });
}

describe("probeStreamableMp3", () => {
  test("a real MP3 served with 206 is streamable (and cached)", async () => {
    respond = () => partial(silence, 0, Math.min(16383, silence.length - 1), silence.length);
    const url = freshUrl();
    const meta = await probeStreamableMp3(url);
    expect(meta?.codec).toBe("mp3");
    await probeStreamableMp3(url);
    expect(calls.length).toBe(1);
  });

  test("a host that ignores Range (200) is not streamable and its body is never read", async () => {
    let cancelled = false;
    respond = () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(new Uint8Array(1024 * 1024)); // endless full-file body
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200 }
      );
    expect(await probeStreamableMp3(freshUrl())).toBeNull();
    expect(cancelled).toBe(true);
  });

  test("a network failure is retried on the next probe instead of disabling streaming", async () => {
    const url = freshUrl();
    respond = () => {
      throw new TypeError("Failed to fetch");
    };
    expect(await probeStreamableMp3(url)).toBeNull();
    await Promise.resolve(); // let the cache cleanup run
    respond = () => partial(silence, 0, Math.min(16383, silence.length - 1), silence.length);
    expect((await probeStreamableMp3(url))?.codec).toBe("mp3");
    expect(calls.length).toBe(2);
  });

  test("a definite 404 stays cached", async () => {
    const url = freshUrl();
    respond = () => new Response("nope", { status: 404 });
    expect(await probeStreamableMp3(url)).toBeNull();
    await Promise.resolve();
    expect(await probeStreamableMp3(url)).toBeNull();
    expect(calls.length).toBe(1);
  });
});

describe("isTransientFetchError", () => {
  test("classifies statuses", () => {
    expect(isTransientFetchError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isTransientFetchError(new HttpStatusError(503))).toBe(true);
    expect(isTransientFetchError(new HttpStatusError(429))).toBe(true);
    expect(isTransientFetchError(new HttpStatusError(404))).toBe(false);
    expect(isTransientFetchError(new HttpStatusError(403))).toBe(false);
  });
});
