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
