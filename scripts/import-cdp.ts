// Imports the CDP library into src/engine/registry/generated.json.
//
//   node tools/cdparams-ext/build.mjs <CDP8 source>       # once
//   node scripts/import-cdp.ts <CDP8 source> [--only modify] [--jobs 8]
//
// Pipeline (all facts come from CDP itself):
//   1. CDP8 source: every `strcmp(prog_identifier_from_cmdline,"sub") … dz->process = NAME`
//      pair, process numbers from #defines, mode counts from get_maxmode() / dz->maxmode.
//   2. tools/cdparams-ext: parameter names, types, ranges, defaults, display ranges
//      (= stock cdparams) plus positional/option/flag layout and flag letters.
//      Input-dependent limits are found by querying twice with different
//      sample rate / duration / window count.
//   3. Smoke tests with the installed executables on generated test audio, each
//      run in its own temp dir: input kind (sound/analysis), output kind
//      (via sfprops), mono/stereo support, determinism, output length, and that
//      the option flags are accepted. Only passing entries are emitted.
//   4. docs/IMPORT_REPORT.md lists every candidate with its outcome.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdtempSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers";
import { locateCdp, programPath, type CdpInstallation } from "../src/engine/cdp.ts";
import { builtinCuratedDefs } from "../src/engine/registry/registry.ts";
import type { ParamDef, ProcessorDef } from "../src/engine/registry/types.ts";
import { hashWavData, readWavInfo } from "../src/engine/wav.ts";

const root = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const srcRoot = resolve(args.find((a) => !a.startsWith("--")) ?? process.env.CDP8_SRC ?? "");
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined;
const JOBS = Number(args.includes("--jobs") ? args[args.indexOf("--jobs") + 1] : 8);
const dev = join(srcRoot, "dev");
if (!existsSync(join(dev, "include", "processno.h"))) {
  console.error("usage: node scripts/import-cdp.ts <CDP8 source root>");
  process.exit(1);
}
const EXT = join(root, "tools", "cdparams-ext", "bin");
if (!existsSync(join(EXT, "cdparams_ext"))) {
  console.error("build the metadata tools first: node tools/cdparams-ext/build.mjs <CDP8 source root>");
  process.exit(1);
}

// ------------------------------------------------------------ 1. source tables

const SKIP_PROGRAMS = new Set([
  "housekeep", // file management (copy/delete/bundle) — not a sound transformation
  "sndinfo", "pitchinfo", "specinfo", // analysis reports (text output)
  "submix", // mixfiles / multiple inputs
  "synth", // generates sound from nothing
  "pvoc", // analysis/resynthesis itself (pipeline does this)
]);
const DIR_PROGRAM: Record<string, string> = {
  editsf: "sfedit", env: "envel", houskeep: "housekeep", pv: "pvoc", submix: "submix",
};
const STEM_PROGRAM: Record<string, string> = { speculation: "speculate", strans_multi: "strans", synthesis: "synth", echo: "sfecho" };

interface SrcEntry {
  file: string;
  program: string;
  sub: string;
  constName: string;
  process: number;
  maxmode: number;
  /** false when the mode count is only a guess from `dz->maxmode = N` in a multi-process file. */
  modesFromTable: boolean;
}

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : d.name.endsWith(".c") || d.name.endsWith(".h") ? [join(dir, d.name)] : []));
}

function readSourceTables(install: CdpInstallation) {
  const files = walk(dev);
  const text = new Map(files.map((f) => [f, readFileSync(f, "latin1").replace(/\r\n/g, "\n")]));
  const defines = new Map<string, number>();
  for (const t of text.values()) for (const m of t.matchAll(/^#define\s+([A-Z][A-Z0-9_]*)\s+\(?\s*(\d+)\s*\)?/gm)) if (!defines.has(m[1]!)) defines.set(m[1]!, Number(m[2]));
  // get_maxmode(): case(NAME): [case(NAME2):] maxmode = N; break;
  const maxmode = new Map<string, number>();
  const tk = [...text.entries()].find(([f]) => f.endsWith("cdp2k/tklib1.c"))![1];
  const body = tk.slice(tk.indexOf("int get_maxmode(int process)"));
  let pending: string[] = [];
  for (const line of body.split("\n")) {
    for (const c of line.matchAll(/case\s*\(\s*([A-Z0-9_]+)\s*\)\s*:/g)) pending.push(c[1]!);
    const mm = /maxmode\s*=\s*(\d+)/.exec(line);
    if (mm) {
      for (const p of pending) maxmode.set(p, Number(mm[1]));
      pending = [];
    }
    if (/^\s*default\s*:/.test(line)) break;
  }
  const entries: SrcEntry[] = [];
  const unresolved: string[] = [];
  for (const [f, t] of text) {
    if (!f.endsWith(".c")) continue;
    const rel = f.slice(dev.length + 1);
    const dir = rel.split("/")[0]!;
    const stem = basename(f, ".c");
    const program = stem.startsWith("ap_") ? (DIR_PROGRAM[dir] ?? dir) : (STEM_PROGRAM[stem] ?? stem);
    const fileModes = [...t.matchAll(/dz->maxmode\s*=\s*(\d+)/g)].map((m) => Number(m[1]));
    for (const m of t.matchAll(/strcmp\(\s*prog_identifier_from_cmdline\s*,\s*"([^"]+)"\s*\)\s*\)\s*dz->process\s*=\s*([A-Z0-9_]+)/g)) {
      const [, sub, constName] = m as unknown as [string, string, string];
      const process = defines.get(constName);
      if (process === undefined) {
        unresolved.push(`${rel}: ${sub} → ${constName} (no #define)`);
        continue;
      }
      if (!existsSync(programPath(install, program))) {
        unresolved.push(`${rel}: ${sub} → program "${program}" not installed`);
        continue;
      }
      const fromTable = maxmode.has(constName);
      const mm = maxmode.get(constName) ?? (fileModes.length ? Math.max(...fileModes) : 0);
      entries.push({ file: rel, program, sub, constName, process, maxmode: mm, modesFromTable: fromTable || mm === 0 });
    }
  }
  return { entries, unresolved };
}

// ------------------------------------------------------------ process helpers

function run(cmd: string, argv: string[], cwd: string, timeoutMs = 30000): Promise<{ code: number | null; out: string; timedOut: boolean }> {
  return new Promise((res) => {
    let out = "";
    const child = spawn(cmd, argv, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "", CDP_NOCLIP_FLOATS: "1" } });
    let timedOut = false;
    const t = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => (out = (out + d.toString("latin1")).slice(-20000)));
    child.stderr.on("data", (d: Buffer) => (out = (out + d.toString("latin1")).slice(-20000)));
    child.on("error", (e) => {
      clearTimeout(t);
      res({ code: -1, out: String(e), timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(t);
      res({ code, out, timedOut });
    });
  });
}

// ------------------------------------------------------------ 2. cdparams metadata

/** code: i/d = constant int/double, I/D = may also be a breakpoint file (time-varying). */
interface CdLine { display: string; name: string; code?: string; min?: number; max?: number; def?: number; dlo?: number; dhi?: number }
interface CdMeta {
  lines: CdLine[];
  counts: Record<string, number>;
  paramList: string;
  optionList: string;
  optionFlags: string;
  variantList: string;
  variantFlags: string;
  tool: string;
}

const SR = 48000;
const DUR = 2;
function cdArgs(proc: number, mode: number, o: { analysis: boolean; sr?: number; dur?: number; windows?: number }) {
  const sr = o.sr ?? SR;
  const dur = o.dur ?? DUR;
  const dfac = 1024 / 4; // matches pvoc anal defaults closely enough for range purposes
  const windows = o.windows ?? Math.round((dur * sr) / dfac);
  return o.analysis
    ? [proc, mode, 1, 24, 0, Math.round(sr * dur), sr, 1, 1026, windows, 0, sr / dfac, dfac / sr, sr / 2, dur]
    : [proc, mode, 1, 1, 0, Math.round(sr * dur), sr, 1, 0, 0, 0, 0, 0, sr / 2, dur];
}

async function queryCd(proc: number, mode: number, o: Parameters<typeof cdArgs>[2]): Promise<CdMeta | null> {
  for (const tool of ["cdparams_ext", "cdparams_other_ext"]) {
    const r = await run(join(EXT, tool), cdArgs(proc, mode, o).map(String), tmpdir(), 10000);
    if (!r.out.includes("EXT END")) continue;
    const lines: CdLine[] = [];
    for (const l of r.out.split("\n")) {
      if (l.startsWith("ENDPARAMS")) break;
      // e.g. LINEAR "GAIN" D -96 96 0 -24 24   |   NUMERIC "LEVEL" d 0.00003 1 0.9   |   CHECKBUTTON "SMOOTHER"
      const m = /^(\w+)\s+"([^"]*)"(?:\s+([dDiI])\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(\S+)\s+(\S+))?)?/.exec(l.trim());
      if (m) lines.push({ display: m[1]!, name: m[2]!, ...(m[3] ? { code: m[3], min: +m[4]!, max: +m[5]!, def: +m[6]!, dlo: m[7] !== undefined ? +m[7] : +m[4]!, dhi: m[8] !== undefined ? +m[8] : +m[5]! } : {}) });
    }
    const ext = (k: string) => (new RegExp(`^EXT ${k} ?(.*)$`, "m").exec(r.out)?.[1] ?? "").replace(/\s+$/, "");
    const counts = Object.fromEntries([...ext("counts").matchAll(/(\w+)=(-?\d+)/g)].map((m) => [m[1]!, Number(m[2])]));
    return { lines, counts, paramList: ext("param_list"), optionList: ext("option_list"), optionFlags: ext("option_flags"), variantList: ext("variant_list"), variantFlags: ext("variant_flags"), tool };
  }
  return null;
}

const camel = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+([a-z0-9])/g, (_, c: string) => c.toUpperCase()).replace(/[^a-zA-Z0-9]/g, "").replace(/^(\d)/, "p$1") || "param";
const title = (s: string) => s.toLowerCase().replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/** Builds ParamDefs from cdparams lines + layout. Returns null if the layout is inconsistent. */
function buildParams(meta: CdMeta, alt: { nyq?: CdMeta | null; dur?: CdMeta | null; win?: CdMeta | null }): { params: ParamDef[]; problem?: string } {
  const numeric = meta.lines.filter((l) => l.code);
  const checks = meta.lines.filter((l) => !l.code);
  // param_list has one code per *possible* param; '0' marks internal/unused slots.
  const positionalCodes = [...meta.paramList].filter((c) => c !== "0");
  const pc = meta.counts.param ?? 0;
  const oc = meta.counts.option ?? 0;
  const vpc = meta.counts.variant_param ?? 0;
  if (numeric.length !== pc + oc + vpc) return { params: [], problem: `numeric lines ${numeric.length} ≠ params ${pc} + options ${oc} + variant params ${vpc}` };
  const bareVariants = [...meta.variantList].map((c, i) => ({ c, flag: meta.variantFlags[i] })).filter((v) => v.c === "0");
  const paramVariants = [...meta.variantList].map((c, i) => ({ c, flag: meta.variantFlags[i] })).filter((v) => v.c !== "0");
  if (checks.length !== bareVariants.length) return { params: [], problem: `checkbuttons ${checks.length} ≠ bare flags ${bareVariants.length}` };
  const ids = new Set<string>();
  const uid = (n: string) => {
    let id = camel(n);
    while (ids.has(id)) id += "X";
    ids.add(id);
    return id;
  };
  const params: ParamDef[] = [];
  numeric.forEach((l, i) => {
    let cli: ParamDef["cli"];
    let code: string | undefined;
    if (i < pc) {
      cli = { kind: "positional" };
      code = positionalCodes[i];
    } else if (i < pc + oc) {
      cli = { kind: "flag", flag: `-${meta.optionFlags[i - pc]}` };
      code = meta.optionList[i - pc];
    } else {
      const v = paramVariants[i - pc - oc]!;
      cli = { kind: "flag", flag: `-${v.flag}` };
      code = v.c;
    }
    const nyq = alt.nyq?.lines.filter((x) => x.code)[i];
    const dur = alt.dur?.lines.filter((x) => x.code)[i];
    const win = alt.win?.lines.filter((x) => x.code)[i];
    const maxFrom = win && win.max !== l.max ? "analysisWindows" : nyq && nyq.max !== l.max ? "nyquist" : dur && dur.max !== l.max ? "durationSec" : undefined;
    const isInt = /[iI]/.test(l.code!);
    const lo = l.min!;
    const hi = l.max!;
    const def = Math.min(hi, Math.max(lo, l.def!));
    params.push({
      id: uid(l.name),
      label: title(l.name),
      type: isInt ? "int" : "float",
      cli,
      description: `${title(l.name)} (CDP range ${lo} to ${hi}).`,
      default: isInt ? Math.round(def) : def,
      min: lo,
      max: hi,
      ...(maxFrom ? { maxFrom } : {}),
      displayMin: Math.max(lo, l.dlo!),
      displayMax: Math.min(hi, l.dhi!),
      scale: /LOG/.test(l.display) && lo > 0 ? "log" : "linear",
      ...(/[A-Z]/.test(l.code!) || (code && /[A-Z]/.test(code)) ? { timeVarying: true } : {}),
    });
  });
  checks.forEach((l, i) => {
    params.push({ id: uid(l.name), label: title(l.name), type: "bool", cli: { kind: "switch", flag: `-${bareVariants[i]!.flag}` }, description: `${title(l.name)} (flag -${bareVariants[i]!.flag}).`, default: false });
  });
  for (const p of params) if (p.cli.kind !== "positional" && !/^-[a-zA-Z]$/.test(p.cli.flag)) return { params: [], problem: `bad flag letter ${p.cli.flag}` };
  return { params };
}

// ------------------------------------------------------------ 3. smoke tests

// Short path without spaces; runs also use relative file names (see pipeline.ts).
const work = join(tmpdir(), "cdp-import");
interface Fixtures { mono: string; stereo: string; ana: string }

async function fixtures(install: CdpInstallation): Promise<Fixtures> {
  mkdirSync(work, { recursive: true });
  const { makeRichWav } = await import("../test/helpers.ts");
  const mono = join(work, "mono.wav");
  const stereo = join(work, "stereo.wav");
  writeFileSync(mono, makeRichWav({ channels: 1, seconds: DUR }));
  writeFileSync(stereo, makeRichWav({ channels: 2, seconds: DUR }));
  const ana = join(work, "mono.ana");
  rmSync(ana, { force: true });
  const r = await run(programPath(install, "pvoc"), ["anal", "1", mono, ana], work);
  if (r.code !== 0) throw new Error("pvoc anal failed: " + r.out);
  return { mono, stereo, ana };
}

async function fileKind(install: CdpInstallation, path: string): Promise<"sound" | "analysis" | "other" | "missing"> {
  if (!existsSync(path)) return "missing";
  const r = await run(programPath(install, "sfprops"), [path], dirname(path), 10000);
  const t = /File type:\s*(\w+)/i.exec(r.out)?.[1]?.toLowerCase();
  if (t === "soundfile") return "sound";
  if (t && /anal/.test(t)) return "analysis";
  try {
    const i = await readWavInfo(path);
    if (i.channels > 64 && i.format === "float") return "analysis";
  } catch {
    /* not a wav */
  }
  return "other";
}

interface Smoke {
  ok: boolean;
  /** Parameters actually used (analysis-file defaults when the input is analysis). */
  params?: ParamDef[];
  stereoOnly?: boolean;
  reason?: string;
  inKind?: "sound" | "analysis";
  outKind?: "sound" | "analysis";
  channels?: "any" | "mono";
  deterministic?: boolean;
  length?: "same" | "variable";
  flagsOk?: boolean;
  /** Output channel count when it differs from the (mono) input, e.g. 2 for pans. */
  outChannels?: 1 | 2;
}

function argvFor(e: SrcEntry, mode: number, params: ParamDef[], input: string, output: string, withFlags: boolean): string[] {
  const a = [e.sub, ...(mode > 0 ? [String(mode)] : []), input, output];
  for (const p of params) if (p.cli.kind === "positional") a.push(String(p.default));
  if (withFlags) for (const p of params) if (p.cli.kind === "flag") a.push(`${p.cli.flag}${p.default}`);
  return a;
}

const lastError = (out: string) =>
  out.split(/\r|\n/).map((l) => l.trim()).filter((l) => /^ERROR|doesn't work|Cannot|can't|Insufficient|Unknown|out of range|INVALID|INCORRECT/i.test(l)).slice(-2).join(" / ").slice(0, 200) || out.trim().split("\n").slice(-1)[0]?.slice(0, 200) || "no output";

async function smoke(
  install: CdpInstallation,
  fx: Fixtures,
  e: SrcEntry,
  mode: number,
  soundParams: ParamDef[],
  analysisParams: () => Promise<ParamDef[] | null>,
): Promise<Smoke> {
  const exe = programPath(install, e.program);
  let params = soundParams;
  const attempt = async (input: string, ext: string, withFlags = false) => {
    const d = mkdtempSync(join(work, "run-"));
    const inName = `in${input.endsWith(".ana") ? ".ana" : ".wav"}`;
    copyFileSync(input, join(d, inName));
    const out = join(d, `out${ext}`);
    const r = await run(exe, argvFor(e, mode, params, inName, `out${ext}`, withFlags), d, 30000);
    const kind = r.code === 0 ? await fileKind(install, out) : "missing";
    return { d, r, out, kind };
  };
  const cleanup = (...ds: string[]) => ds.forEach((d) => rmSync(d, { recursive: true, force: true }));

  // Sound input first.
  let first = await attempt(fx.mono, ".wav");
  let inKind: Smoke["inKind"] = "sound";
  if (first.r.timedOut) {
    cleanup(first.d);
    return { ok: false, reason: "timed out (30 s) on 2 s input" };
  }
  if (first.kind === "missing" || first.kind === "other") {
    const why = first.kind === "other" ? "output is not a sound/analysis file" : lastError(first.r.out);
    cleanup(first.d);
    // Spectral? Use defaults computed for an analysis file (window-dependent ranges).
    const ap = await analysisParams();
    const saved = params;
    if (ap) params = ap;
    const ana = await attempt(fx.ana, ".ana");
    if (ana.kind === "sound" || ana.kind === "analysis") {
      first = ana;
      inKind = "analysis";
    } else {
      const why2 = ana.kind === "other" ? "output is not a sound/analysis file" : lastError(ana.r.out);
      cleanup(ana.d);
      params = saved;
      // Stereo-only processes (spin, phase…).
      const st = /stereo/i.test(why) ? await attempt(fx.stereo, ".wav") : null;
      if (st && st.kind === "sound") {
        const i = await readWavInfo(st.out).catch(() => null);
        cleanup(st.d);
        if (i && i.channels === 2 && i.frames > 0) {
          return { ok: true, params, inKind: "sound", outKind: "sound", channels: "any", stereoOnly: true, deterministic: true, length: Math.abs(i.durationSec - DUR) < 0.01 ? "same" : "variable", flagsOk: !params.some((p) => p.cli.kind === "flag") };
        }
      } else if (st) cleanup(st.d);
      return { ok: false, reason: `sound input: ${why}; analysis input: ${why2}` };
    }
  }
  const outKind = first.kind as "sound" | "analysis";
  if (inKind === "sound" && outKind === "analysis") {
    cleanup(first.d);
    return { ok: false, reason: "sound → analysis output (not placeable)" };
  }
  // Output length (sound outputs only; analysis outputs are resynthesised by the pipeline).
  let length: Smoke["length"] = "variable";
  let outChannels: Smoke["outChannels"];
  if (outKind === "sound") {
    try {
      const i = await readWavInfo(first.out);
      if (i.channels > 2) {
        cleanup(first.d);
        return { ok: false, reason: `writes ${i.channels}-channel output (Live clips are mono/stereo)` };
      }
      if (i.channels === 2) outChannels = 2;
      if (i.frames < 1) {
        cleanup(first.d);
        return { ok: false, reason: "empty output" };
      }
      length = inKind === "sound" && Math.abs(i.durationSec - DUR) < 0.01 ? "same" : "variable";
    } catch (err) {
      cleanup(first.d);
      return { ok: false, reason: `unreadable output: ${(err as Error).message}` };
    }
  }
  // Determinism.
  const again = await attempt(inKind === "sound" ? fx.mono : fx.ana, outKind === "sound" ? ".wav" : ".ana");
  let deterministic = false;
  try {
    deterministic = again.kind === first.kind && (outKind === "sound" ? (await hashWavData(again.out)) === (await hashWavData(first.out)) : readFileSync(again.out).subarray(-65536).equals(readFileSync(first.out).subarray(-65536)));
  } catch {
    deterministic = false;
  }
  // Stereo.
  let channels: Smoke["channels"] = "mono";
  if (inKind === "sound" && !outChannels) {
    const st = await attempt(fx.stereo, ".wav");
    if (st.kind === "sound") {
      const i = await readWavInfo(st.out).catch(() => null);
      if (i && i.channels === 2) channels = "any";
    }
    cleanup(st.d);
  }
  // Option flags with explicit default values must be accepted.
  let flagsOk = true;
  if (params.some((p) => p.cli.kind === "flag")) {
    const f = await attempt(inKind === "sound" ? fx.mono : fx.ana, outKind === "sound" ? ".wav" : ".ana", true);
    flagsOk = f.kind === first.kind;
    cleanup(f.d);
  }
  cleanup(first.d, again.d);
  return { ok: true, params, inKind, outKind, channels: outChannels ? "mono" : channels, deterministic, length, flagsOk, outChannels };
}

// ------------------------------------------------------------ usage text (labels/help)

async function usage(install: CdpInstallation, e: SrcEntry): Promise<string> {
  const r = await run(programPath(install, e.program), [e.sub], tmpdir(), 5000);
  return r.out.replace(/\r/g, "").replace(/^CDP Release[^\n]*\n/m, "").trim().slice(0, 6000);
}
function modeLabel(text: string, mode: number): string | undefined {
  const m = new RegExp(`^\\s*\\(?${mode}\\)\\s+(.+)$`, "m").exec(text) ?? new RegExp(`^\\s*MODE\\s+${mode}\\s*[:\\-]\\s*(.+)$`, "mi").exec(text);
  return m?.[1]?.trim().replace(/\s+/g, " ").replace(/[.:]$/, "").slice(0, 70);
}
function summary(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const desc = lines.find((l) => !/^(USAGE|OR:|where|Type '|MODES?\b|\d+\)|[a-z]+ [a-z_]+ \d)/i.test(l) && /[a-z]/i.test(l) && l.length > 12);
  return (desc ?? "").replace(/\s+/g, " ").slice(0, 300);
}

const CATEGORY: Record<string, string> = {
  modify: "Modify", distort: "Distort (wavesets)", blur: "Spectral: Blur", focus: "Spectral: Focus", hilite: "Spectral: Highlight", spec: "Spectral: Simple",
  stretch: "Spectral: Stretch", strange: "Spectral: Strange", morph: "Spectral: Morph", formants: "Spectral: Formants", pitch: "Spectral: Pitch", combine: "Spectral: Combine",
  repitch: "Pitch data", hfperm: "Harmonic field", extend: "Extend", envel: "Envelope", filter: "Filter", grain: "Grain", texture: "Texture", sfedit: "Edit",
};
const categoryFor = (e: SrcEntry, analysis: boolean) =>
  CATEGORY[e.program] ?? (analysis ? "CDP 7/8: Spectral" : e.file.startsWith("science/") ? "CDP 8: Science" : "CDP 7/8: Additions");

// ------------------------------------------------------------ main

async function pool<T>(items: T[], n: number, fn: (t: T, i: number) => Promise<unknown>) {
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]!, i);
    }
  }));
}

const install = await locateCdp();
const { entries, unresolved } = readSourceTables(install);
const curated = builtinCuratedDefs();
const curatedKeys = new Set(curated.map((d) => `${d.program}/${d.subcommand}/${d.mode ?? 0}`));
const candidates = entries
  .filter((e) => !SKIP_PROGRAMS.has(e.program) && (!only || e.program === only))
  .flatMap((e) => [
    ...(e.maxmode > 0 ? Array.from({ length: e.maxmode }, (_, i) => ({ e, mode: i + 1 })) : [{ e, mode: 0 }]),
    // Guessed mode counts: the program may really be modeless.
    ...(e.maxmode > 0 && !e.modesFromTable ? [{ e, mode: 0 }] : []),
  ])
  .filter(({ e, mode }) => !curatedKeys.has(`${e.program}/${e.sub}/${mode}`));
console.log(`${entries.length} source entries, ${unresolved.length} unresolved, ${candidates.length} candidates (program × mode), ${JOBS} parallel`);

const fx = await fixtures(install);
const usageCache = new Map<string, Promise<string>>();
const report: { key: string; outcome: string }[] = [];
const out: ProcessorDef[] = [];
let done = 0;

await pool(candidates, JOBS, async ({ e, mode }) => {
  const key = `${e.program} ${e.sub}${mode ? ` ${mode}` : ""}`;
  const note = (outcome: string) => report.push({ key, outcome });
  try {
    const meta = await queryCd(e.process, mode, { analysis: false });
    if (!meta) return note("✘ cdparams has no entry for this process/mode");
    if ((meta.counts.special ?? 0) !== 0) return note("✘ needs an extra data file (not supported yet)");
    let { params, problem } = buildParams(meta, {
      nyq: await queryCd(e.process, mode, { analysis: false, sr: 96000 }),
      dur: await queryCd(e.process, mode, { analysis: false, dur: 7 }),
    });
    if (problem) return note(`✘ parameter layout: ${problem}`);
    const analysisParams = async () => {
      // Ranges/defaults with analysis-file properties (window-dependent limits).
      const ameta = await queryCd(e.process, mode, { analysis: true });
      if (!ameta) return null;
      const rebuilt = buildParams(ameta, { win: await queryCd(e.process, mode, { analysis: true, windows: 9999 }), nyq: await queryCd(e.process, mode, { analysis: true, sr: 96000 }) });
      return rebuilt.problem ? null : rebuilt.params;
    };
    const s = await smoke(install, fx, e, mode, params, analysisParams);
    if (!s.ok) return note(`✘ ${s.reason}`);
    params = s.params ?? params;
    if (!s.flagsOk) params = params.filter((p) => p.cli.kind !== "flag");
    if (!usageCache.has(key.split(" ").slice(0, 2).join(" "))) usageCache.set(key.split(" ").slice(0, 2).join(" "), usage(install, e));
    const help = await usageCache.get(key.split(" ").slice(0, 2).join(" "))!;
    const ml = mode ? modeLabel(help, mode) : undefined;
    const spectral = s.inKind === "analysis";
    const def: ProcessorDef = {
      id: `${e.program}.${e.sub.toLowerCase().replace(/[^a-z0-9]/g, "")}${mode ? `.m${mode}` : ""}`,
      name: `${e.program} ${e.sub}${mode ? ` ${mode}` : ""}${ml ? ` — ${ml}` : ""}`,
      category: categoryFor(e, spectral),
      description: summary(help) || `${e.program} ${e.sub}`,
      program: e.program,
      subcommand: e.sub,
      ...(mode ? { mode } : {}),
      cdpProcess: e.process,
      domain: spectral ? "spectral" : "time",
      io: { in: s.inKind!, out: s.outKind! },
      input: { channels: spectral ? "mono" : s.stereoOnly ? "stereo" : s.channels! },
      output: { length: s.length!, ...(s.outChannels ? { channels: s.outChannels } : {}) },
      params,
      deterministic: !!s.deterministic,
      docs: "https://www.composersdesktop.com/docs/html/ccdpndex.htm",
      platforms: ["darwin-x64", "darwin-arm64-rosetta", "win32-x64", "linux-x64"],
      usage: help,
      verification: {
        status: "smoke-tested",
        cdpVersion: install.version,
        date: new Date().toISOString().slice(0, 10),
        notes: [s.flagsOk ? "" : "option flags rejected with defaults — flags omitted", s.deterministic ? "" : "non-deterministic"].filter(Boolean).join("; ") || undefined,
      },
    };
    out.push(def);
    note(`✔ ${spectral ? "spectral" : "time"}, ${s.stereoOnly ? "stereo only (mono clips made stereo)" : s.outChannels === 2 ? "mono → stereo" : def.input.channels === "any" ? "mono+stereo" : "mono (split per channel)"}, ${def.output.length} length${def.deterministic ? "" : ", random"}${s.flagsOk ? "" : ", flags dropped"}`);
  } catch (err) {
    note(`✘ importer error: ${(err as Error).message}`);
  } finally {
    if (++done % 25 === 0) console.log(`  ${done}/${candidates.length}`);
  }
});

rmSync(work, { recursive: true, force: true });
out.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
// ids must be unique (same subcommand in two files would collide).
const seen = new Set<string>();
const unique = out.filter((d) => (seen.has(d.id) ? false : (seen.add(d.id), true)));
const target = join(root, "src", "engine", "registry", "generated.json");
if (!only) {
  writeFileSync(target, JSON.stringify({ $comment: "GENERATED by scripts/import-cdp.ts — do not edit; curated entries live in processors.json", generatedAt: new Date().toISOString(), cdpVersion: install.version, processors: unique }, null, 1) + "\n");
}
report.sort((a, b) => a.key.localeCompare(b.key));
const ok = report.filter((r) => r.outcome.startsWith("✔")).length;
const md = [
  "# CDP import report",
  "",
  `Generated by \`scripts/import-cdp.ts\` on ${new Date().toISOString().slice(0, 10)} against CDP ${install.version}.`,
  "",
  `- Source entries (program × subcommand): ${entries.length}`,
  `- Candidates (× modes, excluding ${[...SKIP_PROGRAMS].join(", ")} and curated entries): ${candidates.length}`,
  `- **Imported (smoke-tested): ${ok}**`,
  `- Rejected: ${candidates.length - ok}`,
  "",
  "\"Smoke-tested\" means: CDP accepted its own default parameter values on 2 s of 48 kHz float test audio and produced a valid sound/analysis file. It does not mean the defaults are musically useful or that every parameter combination works.",
  "",
  "| Process | Outcome |",
  "|---|---|",
  ...report.map((r) => `| \`${r.key}\` | ${r.outcome.replace(/\|/g, "\\|")} |`),
  "",
  "## Source entries that could not be mapped to an installed program",
  "",
  ...unresolved.map((u) => `- ${u}`),
  "",
].join("\n");
if (!only) writeFileSync(join(root, "docs", "IMPORT_REPORT.md"), md);
console.log(`imported ${ok}/${candidates.length}${only ? " (--only: nothing written)" : ` → ${target}`}`);
if (only) for (const r of report) console.log(`${r.key}: ${r.outcome}`);
