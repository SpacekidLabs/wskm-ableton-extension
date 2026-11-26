import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface SynthOptions {
  sampleRate?: number;
  seconds?: number;
  /** One frequency per channel. */
  freqs?: number[];
  format?: "f32" | "s16" | "s24";
  extensible?: boolean;
  amplitude?: number;
  /** Inject a NaN at this frame index (float only). */
  nanAt?: number;
}

/** Writes a deterministic test WAV (sine per channel). */
export function makeWav(o: SynthOptions = {}): Buffer {
  const sr = o.sampleRate ?? 48000;
  const freqs = o.freqs ?? [220, 330];
  const ch = freqs.length;
  const frames = Math.round((o.seconds ?? 1) * sr);
  const fmt = o.format ?? "f32";
  const bps = fmt === "f32" ? 32 : fmt === "s24" ? 24 : 16;
  const bytes = bps / 8;
  const amp = o.amplitude ?? 0.5;
  const data = Buffer.alloc(frames * ch * bytes);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      let v = amp * Math.sin((2 * Math.PI * freqs[c]! * i) / sr);
      if (o.nanAt === i && c === 0) v = NaN;
      const off = (i * ch + c) * bytes;
      if (fmt === "f32") data.writeFloatLE(v, off);
      else if (fmt === "s16") data.writeInt16LE(Math.round(v * 32767), off);
      else data.writeIntLE(Math.round(v * 8388607), off, 3);
    }
  }
  const tag = fmt === "f32" ? 3 : 1;
  let fmtChunk: Buffer;
  if (o.extensible) {
    fmtChunk = Buffer.alloc(8 + 40);
    fmtChunk.write("fmt ", 0, "ascii");
    fmtChunk.writeUInt32LE(40, 4);
    fmtChunk.writeUInt16LE(0xfffe, 8);
    fmtChunk.writeUInt16LE(ch, 10);
    fmtChunk.writeUInt32LE(sr, 12);
    fmtChunk.writeUInt32LE(sr * ch * bytes, 16);
    fmtChunk.writeUInt16LE(ch * bytes, 20);
    fmtChunk.writeUInt16LE(bps, 22);
    fmtChunk.writeUInt16LE(22, 24);
    fmtChunk.writeUInt16LE(bps, 26);
    fmtChunk.writeUInt32LE(ch === 2 ? 3 : 4, 28);
    // KSDATAFORMAT_SUBTYPE GUID: {0000000X-0000-0010-8000-00aa00389b71}
    fmtChunk.writeUInt16LE(tag, 32);
    Buffer.from([0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71]).copy(fmtChunk, 34);
  } else {
    fmtChunk = Buffer.alloc(8 + 16);
    fmtChunk.write("fmt ", 0, "ascii");
    fmtChunk.writeUInt32LE(16, 4);
    fmtChunk.writeUInt16LE(tag, 8);
    fmtChunk.writeUInt16LE(ch, 10);
    fmtChunk.writeUInt32LE(sr, 12);
    fmtChunk.writeUInt32LE(sr * ch * bytes, 16);
    fmtChunk.writeUInt16LE(ch * bytes, 20);
    fmtChunk.writeUInt16LE(bps, 22);
  }
  const dataHdr = Buffer.alloc(8);
  dataHdr.write("data", 0, "ascii");
  dataHdr.writeUInt32LE(data.length, 4);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(4 + fmtChunk.length + 8 + data.length, 4);
  riff.write("WAVE", 8, "ascii");
  return Buffer.concat([riff, fmtChunk, dataHdr, data]);
}

export async function tempDir(prefix = "cdp-test-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function writeWav(dir: string, name: string, o: SynthOptions = {}): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, makeWav(o));
  return p;
}

/**
 * Richer deterministic test signal for importer smoke tests: a harmonic tone
 * with vibrato, noise bursts and an amplitude envelope, so pitch-, onset-,
 * grain- and waveset-based processes all find material.
 */
export function makeRichWav(o: { channels: number; seconds: number; sampleRate?: number }): Buffer {
  const sr = o.sampleRate ?? 48000;
  const frames = Math.round(o.seconds * sr);
  const data = Buffer.alloc(frames * o.channels * 4);
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  for (let i = 0; i < frames; i++) {
    const t = i / sr;
    const beat = (t * 4) % 1; // 4 events per second
    const env = Math.exp(-beat * 6);
    for (let c = 0; c < o.channels; c++) {
      const f0 = 220 * (c === 0 ? 1 : 1.5) * (1 + 0.01 * Math.sin(2 * Math.PI * 5 * t));
      let v = 0;
      for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * f0 * h * t) / h;
      v = 0.3 * v * (0.3 + 0.7 * env) + (beat < 0.03 ? 0.4 * rnd() : 0.01 * rnd());
      data.writeFloatLE(Math.max(-0.95, Math.min(0.95, v)), (i * o.channels + c) * 4);
    }
  }
  const hdr = Buffer.alloc(44);
  hdr.write("RIFF", 0, "ascii");
  hdr.writeUInt32LE(36 + data.length, 4);
  hdr.write("WAVEfmt ", 8, "ascii");
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(3, 20);
  hdr.writeUInt16LE(o.channels, 22);
  hdr.writeUInt32LE(sr, 24);
  hdr.writeUInt32LE(sr * o.channels * 4, 28);
  hdr.writeUInt16LE(o.channels * 4, 32);
  hdr.writeUInt16LE(32, 34);
  hdr.write("data", 36, "ascii");
  hdr.writeUInt32LE(data.length, 40);
  return Buffer.concat([hdr, data]);
}
