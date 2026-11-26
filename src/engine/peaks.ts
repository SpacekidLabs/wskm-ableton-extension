import { open } from "node:fs/promises";
import { readWavInfo } from "./wav.ts";

/**
 * Min/max waveform overview (all channels mixed by max-abs per bucket) for
 * the dialog's waveform displays. Computed host-side so the dialog does not
 * depend on WebAudio decoding inside Live's web view.
 */
export async function computePeaks(path: string, buckets = 800): Promise<{ min: number[]; max: number[]; durationSec: number }> {
  const info = await readWavInfo(path);
  const bytes = info.bitsPerSample / 8;
  const frameBytes = bytes * info.channels;
  const n = Math.max(1, Math.min(buckets, info.frames));
  const min = new Array<number>(n).fill(0);
  const max = new Array<number>(n).fill(0);
  const read = (b: Buffer, i: number): number => {
    if (info.format === "float") return bytes === 4 ? b.readFloatLE(i) : b.readDoubleLE(i);
    if (bytes === 2) return b.readInt16LE(i) / 32768;
    if (bytes === 3) return b.readIntLE(i, 3) / 8388608;
    if (bytes === 4) return b.readInt32LE(i) / 2147483648;
    return (b.readUInt8(i) - 128) / 128;
  };
  const fh = await open(path, "r");
  try {
    const framesPerBucket = info.frames / n;
    const chunkFrames = 32768;
    const buf = Buffer.alloc(chunkFrames * frameBytes);
    for (let f0 = 0; f0 < info.frames; f0 += chunkFrames) {
      const frames = Math.min(chunkFrames, info.frames - f0);
      await fh.read(buf, 0, frames * frameBytes, info.dataOffset + f0 * frameBytes);
      for (let f = 0; f < frames; f++) {
        const bi = Math.min(n - 1, Math.floor((f0 + f) / framesPerBucket));
        for (let c = 0; c < info.channels; c++) {
          const v = read(buf, f * frameBytes + c * bytes);
          if (!Number.isFinite(v)) continue;
          if (v < min[bi]!) min[bi] = v;
          if (v > max[bi]!) max[bi] = v;
        }
      }
    }
  } finally {
    await fh.close();
  }
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return { min: min.map(r), max: max.map(r), durationSec: info.durationSec };
}
