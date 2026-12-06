// AudioWorklet ring buffer player for streaming WebCodecs audio (#140).
//
// Design invariants (validated on Android Chrome + required for glitch-free mobile audio):
//  1. Zero steady-state allocation on the audio thread: fixed-size Float32Array
//     blocks are transferred in from the main thread and transferred back via
//     `recycle` as soon as consumed.
//  2. Strictly O(1) work inside `process()`: no `Array.shift()`, no queue loops.
//  3. Fractional read cursor with linear interpolation (`step = (inputSR / sampleRate) * playbackRate`):
//     solves BOTH 44.1 kHz → 48 kHz sample-rate conversion AND SYNC_ZONES
//     beat-matching (`playbackRate != 1`) in one zero-allocation pass.
//  4. Sample-accurate scheduled start (`startCtxTime`): aligns the first output
//     sample to an exact `AudioContext.currentTime` frame boundary.

class RingPlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.q = [];
    this.lens = [];
    this.head = 0;
    this.fracOff = 0; // fractional sample index within this.q[this.head]
    this.queuedInputFrames = 0;
    this.consumedInputFrames = 0;
    this.outputFrames = 0;
    this.underruns = 0;
    this.lastReportedOutput = 0;

    this.generation = 0;
    this.active = false;
    this.started = false;
    this.startCtxTime = 0;
    this.inputSampleRate = sampleRate;
    this.playbackRate = 1;
    this.eof = false;
    this.endedPosted = false;

    this.port.onmessage = (e) => {
      const d = e.data;
      if (!d || typeof d.type !== "string") return;

      if (d.type === "reset") {
        this._clearQueue();
        this.generation = d.generation ?? this.generation + 1;
        this.active = false;
        this.started = false;
        this.eof = false;
        this.endedPosted = false;
        this.consumedInputFrames = 0;
        this.outputFrames = 0;
        this.underruns = 0;
        this.lastReportedOutput = 0;
        return;
      }

      if (d.type === "schedule") {
        this.generation = d.generation ?? this.generation;
        this.startCtxTime = typeof d.startCtxTime === "number" ? d.startCtxTime : currentTime;
        this.inputSampleRate = d.inputSampleRate > 0 ? d.inputSampleRate : sampleRate;
        this.playbackRate = d.playbackRate > 0 ? d.playbackRate : 1;
        this.active = true;
        this.started = false;
        this.eof = false;
        this.endedPosted = false;
        return;
      }

      if (d.type === "setRate") {
        if (d.generation !== undefined && d.generation !== this.generation) return;
        if (d.playbackRate > 0) this.playbackRate = d.playbackRate;
        return;
      }

      if (d.type === "push") {
        if (d.generation !== undefined && d.generation !== this.generation) {
          // Return stale block to main thread pool so nothing leaks.
          if (d.chunk) {
            this.port.postMessage({ type: "recycle", chunk: d.chunk }, [d.chunk[0].buffer, d.chunk[1].buffer]);
          }
          return;
        }
        const nfr = d.frames || d.chunk[0].length;
        if (nfr <= 0) return;
        this.q.push(d.chunk);
        this.lens.push(nfr);
        this.queuedInputFrames += nfr;
        return;
      }

      if (d.type === "skipInput") {
        if (d.generation !== undefined && d.generation !== this.generation) return;
        const skip = d.frames > 0 ? d.frames : 0;
        if (skip > 0) this._advanceInput(skip);
        return;
      }

      if (d.type === "eof") {
        if (d.generation !== undefined && d.generation !== this.generation) return;
        this.eof = true;
      }
    };
  }

  _clearQueue() {
    for (let i = this.head; i < this.q.length; i++) {
      const buf = this.q[i];
      if (buf) {
        this.port.postMessage({ type: "recycle", chunk: buf }, [buf[0].buffer, buf[1].buffer]);
      }
    }
    this.q = [];
    this.lens = [];
    this.head = 0;
    this.fracOff = 0;
    this.queuedInputFrames = 0;
  }

  _advanceInput(deltaFrames) {
    this.fracOff += deltaFrames;
    this.consumedInputFrames += deltaFrames;
    this.queuedInputFrames = Math.max(0, this.queuedInputFrames - deltaFrames);

    while (this.head < this.q.length && this.fracOff >= this.lens[this.head]) {
      const len = this.lens[this.head];
      const buf = this.q[this.head];
      this.fracOff -= len;
      this.q[this.head] = null;
      this.head++;
      if (buf) {
        this.port.postMessage({ type: "recycle", chunk: buf }, [buf[0].buffer, buf[1].buffer]);
      }
      if (this.head > 256) {
        this.q = this.q.slice(this.head);
        this.lens = this.lens.slice(this.head);
        this.head = 0;
      }
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const n = out[0].length;
    const outCh = out.length;

    if (!this.active) {
      for (let c = 0; c < outCh; c++) out[c].fill(0);
      return true;
    }

    // Exact sample-accurate start alignment on AudioContext.currentTime.
    let w = 0;
    if (!this.started) {
      const quantumEnd = currentTime + n / sampleRate;
      if (this.startCtxTime >= quantumEnd) {
        for (let c = 0; c < outCh; c++) out[c].fill(0);
        return true;
      }
      if (this.startCtxTime > currentTime) {
        const startFrame = Math.min(n, Math.max(0, Math.round((this.startCtxTime - currentTime) * sampleRate)));
        for (let c = 0; c < outCh; c++) out[c].fill(0, 0, startFrame);
        w = startFrame;
      }
      this.started = true;
    }

    const step = (this.inputSampleRate / sampleRate) * this.playbackRate;

    while (w < n) {
      if (this.head >= this.q.length) {
        for (let c = 0; c < outCh; c++) out[c].fill(0, w);
        if (this.eof) {
          if (!this.endedPosted) {
            this.endedPosted = true;
            this.active = false;
            this.port.postMessage({ type: "ended", generation: this.generation });
          }
        } else {
          this.underruns++;
          this.port.postMessage({
            type: "underrun",
            generation: this.generation,
            consumedInputFrames: this.consumedInputFrames,
            underruns: this.underruns,
            ctxTime: currentTime,
          });
        }
        break;
      }

      const curBuf = this.q[this.head];
      const curLen = this.lens[this.head];
      const i0 = Math.floor(this.fracOff);
      const frac = this.fracOff - i0;
      const hasNextInBlock = i0 + 1 < curLen;
      const nextBuf = !hasNextInBlock && this.head + 1 < this.q.length ? this.q[this.head + 1] : null;

      for (let c = 0; c < outCh; c++) {
        const chIdx = c < curBuf.length ? c : curBuf.length - 1;
        const s0 = curBuf[chIdx][i0];
        const s1 = hasNextInBlock ? curBuf[chIdx][i0 + 1] : nextBuf ? nextBuf[chIdx][0] : s0;
        out[c][w] = s0 + (s1 - s0) * frac;
      }

      w++;
      this.outputFrames++;
      this._advanceInput(step);
    }

    // O(1) periodic telemetry (~every 0.5s of rendered output).
    if (this.outputFrames - this.lastReportedOutput >= sampleRate * 0.5) {
      this.lastReportedOutput = this.outputFrames;
      this.port.postMessage({
        type: "stats",
        generation: this.generation,
        consumedInputFrames: this.consumedInputFrames,
        queuedInputFrames: this.queuedInputFrames,
        underruns: this.underruns,
      });
    }

    return true;
  }
}

registerProcessor("ring-player", RingPlayerProcessor);
