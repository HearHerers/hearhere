// Pure MP3 metadata, frame, and seek-offset parser for byte-range streaming (#140).
// Kept free of DOM / WebCodecs / AudioContext imports so every parser path
// (ID3v2 skipping, MPEG1/2/2.5 Layer III headers, Xing/Info/VBRI tables, CBR/VBR
// seek arithmetic, Content-Range parsing) is unit-testable with `bun test`.

// Bitrate tables in kbps indexed by the 4-bit header field (0 = free, 15 = bad).
const BITRATES_MPEG1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BITRATES_MPEG2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];

// Sample-rate tables in Hz indexed by the 2-bit header field (3 = reserved).
const SAMPLE_RATES: Record<number, readonly number[]> = {
  3: [44100, 48000, 32000, 0], // MPEG1
  2: [22050, 24000, 16000, 0], // MPEG2
  0: [11025, 12000, 8000, 0], // MPEG2.5
};

export interface Mp3FrameHeader {
  mpegVersionBits: number; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
  bitrate: number; // bits per second
  sampleRate: number; // Hz
  padding: number; // 0 or 1
  channels: number; // 1 (mono) or 2 (stereo/joint/dual)
  samplesPerFrame: number; // 1152 (MPEG1 L3) or 576 (MPEG2/2.5 L3)
  frameLength: number; // bytes
  sideInfoSize: number; // bytes between the 4-byte header and Xing/Info tag
}

export interface Mp3Frame {
  offset: number;
  data: Uint8Array;
  samples: number;
  sampleRate: number;
  channels: number;
  bitrate: number;
}

export interface Mp3TrackMeta {
  codec: "mp3";
  sampleRate: number;
  numberOfChannels: number;
  bitrate: number;
  samplesPerFrame: number;
  /** Byte offset right after any leading ID3v2 tag (0 if none). */
  audioStartByte: number;
  /** Byte offset of the first actual audio frame (skips Xing/Info header frame). */
  firstAudioFrameByte: number;
  /** Total file length in bytes (from Content-Range or Content-Length). */
  totalFileBytes: number;
  /** Total audio payload bytes (used for duration + VBR TOC scaling). */
  audioBytes: number;
  /** Estimated or exact track duration in seconds. */
  durationSec: number;
  isVbr: boolean;
  /** 100-entry Xing seek TOC when present in a VBR file. */
  xingToc?: Uint8Array;
}

/**
 * Parse a `Content-Range` response header (e.g. `bytes 0-16383/11345678` or
 * `bytes * /11345678`) and return the total object length in bytes, or null.
 */
export function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const slashIdx = header.lastIndexOf("/");
  if (slashIdx === -1) return null;
  const totalStr = header.slice(slashIdx + 1).trim();
  if (!totalStr || totalStr === "*") return null;
  const total = Number(totalStr);
  return Number.isFinite(total) && total > 0 ? total : null;
}

/**
 * If `bytes` begins with an ID3v2 tag, return its full byte length (including
 * the 10-byte header and optional 10-byte footer). Otherwise return 0.
 */
export function parseId3v2Size(bytes: Uint8Array): number {
  if (bytes.length < 10) return 0;
  // "ID3" magic
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0;
  // Reject invalid version or non-syncsafe size bytes
  if (bytes[3] === 0xff || bytes[4] === 0xff) return 0;
  if ((bytes[6] | bytes[7] | bytes[8] | bytes[9]) & 0x80) return 0;

  const bodySize = (bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9];
  const hasFooter = (bytes[5] & 0x10) !== 0;
  return 10 + bodySize + (hasFooter ? 10 : 0);
}

/**
 * Parse an MPEG Layer III frame header starting at `offset`. Returns null if
 * the 4 bytes do not form a valid Layer III frame header.
 */
export function parseMp3FrameHeader(bytes: Uint8Array, offset: number): Mp3FrameHeader | null {
  if (offset < 0 || offset + 4 > bytes.length) return null;
  if (bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0) return null;

  const ver = (bytes[offset + 1] >> 3) & 0x03;
  const layer = (bytes[offset + 1] >> 1) & 0x03;
  // ver === 1 is reserved; layer === 1 is Layer III (.mp3)
  if (ver === 1 || layer !== 1) return null;

  const bitrateIdx = (bytes[offset + 2] >> 4) & 0x0f;
  const srIdx = (bytes[offset + 2] >> 2) & 0x03;
  const padding = (bytes[offset + 2] >> 1) & 0x01;
  const channelMode = (bytes[offset + 3] >> 6) & 0x03;

  const bitrateKbps = ver === 3 ? BITRATES_MPEG1_L3[bitrateIdx] : BITRATES_MPEG2_L3[bitrateIdx];
  const sampleRate = SAMPLE_RATES[ver]?.[srIdx] ?? 0;
  if (!bitrateKbps || !sampleRate) return null;

  const bitrate = bitrateKbps * 1000;
  const samplesPerFrame = ver === 3 ? 1152 : 576;
  const frameLength = Math.floor(((samplesPerFrame / 8) * bitrate) / sampleRate) + padding;
  if (frameLength < 4) return null;

  const channels = channelMode === 3 ? 1 : 2;
  const sideInfoSize = ver === 3 ? (channels === 1 ? 17 : 32) : channels === 1 ? 9 : 17;

  return {
    mpegVersionBits: ver,
    bitrate,
    sampleRate,
    padding,
    channels,
    samplesPerFrame,
    frameLength,
    sideInfoSize,
  };
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function matchAscii4(bytes: Uint8Array, offset: number, tag: string): boolean {
  if (offset + 4 > bytes.length) return false;
  return (
    bytes[offset] === tag.charCodeAt(0) &&
    bytes[offset + 1] === tag.charCodeAt(1) &&
    bytes[offset + 2] === tag.charCodeAt(2) &&
    bytes[offset + 3] === tag.charCodeAt(3)
  );
}

/**
 * Scan `bytes` from `fromOffset` and extract all complete MPEG Layer III frames.
 * Returns `{ frames, consumed }` where `consumed` is the byte offset immediately
 * following the last complete frame (or the scan position if a trailing frame
 * was truncated so the caller can carry over or re-fetch from `consumed`).
 *
 * When enough bytes follow a candidate frame, verifies the next header sync too
 * so false `0xFF 0xEx` sequences inside padding/metadata don't derail syncing.
 */
export function parseMp3Frames(bytes: Uint8Array, fromOffset = 0): { frames: Mp3Frame[]; consumed: number } {
  const frames: Mp3Frame[] = [];
  let i = Math.max(0, fromOffset);
  let lockedSampleRate = 0;

  while (i + 4 <= bytes.length) {
    const hdr = parseMp3FrameHeader(bytes, i);
    if (!hdr) {
      i++;
      continue;
    }

    // If we haven't locked onto the stream yet and there is room to verify the
    // following frame header, require a valid next frame at i + frameLength.
    if (frames.length === 0 && i + hdr.frameLength + 4 <= bytes.length) {
      const next = parseMp3FrameHeader(bytes, i + hdr.frameLength);
      if (!next || next.sampleRate !== hdr.sampleRate) {
        i++;
        continue;
      }
    }

    // Reject stray false syncs with a mismatched sample rate once locked.
    if (lockedSampleRate > 0 && hdr.sampleRate !== lockedSampleRate) {
      i++;
      continue;
    }

    // Truncated trailing frame — stop before it so caller resumes here.
    if (i + hdr.frameLength > bytes.length) {
      break;
    }

    lockedSampleRate = hdr.sampleRate;
    frames.push({
      offset: i,
      data: bytes.subarray(i, i + hdr.frameLength),
      samples: hdr.samplesPerFrame,
      sampleRate: hdr.sampleRate,
      channels: hdr.channels,
      bitrate: hdr.bitrate,
    });
    i += hdr.frameLength;
  }

  return { frames, consumed: i };
}

/**
 * Inspect the start of an MP3 stream (at `windowOffset` within the full file,
 * usually 0 or `audioStartByte` after skipping a large ID3v2 tag) and extract
 * track metadata needed for WebCodecs configuration, duration reporting, and
 * mid-track byte-range seeking.
 *
 * Returns null if no valid MPEG Layer III frame is present in `bytes`.
 */
export function probeMp3Metadata(bytes: Uint8Array, totalFileBytes: number, windowOffset = 0): Mp3TrackMeta | null {
  if (totalFileBytes <= 0 || bytes.length < 4) return null;

  let localStart = 0;
  let audioStartByte = windowOffset;
  if (windowOffset === 0) {
    const id3Size = parseId3v2Size(bytes);
    if (id3Size > 0) {
      audioStartByte = id3Size;
      if (id3Size >= bytes.length) {
        // Caller must fetch a second range starting at `id3Size`.
        return null;
      }
      localStart = id3Size;
    }
  }

  // Locate the first valid frame (confirmed by a valid second frame if bytes allow).
  let frameLocalOffset = -1;
  let firstHdr: Mp3FrameHeader | null = null;
  for (let i = localStart; i + 4 <= bytes.length; i++) {
    const hdr = parseMp3FrameHeader(bytes, i);
    if (!hdr) continue;
    if (i + hdr.frameLength + 4 <= bytes.length) {
      const next = parseMp3FrameHeader(bytes, i + hdr.frameLength);
      if (!next || next.sampleRate !== hdr.sampleRate) continue;
    }
    frameLocalOffset = i;
    firstHdr = hdr;
    break;
  }

  if (!firstHdr || frameLocalOffset < 0) return null;

  const firstFrameFileByte = windowOffset + frameLocalOffset;
  audioStartByte = firstFrameFileByte;
  let firstAudioFrameByte = firstFrameFileByte;
  let isVbr = false;
  let totalFrames: number | undefined;
  let xingAudioBytes: number | undefined;
  let xingToc: Uint8Array | undefined;

  // Check for Xing (VBR) or Info (CBR LAME header) inside the first frame.
  const xingOffset = frameLocalOffset + 4 + firstHdr.sideInfoSize;
  const isXing = matchAscii4(bytes, xingOffset, "Xing");
  const isInfo = !isXing && matchAscii4(bytes, xingOffset, "Info");
  if ((isXing || isInfo) && xingOffset + 8 <= bytes.length) {
    isVbr = isXing;
    firstAudioFrameByte = firstFrameFileByte + firstHdr.frameLength;
    const flags = readUint32BE(bytes, xingOffset + 4);
    let cursor = xingOffset + 8;
    if ((flags & 0x01) !== 0 && cursor + 4 <= bytes.length) {
      totalFrames = readUint32BE(bytes, cursor);
      cursor += 4;
    }
    if ((flags & 0x02) !== 0 && cursor + 4 <= bytes.length) {
      xingAudioBytes = readUint32BE(bytes, cursor);
      cursor += 4;
    }
    if ((flags & 0x04) !== 0 && cursor + 100 <= bytes.length) {
      xingToc = bytes.slice(cursor, cursor + 100);
    }
  } else {
    // Check for Fraunhofer VBRI header (always at frame + 36 for MPEG1).
    const vbriOffset = frameLocalOffset + 36;
    if (matchAscii4(bytes, vbriOffset, "VBRI") && vbriOffset + 18 <= bytes.length) {
      isVbr = true;
      firstAudioFrameByte = firstFrameFileByte + firstHdr.frameLength;
      xingAudioBytes = readUint32BE(bytes, vbriOffset + 10);
      totalFrames = readUint32BE(bytes, vbriOffset + 14);
    }
  }

  const audioBytes =
    xingAudioBytes && xingAudioBytes > 0 ? xingAudioBytes : Math.max(1, totalFileBytes - firstAudioFrameByte);
  const durationSec =
    totalFrames && totalFrames > 0
      ? (totalFrames * firstHdr.samplesPerFrame) / firstHdr.sampleRate
      : audioBytes / (firstHdr.bitrate / 8);

  if (!(durationSec > 0) || !Number.isFinite(durationSec)) return null;

  return {
    codec: "mp3",
    sampleRate: firstHdr.sampleRate,
    numberOfChannels: firstHdr.channels,
    bitrate: firstHdr.bitrate,
    samplesPerFrame: firstHdr.samplesPerFrame,
    audioStartByte,
    firstAudioFrameByte,
    totalFileBytes,
    audioBytes,
    durationSec,
    isVbr,
    xingToc,
  };
}

export interface Mp3SeekPlan {
  /** Byte offset in the file to start the Range request from. */
  fetchByteOffset: number;
  /** Number of decoded frames to discard before emitting audio (primes bit reservoir). */
  prerollFrames: number;
  /** Remaining sub-frame input samples to trim after discarding preroll frames. */
  trimSamples: number;
}

/**
 * Compute where to start a Range request for seeking to `targetSec` inside an
 * MP3 file, including 3 frames of MP3 bit-reservoir preroll and sub-frame
 * sample trimming so decoded audio aligns cleanly with the requested timestamp.
 */
export function planMp3Seek(meta: Mp3TrackMeta, targetSec: number): Mp3SeekPlan {
  const clamped = meta.durationSec > 0 ? ((targetSec % meta.durationSec) + meta.durationSec) % meta.durationSec : 0;

  if (clamped <= 0.001) {
    return { fetchByteOffset: meta.firstAudioFrameByte, prerollFrames: 0, trimSamples: 0 };
  }

  const targetSample = Math.round(clamped * meta.sampleRate);
  const targetFrame = Math.floor(targetSample / meta.samplesPerFrame);
  const trimSamples = targetSample - targetFrame * meta.samplesPerFrame;
  const prerollFrames = Math.min(targetFrame, 3);
  const startFrame = targetFrame - prerollFrames;

  if (!meta.isVbr) {
    // Exact CBR frame arithmetic. Back up a few bytes (never past
    // firstAudioFrameByte) to absorb 1-byte/frame padding rounding on 44.1 kHz
    // CBR streams so parseMp3Frames locks onto the right sync word cleanly.
    const exactBytes = Math.floor((startFrame * meta.samplesPerFrame * meta.bitrate) / (8 * meta.sampleRate));
    const fetchByteOffset = Math.max(
      meta.firstAudioFrameByte,
      Math.min(meta.totalFileBytes - 1, meta.firstAudioFrameByte + exactBytes)
    );
    return { fetchByteOffset, prerollFrames, trimSamples };
  }

  // VBR with 100-entry Xing seek table.
  if (meta.xingToc && meta.xingToc.length === 100) {
    const startSec = (startFrame * meta.samplesPerFrame) / meta.sampleRate;
    const pct = Math.max(0, Math.min(99.999, (startSec / meta.durationSec) * 100));
    const idx = Math.floor(pct);
    const frac = pct - idx;
    const fa = meta.xingToc[idx];
    const fb = idx < 99 ? meta.xingToc[idx + 1] : 256;
    const fx = fa + (fb - fa) * frac;
    const byteDelta = Math.floor((fx / 256) * meta.audioBytes);
    const fetchByteOffset = Math.max(
      meta.firstAudioFrameByte,
      Math.min(meta.totalFileBytes - 1, meta.audioStartByte + byteDelta)
    );
    return { fetchByteOffset, prerollFrames, trimSamples };
  }

  // VBR fallback without TOC: proportional estimate.
  const startSec = (startFrame * meta.samplesPerFrame) / meta.sampleRate;
  const byteDelta = Math.floor((startSec / meta.durationSec) * meta.audioBytes);
  const fetchByteOffset = Math.max(
    meta.firstAudioFrameByte,
    Math.min(meta.totalFileBytes - 1, meta.firstAudioFrameByte + byteDelta)
  );
  return { fetchByteOffset, prerollFrames, trimSamples };
}
