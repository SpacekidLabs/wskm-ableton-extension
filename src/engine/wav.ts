import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

/** WAVE format tags. */
export const WAVE_FORMAT_PCM = 1;
export const WAVE_FORMAT_IEEE_FLOAT = 3;
export const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

export interface WavInfo {
  /** Effective format after resolving WAVE_FORMAT_EXTENSIBLE's sub-format. */
  format: "pcm" | "float";
  /** Raw tag from the fmt chunk (1, 3 or 0xFFFE). */
  formatTag: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  blockAlign: number;
  dataOffset: number;
  dataBytes: number;
  frames: number;
  durationSec: number;
  /** All top-level chunk ids, in order (e.g. fmt, PEAK, cue, LIST, data). */
  chunks: string[];
}

export class WavError extends Error {
  override name = "WavError";
}

const HEADER_PROBE_BYTES = 1 << 16;

/** Parses a RIFF/WAVE header from a buffer that contains at least the chunks up to `data`. */
export function parseWavHeader(buf: Buffer, fileSize = buf.length): WavInfo {
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new WavError("not a RIFF/WAVE file");
  }
  let off = 12;
  let fmt: Omit<WavInfo, "dataOffset" | "dataBytes" | "frames" | "durationSec" | "chunks"> | null = null;
  const chunks: string[] = [];
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    chunks.push(id);
    const body = off + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > buf.length) throw new WavError("truncated fmt chunk");
      const formatTag = buf.readUInt16LE(body);
      const channels = buf.readUInt16LE(body + 2);
      const sampleRate = buf.readUInt32LE(body + 4);
      const blockAlign = buf.readUInt16LE(body + 12);
      const bitsPerSample = buf.readUInt16LE(body + 14);
      let effective = formatTag;
      if (formatTag === WAVE_FORMAT_EXTENSIBLE) {
        if (size < 40 || body + 40 > buf.length) throw new WavError("truncated WAVE_FORMAT_EXTENSIBLE fmt chunk");
        // SubFormat GUID: first two bytes carry the actual format tag.
        effective = buf.readUInt16LE(body + 24);
      }
      if (effective !== WAVE_FORMAT_PCM && effective !== WAVE_FORMAT_IEEE_FLOAT) {
        throw new WavError(`unsupported WAVE format tag ${effective}`);
      }
      fmt = {
        format: effective === WAVE_FORMAT_IEEE_FLOAT ? "float" : "pcm",
        formatTag,
        channels,
        sampleRate,
        bitsPerSample,
        blockAlign,
      };
    } else if (id === "data") {
      if (!fmt) throw new WavError("data chunk before fmt chunk");
      // Some writers leave size 0 / 0xFFFFFFFF while streaming; fall back to file size.
      const available = Math.max(0, fileSize - body);
      const dataBytes = size === 0 || size === 0xffffffff || size > available ? available : size;
      if (fmt.blockAlign <= 0) throw new WavError("invalid blockAlign");
      const frames = Math.floor(dataBytes / fmt.blockAlign);
      return {
        ...fmt,
        dataOffset: body,
        dataBytes,
        frames,
        durationSec: fmt.sampleRate > 0 ? frames / fmt.sampleRate : 0,
        chunks,
      };
    }
    off = body + size + (size & 1);
  }
  throw new WavError("no data chunk found in header region");
}

export async function readWavInfo(path: string): Promise<WavInfo> {
  const fh = await open(path, "r");
  try {
    const { size } = await fh.stat();
    const buf = Buffer.alloc(Math.min(size, HEADER_PROBE_BYTES));
    await fh.read(buf, 0, buf.length, 0);
    return parseWavHeader(buf, size);
  } finally {
    await fh.close();
  }
}

export interface ValidationOptions {
  /** Expected channel count (omit to accept any). */
  channels?: number;
  /** Expected sample rate (omit to accept any). */
  sampleRate?: number;
  /** Reject files shorter than this many frames. Default 1. */
  minFrames?: number;
  /** Scan float payloads for NaN/Infinity. Default true. */
  checkFinite?: boolean;
}

export interface ValidationResult {
  ok: boolean;
  info?: WavInfo;
  problems: string[];
  /** Peak absolute sample value in full-scale units (1.0 = 0 dBFS). */
  peak?: number;
}

/**
 * Validates a processor output before it is allowed anywhere near the Live Set.
 * Never modifies the file.
 */
export async function validateWav(path: string, opts: ValidationOptions = {}): Promise<ValidationResult> {
  const problems: string[] = [];
  let info: WavInfo;
  try {
    info = await readWavInfo(path);
  } catch (e) {
    return { ok: false, problems: [`unreadable WAV: ${(e as Error).message}`] };
  }
  if (info.channels < 1) problems.push("zero channels");
  if (info.sampleRate < 1000 || info.sampleRate > 768000) problems.push(`implausible sample rate ${info.sampleRate}`);
  if (info.frames < (opts.minFrames ?? 1)) problems.push(`too few frames (${info.frames})`);
  if (opts.channels !== undefined && info.channels !== opts.channels) {
    problems.push(`expected ${opts.channels} channel(s), got ${info.channels}`);
  }
  if (opts.sampleRate !== undefined && info.sampleRate !== opts.sampleRate) {
    problems.push(`expected ${opts.sampleRate} Hz, got ${info.sampleRate} Hz`);
  }
  let peak: number | undefined;
  if (problems.length === 0) {
    const scan = await scanSamples(path, info, opts.checkFinite ?? true);
    peak = scan.peak;
    if (scan.nonFinite > 0) problems.push(`${scan.nonFinite} non-finite sample(s) (NaN/Inf)`);
  }
  return { ok: problems.length === 0, info, problems, peak };
}

async function scanSamples(path: string, info: WavInfo, checkFinite: boolean): Promise<{ peak: number; nonFinite: number }> {
  const bytesPerSample = info.bitsPerSample / 8;
  const reader = sampleReader(info);
  if (!reader) return { peak: NaN, nonFinite: 0 };
  const fh = await open(path, "r");
  let peak = 0;
  let nonFinite = 0;
  try {
    const chunk = Buffer.alloc(bytesPerSample * info.channels * 16384);
    let pos = 0;
    while (pos < info.dataBytes) {
      const want = Math.min(chunk.length, info.dataBytes - pos);
      const { bytesRead } = await fh.read(chunk, 0, want, info.dataOffset + pos);
      if (bytesRead <= 0) break;
      const usable = bytesRead - (bytesRead % bytesPerSample);
      for (let i = 0; i < usable; i += bytesPerSample) {
        const v = reader(chunk, i);
        if (!Number.isFinite(v)) {
          if (checkFinite) nonFinite++;
          continue;
        }
        const a = Math.abs(v);
        if (a > peak) peak = a;
      }
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
  return { peak, nonFinite };
}

function sampleReader(info: WavInfo): ((b: Buffer, i: number) => number) | null {
  if (info.format === "float") {
    if (info.bitsPerSample === 32) return (b, i) => b.readFloatLE(i);
    if (info.bitsPerSample === 64) return (b, i) => b.readDoubleLE(i);
    return null;
  }
  switch (info.bitsPerSample) {
    case 8:
      return (b, i) => (b.readUInt8(i) - 128) / 128;
    case 16:
      return (b, i) => b.readInt16LE(i) / 32768;
    case 24:
      return (b, i) => b.readIntLE(i, 3) / 8388608;
    case 32:
      return (b, i) => b.readInt32LE(i) / 2147483648;
    default:
      return null;
  }
}

/**
 * Hash of the sample payload only. CDP writes a PEAK chunk containing a
 * wall-clock timestamp, so whole-file hashes differ between identical runs;
 * the audio data itself is bit-identical. Use this for equivalence tests.
 */
export async function hashWavData(path: string): Promise<string> {
  const info = await readWavInfo(path);
  const fh = await open(path, "r");
  try {
    const h = createHash("sha256");
    h.update(`${info.format}/${info.bitsPerSample}/${info.channels}/${info.sampleRate}|`);
    const chunk = Buffer.alloc(1 << 20);
    let pos = 0;
    while (pos < info.dataBytes) {
      const want = Math.min(chunk.length, info.dataBytes - pos);
      const { bytesRead } = await fh.read(chunk, 0, want, info.dataOffset + pos);
      if (bytesRead <= 0) break;
      h.update(chunk.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return h.digest("hex");
  } finally {
    await fh.close();
  }
}

/**
 * Converts integer PCM (8/16/24-bit) to 32-bit IEEE float, exactly: every
 * integer sample of ≤24 bits is representable in a float32 mantissa, so the
 * conversion is lossless (sample / 2^(bits-1)). Purpose: Live renders 24-bit
 * integer WAVs; CDP writes its output in the input's sample type, so without
 * this any result above 0 dBFS would be clipped.
 *
 * Returns false (and writes nothing) when the input is already float or is
 * 32-bit integer (float32 can't hold 32-bit ints exactly — left untouched).
 */
export async function convertToFloat32(inPath: string, outPath: string): Promise<boolean> {
  const info = await readWavInfo(inPath);
  if (info.format === "float" || info.bitsPerSample > 24) return false;
  const bytes = info.bitsPerSample / 8;
  const scale = 2 ** (info.bitsPerSample - 1);
  const read =
    bytes === 1
      ? (b: Buffer, i: number) => (b.readUInt8(i) - 128) / 128
      : bytes === 2
        ? (b: Buffer, i: number) => b.readInt16LE(i) / scale
        : (b: Buffer, i: number) => b.readIntLE(i, 3) / scale;

  const dataBytes = info.frames * info.channels * 4;
  const header = Buffer.alloc(12 + 8 + 16 + 8);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(header.length - 8 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(WAVE_FORMAT_IEEE_FLOAT, 20);
  header.writeUInt16LE(info.channels, 22);
  header.writeUInt32LE(info.sampleRate, 24);
  header.writeUInt32LE(info.sampleRate * info.channels * 4, 28);
  header.writeUInt16LE(info.channels * 4, 32);
  header.writeUInt16LE(32, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);

  const src = await open(inPath, "r");
  const dst = await open(outPath, "wx"); // never overwrite
  try {
    await dst.write(header, 0, header.length, 0);
    const framesPerChunk = 16384;
    const inBuf = Buffer.alloc(framesPerChunk * info.blockAlign);
    const outBuf = Buffer.alloc(framesPerChunk * info.channels * 4);
    let outPos = header.length;
    for (let f0 = 0; f0 < info.frames; f0 += framesPerChunk) {
      const frames = Math.min(framesPerChunk, info.frames - f0);
      const { bytesRead } = await src.read(inBuf, 0, frames * info.blockAlign, info.dataOffset + f0 * info.blockAlign);
      if (bytesRead < frames * info.blockAlign) throw new WavError("unexpected end of data");
      let o = 0;
      for (let f = 0; f < frames; f++) {
        const base = f * info.blockAlign;
        for (let c = 0; c < info.channels; c++) {
          outBuf.writeFloatLE(read(inBuf, base + c * bytes), o);
          o += 4;
        }
      }
      await dst.write(outBuf, 0, o, outPos);
      outPos += o;
    }
  } finally {
    await src.close();
    await dst.close();
  }
  return true;
}
