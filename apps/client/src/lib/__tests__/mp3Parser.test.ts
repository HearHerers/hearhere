import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import {
  parseContentRangeTotal,
  parseId3v2Size,
  parseMp3FrameHeader,
  parseMp3Frames,
  planMp3Seek,
  probeMp3Metadata,
} from "../mp3Parser";

/** Build a synthetic MPEG1 Layer III frame header (4 bytes) + zero payload. */
function makeMpeg1L3Frame({
  bitrateIdx = 14, // 320 kbps
  srIdx = 1, // 48000 Hz
  padding = 0,
  channelMode = 0, // stereo
}: {
  bitrateIdx?: number;
  srIdx?: number;
  padding?: number;
  channelMode?: number;
} = {}): Uint8Array {
  const b0 = 0xff;
  const b1 = 0xfb; // sync (11b) + MPEG1 (11) + Layer III (01) + no CRC (1)
  const b2 = (bitrateIdx << 4) | (srIdx << 2) | (padding << 1);
  const b3 = channelMode << 6;
  const hdr = parseMp3FrameHeader(new Uint8Array([b0, b1, b2, b3]), 0);
  if (!hdr) throw new Error("invalid synthetic frame params");
  const frame = new Uint8Array(hdr.frameLength);
  frame[0] = b0;
  frame[1] = b1;
  frame[2] = b2;
  frame[3] = b3;
  return frame;
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function makeId3v2Tag(bodySize: number, hasFooter = false): Uint8Array {
  const total = 10 + bodySize + (hasFooter ? 10 : 0);
  const out = new Uint8Array(total);
  out[0] = 0x49; // 'I'
  out[1] = 0x44; // 'D'
  out[2] = 0x33; // '3'
  out[3] = 4; // v2.4
  out[5] = hasFooter ? 0x10 : 0;
  // Syncsafe 28-bit size
  out[6] = (bodySize >>> 21) & 0x7f;
  out[7] = (bodySize >>> 14) & 0x7f;
  out[8] = (bodySize >>> 7) & 0x7f;
  out[9] = bodySize & 0x7f;
  return out;
}

function writeAscii(buf: Uint8Array, offset: number, s: string): void {
  for (let i = 0; i < s.length; i++) buf[offset + i] = s.charCodeAt(i);
}

function writeUint32BE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

describe("parseContentRangeTotal", () => {
  test("extracts total length from valid Content-Range headers", () => {
    expect(parseContentRangeTotal("bytes 0-16383/11345678")).toBe(11345678);
    expect(parseContentRangeTotal("bytes */500000")).toBe(500000);
  });

  test("returns null for missing or unknown totals", () => {
    expect(parseContentRangeTotal(null)).toBeNull();
    expect(parseContentRangeTotal("bytes 0-100/*")).toBeNull();
    expect(parseContentRangeTotal("malformed")).toBeNull();
  });
});

describe("parseId3v2Size", () => {
  test("computes syncsafe size with and without footer", () => {
    expect(parseId3v2Size(makeId3v2Tag(256, false))).toBe(266);
    expect(parseId3v2Size(makeId3v2Tag(256, true))).toBe(276);
    expect(parseId3v2Size(makeId3v2Tag(30000, false))).toBe(30010);
  });

  test("returns 0 when no ID3v2 header is present", () => {
    expect(parseId3v2Size(makeMpeg1L3Frame())).toBe(0);
  });
});

describe("parseMp3FrameHeader & parseMp3Frames", () => {
  test("parses 320 kbps 48 kHz stereo MPEG1 L3 frames and stops before truncated trailing frame", () => {
    const f1 = makeMpeg1L3Frame({ bitrateIdx: 14, srIdx: 1 }); // 960 bytes
    const f2 = makeMpeg1L3Frame({ bitrateIdx: 14, srIdx: 1 });
    const partial = f1.subarray(0, 400);
    const stream = concatBytes(f1, f2, partial);

    const { frames, consumed } = parseMp3Frames(stream);
    expect(frames.length).toBe(2);
    expect(frames[0].sampleRate).toBe(48000);
    expect(frames[0].bitrate).toBe(320000);
    expect(frames[0].samples).toBe(1152);
    expect(consumed).toBe(f1.length + f2.length);
  });

  test("handles 44.1 kHz frames with padding bit set", () => {
    const f1 = makeMpeg1L3Frame({ bitrateIdx: 14, srIdx: 0, padding: 1 }); // 1045 bytes
    const f2 = makeMpeg1L3Frame({ bitrateIdx: 14, srIdx: 0, padding: 0 }); // 1044 bytes
    const { frames, consumed } = parseMp3Frames(concatBytes(f1, f2));
    expect(frames.length).toBe(2);
    expect(frames[0].data.length).toBe(1045);
    expect(frames[1].data.length).toBe(1044);
    expect(consumed).toBe(2089);
  });

  test("ignores false sync words before the real stream", () => {
    const junk = new Uint8Array([0x00, 0xff, 0xfb, 0x90, 0x00, 0x11, 0x22]);
    const f1 = makeMpeg1L3Frame({ bitrateIdx: 14, srIdx: 1 });
    const f2 = makeMpeg1L3Frame({ bitrateIdx: 14, srIdx: 1 });
    const { frames } = parseMp3Frames(concatBytes(junk, f1, f2));
    expect(frames.length).toBe(2);
    expect(frames[0].offset).toBe(junk.length);
  });
});

describe("probeMp3Metadata & planMp3Seek", () => {
  test("skips ID3v2 tag and computes CBR duration + exact seek plan with 3-frame preroll", () => {
    const id3 = makeId3v2Tag(120); // 130 bytes
    const f1 = makeMpeg1L3Frame({ bitrateIdx: 14, srIdx: 1 }); // 960 bytes @ 48 kHz = 24ms/frame
    const f2 = makeMpeg1L3Frame({ bitrateIdx: 14, srIdx: 1 });
    const totalFileBytes = id3.length + 1000 * f1.length; // 1000 frames = 24.000s

    const meta = probeMp3Metadata(concatBytes(id3, f1, f2), totalFileBytes, 0);
    expect(meta).not.toBeNull();
    expect(meta!.audioStartByte).toBe(130);
    expect(meta!.firstAudioFrameByte).toBe(130);
    expect(meta!.sampleRate).toBe(48000);
    expect(meta!.numberOfChannels).toBe(2);
    expect(meta!.isVbr).toBe(false);
    expect(meta!.durationSec).toBeCloseTo(24.0, 2);

    // Seek to 12.000s = frame 500; with 3 preroll frames → frame 497
    const plan = planMp3Seek(meta!, 12.0);
    expect(plan.prerollFrames).toBe(3);
    expect(plan.trimSamples).toBe(0);
    expect(plan.fetchByteOffset).toBe(130 + 497 * 960);

    // Seek to start → zero preroll, starts at firstAudioFrameByte
    const startPlan = planMp3Seek(meta!, 0);
    expect(startPlan).toEqual({ fetchByteOffset: 130, prerollFrames: 0, trimSamples: 0 });
  });

  test("parses Xing VBR header with 100-entry TOC and skips header frame", () => {
    const headerFrame = makeMpeg1L3Frame({ bitrateIdx: 9, srIdx: 0 }); // 128k @ 44.1 kHz
    const xingOff = 4 + 32; // MPEG1 stereo sideInfo = 32
    writeAscii(headerFrame, xingOff, "Xing");
    writeUint32BE(headerFrame, xingOff + 4, 0x07); // frames + bytes + TOC
    writeUint32BE(headerFrame, xingOff + 8, 10000); // 10000 frames ≈ 261.224s
    writeUint32BE(headerFrame, xingOff + 12, 5_000_000); // 5 MB audio
    for (let i = 0; i < 100; i++) {
      headerFrame[xingOff + 16 + i] = Math.min(255, Math.round((i / 100) * 256));
    }
    const f2 = makeMpeg1L3Frame({ bitrateIdx: 9, srIdx: 0 });

    const meta = probeMp3Metadata(concatBytes(headerFrame, f2), 5_000_000 + headerFrame.length, 0);
    expect(meta).not.toBeNull();
    expect(meta!.isVbr).toBe(true);
    expect(meta!.firstAudioFrameByte).toBe(headerFrame.length);
    expect(meta!.durationSec).toBeCloseTo((10000 * 1152) / 44100, 3);
    expect(meta!.xingToc?.length).toBe(100);

    const midPlan = planMp3Seek(meta!, meta!.durationSec / 2);
    // Midpoint should land near ~2.5 MB
    expect(midPlan.fetchByteOffset).toBeGreaterThan(2_300_000);
    expect(midPlan.fetchByteOffset).toBeLessThan(2_700_000);
  });

  test("parses the real bundled /public/silence.mp3 asset cleanly", () => {
    const silencePath = join(import.meta.dir, "../../../public/silence.mp3");
    const raw = new Uint8Array(readFileSync(silencePath));
    const meta = probeMp3Metadata(raw.subarray(0, 16384), raw.byteLength, 0);
    expect(meta).not.toBeNull();
    expect(meta!.sampleRate).toBeGreaterThan(0);
    expect(meta!.durationSec).toBeGreaterThan(1);

    const { frames } = parseMp3Frames(raw, meta!.firstAudioFrameByte);
    expect(frames.length).toBeGreaterThan(50);
  });
});
