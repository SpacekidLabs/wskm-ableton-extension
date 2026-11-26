import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { copyFile, mkdir, rm, readdir, rename, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { checkPrograms, programPath, type CdpInstallation } from "./cdp.ts";
import { buildArgs, validateValues, type Registry } from "./registry/registry.ts";
import type { InputContext, ParamValues, ProcessorDef } from "./registry/types.ts";
import { CancelledError, runCdp, type RunResult } from "./runner.ts";
import { convertToFloat32, readWavInfo, validateWav, type WavInfo } from "./wav.ts";

export interface StageSpec {
  processorId: string;
  values: ParamValues;
}

/** One concrete CDP invocation — also the unit of an exportable "recipe". */
export interface Step {
  label: string;
  program: string;
  args: string[];
}

export interface JobProgress {
  /** 0..1 over the whole job. */
  fraction: number;
  message: string;
}

export interface JobOptions {
  install: CdpInstallation;
  registry: Registry;
  /** Directory under which an isolated per-job directory is created. */
  workRoot: string;
  inputPath: string;
  chain: StageSpec[];
  signal?: AbortSignal;
  onProgress?: (p: JobProgress) => void;
  /** Keep intermediate files after success (debugging). Default false. */
  keepIntermediates?: boolean;
  /**
   * Convert 8–24-bit integer input to 32-bit float before the first stage
   * (lossless) so CDP's output keeps headroom above 0 dBFS. Default true.
   */
  floatHeadroom?: boolean;
}

export interface JobResult {
  jobId: string;
  jobDir: string;
  outputPath: string;
  input: WavInfo;
  output: WavInfo;
  peak: number | undefined;
  steps: Step[];
  log: { step: Step; result: RunResult }[];
}

export class JobError extends Error {
  override name = "JobError";
  readonly step: Step | undefined;
  readonly detail: string | undefined;
  constructor(message: string, step?: Step, detail?: string) {
    super(message);
    this.step = step;
    this.detail = detail;
  }
}

/**
 * Runs a chain of CDP processors on one WAV file in an isolated job directory.
 *
 * Guarantees:
 *  - The input file is copied in; the original is never written.
 *  - Every argument is passed as argv (no shell); program paths come only from
 *    the registry's bare names joined onto the located CDP directory.
 *  - On failure or cancellation the job directory is deleted.
 *  - The returned output has been validated (parseable, non-empty, finite).
 */
export async function runJob(opts: JobOptions): Promise<JobResult> {
  const { install, registry, chain } = opts;
  if (chain.length === 0) throw new JobError("empty processing chain");
  const jobId = randomUUID();
  const jobDir = join(opts.workRoot, `job-${jobId}`);
  await mkdir(jobDir, { recursive: true });
  const log: JobResult["log"] = [];
  const steps: Step[] = [];

  try {
    let inputPath = join(jobDir, "input.wav");
    await copyFile(opts.inputPath, inputPath);
    const input = await readWavInfo(inputPath);
    if (input.frames < 1) throw new JobError("input audio is empty");
    if (opts.floatHeadroom ?? true) {
      const f32 = join(jobDir, "input_f32.wav");
      if (await convertToFloat32(inputPath, f32)) inputPath = f32;
    }

    const defs = chain.map((s) => registry.get(s.processorId));
    // Validate everything up front: never start processing with a bad chain.
    const ctx: InputContext = { sampleRate: input.sampleRate, channels: input.channels, durationSec: input.durationSec };
    defs.forEach((def, i) => {
      const issues = validateValues(def, chain[i]!.values, ctx);
      if (issues.length) {
        throw new JobError(`${def.name}: ${issues.map((x) => (x.param ? `${x.param}: ` : "") + x.message).join("; ")}`);
      }
    });
    const needed = [...new Set(defs.flatMap((d) => registry.requiredPrograms(d, input.channels)))];
    const missing = await checkPrograms(install, needed);
    if (missing.length) {
      throw new JobError(`CDP programs unavailable: ${missing.map((m) => `${m.program} (${m.reason})`).join(", ")}`);
    }

    // Rough cost model for progress: one unit per CDP invocation.
    const totalUnits = defs.reduce((n, d) => {
      const parts = d.input.channels === "mono" ? input.channels : 1;
      const perPart = 1 + (analysisIn(d) ? 1 : 0) + (analysisOut(d) ? 1 : 0);
      return n + parts * perPart + (parts > 1 ? 2 : 0);
    }, 0);
    let doneUnits = 0;
    let seq = 0;
    const name = (stem: string, ext = "wav") => join(jobDir, `${String(++seq).padStart(3, "0")}_${stem}.${ext}`);

    const exec = async (step: Step, expectSec: number) => {
      if (opts.signal?.aborted) throw new CancelledError();
      steps.push(step);
      opts.onProgress?.({ fraction: doneUnits / totalUnits, message: step.label });
      // CDP runs inside the job directory with short relative file names: several
      // CDP programs mishandle long paths and paths containing spaces (Live's temp
      // folder is ".../Ableton Extensions/..."), so absolute paths never reach CDP.
      const rel = step.args.map((a) => (a.startsWith(jobDir + sep) ? a.slice(jobDir.length + 1) : a));
      const result = await runCdp(programPath(install, step.program), rel, {
        cwd: jobDir,
        signal: opts.signal,
        onPosition: (sec) => {
          const within = expectSec > 0 ? Math.min(1, sec / expectSec) : 0;
          opts.onProgress?.({ fraction: (doneUnits + within) / totalUnits, message: step.label });
        },
      });
      log.push({ step, result });
      doneUnits++;
    };

    const brkWriter = (stageIdx: number) => (paramId: string, text: string) => {
      const p = join(jobDir, `brk_${stageIdx}_${paramId}.txt`);
      writeFileSync(p, text, "utf8");
      return p;
    };

    let current = inputPath;
    let currentInfo = input;

    for (let si = 0; si < defs.length; si++) {
      const def = defs[si]!;
      const values = chain[si]!.values;
      const label = (s: string) => `${def.name}${defs.length > 1 ? ` (${si + 1}/${defs.length})` : ""}: ${s}`;

      // 1. Split to mono if the process requires it.
      let parts: string[];
      if (def.input.channels === "stereo" && currentInfo.channels !== 2) {
        if (currentInfo.channels !== 1) throw new JobError(`${def.name} needs a mono or stereo input`);
        // Stereo-only process: CDP's own mono → stereo conversion first.
        const st = name("stereo");
        await exec({ label: label("make stereo"), program: "housekeep", args: ["chans", "5", current, st] }, currentInfo.durationSec);
        parts = [st];
      } else if (def.input.channels === "mono" && currentInfo.channels > 1 && def.output.channels) {
        // The process makes its own channel layout (e.g. mono → stereo pan): feed it a CDP mono mix.
        const mono = name("monomix");
        await exec({ label: label("mix to mono"), program: "housekeep", args: ["chans", "4", current, mono] }, currentInfo.durationSec);
        parts = [mono];
      } else if (def.input.channels === "mono" && currentInfo.channels > 1) {
        parts = await splitChannels(current, currentInfo.channels, label("split channels"), exec, currentInfo.durationSec);
      } else {
        parts = [current];
      }

      // 2. Process each part.
      const outs: string[] = [];
      for (let pi = 0; pi < parts.length; pi++) {
        const part = parts[pi]!;
        const tag = parts.length > 1 ? `s${si}c${pi + 1}` : `s${si}`;
        let src = part;
        if (analysisIn(def)) {
          const ana = name(`${tag}_anal`, "ana");
          await exec({ label: label("analysis"), program: "pvoc", args: ["anal", "1", src, ana] }, currentInfo.durationSec);
          src = ana;
        }
        const out = name(`${tag}_${def.program}`, analysisOut(def) ? "ana" : "wav");
        const args = buildArgs(def, values, { inputs: [src], outputs: [out], writeBreakpoint: brkWriter(si) });
        await exec({ label: label(parts.length > 1 ? `channel ${pi + 1}` : "processing"), program: def.program, args }, currentInfo.durationSec);
        let wav = out;
        if (analysisOut(def)) {
          wav = name(`${tag}_synth`);
          await exec({ label: label("resynthesis"), program: "pvoc", args: ["synth", out, wav] }, currentInfo.durationSec);
        }
        outs.push(wav);
      }

      // 3. Re-interleave. CDP's interleave pads shorter channels to the longest.
      if (outs.length > 1) {
        const merged = name(`s${si}_interleave`);
        await exec({ label: label("interleave channels"), program: "submix", args: ["interleave", ...outs, merged] }, 0);
        current = merged;
      } else {
        current = outs[0]!;
      }
      currentInfo = await readWavInfo(current);
      if (currentInfo.frames < 1) throw new JobError(`${def.name} produced no audio`);
    }

    const expectedChannels = defs.at(-1)!.output.channels ?? currentInfo.channels;
    if (currentInfo.channels > 2) throw new JobError(`output has ${currentInfo.channels} channels; Live clips are mono or stereo`);
    const check = await validateWav(current, { channels: expectedChannels, sampleRate: input.sampleRate });
    if (!check.ok) throw new JobError(`output failed validation: ${check.problems.join("; ")}`);

    const outputPath = join(jobDir, "output.wav");
    await rename(current, outputPath);
    if (!opts.keepIntermediates) await removeIntermediates(jobDir, ["output.wav"]);
    opts.onProgress?.({ fraction: 1, message: "done" });
    return { jobId, jobDir, outputPath, input, output: check.info!, peak: check.peak, steps, log };
  } catch (e) {
    await rm(jobDir, { recursive: true, force: true }).catch(() => {});
    if (e instanceof CancelledError || e instanceof JobError) throw e;
    const step = steps.at(-1);
    throw new JobError((e as Error).message, step, (e as { result?: RunResult }).result?.stdout);
  }
}

const analysisIn = (d: ProcessorDef) => (d.io ? d.io.in === "analysis" : d.domain === "spectral");
const analysisOut = (d: ProcessorDef) => (d.io ? d.io.out === "analysis" : d.domain === "spectral");

async function splitChannels(
  file: string,
  channels: number,
  label: string,
  exec: (s: Step, sec: number) => Promise<void>,
  sec: number,
): Promise<string[]> {
  // `housekeep chans 2 in.wav` writes in_c1.wav … in_cN.wav next to the input.
  await exec({ label, program: "housekeep", args: ["chans", "2", file] }, sec);
  const stem = file.replace(/\.wav$/i, "");
  const parts = Array.from({ length: channels }, (_, i) => `${stem}_c${i + 1}.wav`);
  for (const p of parts) {
    const s = await stat(p).catch(() => null);
    if (!s || s.size === 0) throw new JobError(`channel split did not produce ${basename(p)}`);
  }
  return parts;
}

async function removeIntermediates(dir: string, keep: string[]): Promise<void> {
  for (const f of await readdir(dir)) {
    if (!keep.includes(f)) await rm(join(dir, f), { force: true, recursive: true });
  }
}

/** Removes job directories left behind by crashes (older than maxAgeMs). */
export async function sweepStaleJobs(workRoot: string, maxAgeMs = 24 * 3600 * 1000): Promise<number> {
  let n = 0;
  const entries = await readdir(workRoot).catch(() => [] as string[]);
  for (const e of entries) {
    if (!e.startsWith("job-")) continue;
    const p = join(workRoot, e);
    const s = await stat(p).catch(() => null);
    if (s && Date.now() - s.mtimeMs > maxAgeMs) {
      await rm(p, { recursive: true, force: true });
      n++;
    }
  }
  return n;
}

/** Shell-free, human-readable rendering of a recipe (for export/display only, never executed). */
export function describeSteps(steps: Step[], jobDir: string): string[] {
  return steps.map((s) => [s.program, ...s.args.map((a) => (a.startsWith(jobDir) ? a.slice(jobDir.length + 1) : a))].join(" "));
}
