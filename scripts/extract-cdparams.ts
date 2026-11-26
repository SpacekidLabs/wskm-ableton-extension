// Cross-checks the processor registry against CDP's own parameter metadata.
//
//   node scripts/extract-cdparams.ts            # compare registry ↔ cdparams
//   node scripts/extract-cdparams.ts 197 2      # dump cdparams for process 197 mode 2
//
// `cdparams` is the program Sound Loom uses to build its parameter dialogs.
// It takes the process number, mode and properties of the input file and
// prints one line per parameter:
//   <DISPLAY> "<NAME>" <D|I> <min> <max> <default> <displayLo> <displayHi>
//   CHECKBUTTON "<NAME>"            (for flags)
//   ENDPARAMS
// Ranges can depend on the input (sample rate, analysis window count…), so we
// query with a representative 48 kHz, 2 s file.
import { spawnSync } from "node:child_process";
import { locateCdp, programPath } from "../src/engine/cdp.ts";
import { builtinCuratedDefs } from "../src/engine/registry/registry.ts";
import type { ProcessorDef } from "../src/engine/registry/types.ts";

export interface CdParam {
  display: string;
  name: string;
  /** i/d constant int/double; I/D may also be a breakpoint file. */
  kind?: "d" | "D" | "i" | "I";
  min?: number;
  max?: number;
  def?: number;
  dlo?: number;
  dhi?: number;
}

export function parseCdparams(out: string): CdParam[] {
  const params: CdParam[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("ENDPARAMS")) break;
    const m = /^(\w+)\s+"([^"]*)"(?:\s+([dDiI])\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(\S+)\s+(\S+))?)?/.exec(line.trim());
    if (!m) continue;
    params.push({
      display: m[1]!,
      name: m[2]!,
      ...(m[3] ? { kind: m[3] as CdParam["kind"], min: +m[4]!, max: +m[5]!, def: +m[6]!, dlo: +(m[7] ?? m[4]!), dhi: +(m[8] ?? m[5]!) } : {}),
    });
  }
  return params;
}

function query(bin: string, def: ProcessorDef): string {
  const sr = 48000;
  const dur = 2;
  const spectral = def.domain === "spectral";
  // process mode infilecnt filetype infilesize insams srate chans wanted wlength linecnt arate frametime nyquist dur
  const windows = Math.round(dur / (1024 / 3 / sr));
  const args = spectral
    ? [def.cdpProcess, def.mode ?? 0, 1, 24, 0, sr * dur, sr, 1, 1026, windows, 0, sr / (1024 / 3), 1024 / 3 / sr, sr / 2, dur]
    : [def.cdpProcess, def.mode ?? 0, 1, 1, 0, sr * dur, sr, 1, 0, 0, 0, 0, 0, sr / 2, dur];
  const r = spawnSync(bin, args.map(String), { encoding: "utf8" });
  return r.stdout;
}

async function main() {
  const install = await locateCdp();
  const bin = programPath(install, "cdparams");
  if (process.argv[2]) {
    const out = spawnSync(bin, [process.argv[2], process.argv[3] ?? "0", "1", "1", "0", "96000", "48000", "1", "0", "0", "0", "0", "0", "24000", "2"], { encoding: "utf8" }).stdout;
    console.log(out);
    console.log(JSON.stringify(parseCdparams(out), null, 2));
    return;
  }
  let problems = 0;
  // Curated entries only: generated ones are produced from cdparams by scripts/import-cdp.ts.
  for (const def of builtinCuratedDefs()) {
    if (def.cdpProcess === undefined) continue;
    const cd = parseCdparams(query(bin, def));
    const numeric = def.params.filter((p) => p.type !== "bool");
    const flags = def.params.filter((p) => p.type === "bool");
    const cdNum = cd.filter((p) => p.kind);
    const cdFlags = cd.filter((p) => !p.kind);
    const diffs: string[] = [];
    if (cdNum.length !== numeric.length) diffs.push(`numeric params: registry ${numeric.length}, cdparams ${cdNum.length}`);
    if (cdFlags.length !== flags.length) diffs.push(`flags: registry ${flags.length}, cdparams ${cdFlags.length}`);
    numeric.forEach((p, i) => {
      const c = cdNum[i];
      if (!c) return;
      if ((p.type === "int") !== /[iI]/.test(c.kind!)) diffs.push(`${p.id}: type ${p.type} vs ${c.kind}`);
      if (p.min !== undefined && !p.minFrom && Math.abs(p.min - c.min!) > 1e-6) diffs.push(`${p.id}: min ${p.min} vs ${c.min}`);
      if (p.max !== undefined && !p.maxFrom && Math.abs(p.max - c.max!) > 1e-6) diffs.push(`${p.id}: max ${p.max} vs ${c.max}`);
      if (typeof p.default === "number" && Math.abs(p.default - c.def!) > 1e-6) diffs.push(`${p.id}: default ${p.default} vs ${c.def}`);
    });
    problems += diffs.length;
    console.log(`${diffs.length ? "✘" : "✔"} ${def.id}${diffs.length ? "\n    " + diffs.join("\n    ") : ""}`);
  }
  if (problems) process.exitCode = 1;
}

if (import.meta.main) await main();
