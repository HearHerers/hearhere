// Drives public/worklets/ring-player.js on a simulated audio thread: the
// worklet globals (AudioWorkletProcessor, registerProcessor, sampleRate,
// currentTime) are shimmed and process() is called quantum by quantum.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SR = 48000;
const QUANTUM = 128;
const BLOCK = 4800;

interface Msg {
  type: string;
  [k: string]: unknown;
}

interface Processor {
  process(inputs: unknown[], outputs: Float32Array[][]): boolean;
}

function loadWorklet() {
  const posted: Msg[] = [];
  let ctor: (new () => Processor) | null = null;
  const env = { currentTime: 0 };
  class FakePort {
    onmessage: ((e: { data: Msg }) => void) | null = null;
    postMessage(m: Msg) {
      posted.push(m);
    }
  }
  class AudioWorkletProcessor {
    port = new FakePort();
  }
  const src = readFileSync(join(import.meta.dir, "../../../public/worklets/ring-player.js"), "utf8");
  // currentTime is read live via a getter so the test can advance the clock.
  const factory = new Function(
    "AudioWorkletProcessor",
    "registerProcessor",
    "sampleRate",
    "env",
    `with (env) { ${src} }`
  );
  factory(AudioWorkletProcessor, (_name: string, c: new () => Processor) => (ctor = c), SR, env);
  if (!ctor) throw new Error("registerProcessor not called");
  const proc = new (ctor as new () => Processor)() as Processor & { port: FakePort };
  const send = (m: Msg) => proc.port.onmessage?.({ data: m });
  const render = (): Float32Array[] => {
    const out = [new Float32Array(QUANTUM), new Float32Array(QUANTUM)];
    proc.process([], [out]);
    env.currentTime += QUANTUM / SR;
    return out;
  };
  return { proc, send, render, posted, env };
}

/** A block whose sample i holds its absolute input index (base + i). */
function rampBlock(base: number, frames = BLOCK): [Float32Array, Float32Array] {
  const l = new Float32Array(BLOCK);
  for (let i = 0; i < frames; i++) l[i] = base + i;
  return [l, l.slice()];
}

describe("ring-player worklet", () => {
  test("plays input frames in order at 1:1 rate", () => {
    const w = loadWorklet();
    w.send({ type: "reset", generation: 1 });
    w.send({ type: "schedule", generation: 1, startCtxTime: 0, inputSampleRate: SR, playbackRate: 1 });
    w.send({ type: "push", generation: 1, chunk: rampBlock(0), frames: BLOCK });
    const a = w.render();
    const b = w.render();
    expect(a[0][0]).toBe(0);
    expect(a[0][127]).toBe(127);
    expect(b[0][0]).toBe(128);
  });

  test("an underrun keeps the timeline: resumes at the frame it would have reached", () => {
    const w = loadWorklet();
    w.send({ type: "reset", generation: 1 });
    w.send({ type: "schedule", generation: 1, startCtxTime: 0, inputSampleRate: SR, playbackRate: 1 });
    // Only 256 frames available, then a stall of 4 quanta.
    w.send({ type: "push", generation: 1, chunk: rampBlock(0, 256), frames: 256 });
    w.render();
    w.render();
    for (let i = 0; i < 4; i++) {
      const silent = w.render();
      expect(silent[0].every((x) => x === 0)).toBe(true);
    }
    // Data for the rest of the timeline arrives late.
    w.send({ type: "push", generation: 1, chunk: rampBlock(256), frames: BLOCK });
    const resumed = w.render();
    // 6 quanta have elapsed = 768 frames; the stall's 512 frames are skipped.
    expect(resumed[0][0]).toBe(768);
    // Counted as ONE underrun, reported once.
    const underrunMsgs = w.posted.filter((m) => m.type === "underrun");
    expect(underrunMsgs.length).toBe(1);
  });

  test("late schedule skips the frames between startCtxTime and now", () => {
    const w = loadWorklet();
    w.env.currentTime = 1; // ctx is already at 1.0s
    w.send({ type: "reset", generation: 1 });
    w.send({ type: "schedule", generation: 1, startCtxTime: 1 - 960 / SR, inputSampleRate: SR, playbackRate: 1 });
    w.send({ type: "push", generation: 1, chunk: rampBlock(0), frames: BLOCK });
    const out = w.render();
    expect(Math.round(out[0][0])).toBe(960);
  });

  test("stopAt cuts output at exactly that frame and stays silent", () => {
    const w = loadWorklet();
    w.send({ type: "reset", generation: 1 });
    w.send({ type: "schedule", generation: 1, startCtxTime: 0, inputSampleRate: SR, playbackRate: 1 });
    w.send({ type: "push", generation: 1, chunk: rampBlock(0), frames: BLOCK });
    w.send({ type: "stopAt", generation: 1, ctxTime: 200 / SR });
    const first = w.render(); // frames 0..127, all audible
    expect(first[0][127]).toBe(127);
    const second = w.render(); // frames 128..255, cut at 200
    expect(second[0][71]).toBe(199);
    expect(second[0][72]).toBe(0);
    expect(second[0].slice(72).every((x) => x === 0)).toBe(true);
    const third = w.render();
    expect(third[0].every((x) => x === 0)).toBe(true);
  });

  test("stopAt from a stale generation is ignored", () => {
    const w = loadWorklet();
    w.send({ type: "reset", generation: 2 });
    w.send({ type: "schedule", generation: 2, startCtxTime: 0, inputSampleRate: SR, playbackRate: 1 });
    w.send({ type: "push", generation: 2, chunk: rampBlock(0), frames: BLOCK });
    w.send({ type: "stopAt", generation: 1, ctxTime: 10 / SR });
    expect(w.render()[0][127]).toBe(127);
  });
});
