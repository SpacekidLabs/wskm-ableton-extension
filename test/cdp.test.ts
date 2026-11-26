/**
 * Integration tests against a real CDP installation. Skipped (not failed)
 * when CDP cannot be located; set CDP_PROGS to point at `_cdprogs`.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { checkPrograms, locateCdp, programPath, type CdpInstallation } from "../src/engine/cdp.ts";
import { runJob, sweepStaleJobs } from "../src/engine/pipeline.ts";
import { buildArgs, builtinGeneratedDefs, builtinRegistry, checkProcessorDef } from "../src/engine/registry/registry.ts";
import { CancelledError, runCdp } from "../src/engine/runner.ts";
import { hashWavData, readWavInfo } from "../src/engine/wav.ts";
import { tempDir, writeWav } from "./helpers.ts";

const reg = builtinRegistry();
let install: CdpInstallation | null = null;
let dir = "";
let stereo = "";
let mono = "";

before(async () => {
  try {
    install = await locateCdp();
  } catch {
    install = null;
  }
  dir = await tempDir("cdp-int-");
  stereo = await writeWav(dir, "stereo.wav", { freqs: [220, 330], seconds: 1.5 });
  mono = await writeWav(dir, "mono.wav", { freqs: [440], seconds: 1.5 });
});

const needCdp = (t: { skip: (m: string) => void }) => {
  if (!install) {
    t.skip("CDP not installed");
    return false;
  }
  return true;
};

const work = async (name: string) => {
  const d = join(dir, name);
  await mkdir(d, { recursive: true });
  return d;
};

describe("CDP installation", () => {
  it("locates CDP and reports its version", (t) => {
    if (!needCdp(t)) return;
    assert.match(install!.version, /^\d+\.\d+/);
  });
  it("reports missing programs by name", async (t) => {
    if (!needCdp(t)) return;
    const missing = await checkPrograms(install!, ["modify", "definitely_not_a_cdp_program"]);
    assert.deepEqual(missing.map((m) => m.program), ["definitely_not_a_cdp_program"]);
  });
  it("job fails cleanly when CDP directory is wrong", async (t) => {
    if (!needCdp(t)) return;
    const root = await work("bad-install");
    await assert.rejects(
      runJob({ install: { ...install!, programsDir: "/nonexistent" }, registry: reg, workRoot: root, inputPath: mono, chain: [{ processorId: "modify.radical.reverse", values: {} }] }),
      /unavailable/,
    );
    assert.deepEqual(await readdir(root), [], "job directory removed");
  });
});

describe("direct CLI equivalence", () => {
  // For each verified time-domain processor that accepts the input as-is,
  // the pipeline output must be sample-identical to invoking CDP by hand.
  const cases: [string, Record<string, number | boolean>, "stereo" | "mono"][] = [
    ["modify.speed.semitones", { transposition: 3 }, "stereo"],
    ["modify.speed.semitones", { transposition: -5.5 }, "mono"],
    ["modify.loudness.db", { gain: -6 }, "stereo"],
    ["modify.radical.reverse", {}, "stereo"],
    ["modify.radical.ringmod", { frequency: 90 }, "stereo"],
    ["distort.multiply", { multiplier: 3, smooth: true }, "mono"],
  ];
  for (const [id, values, which] of cases) {
    it(`${id} ${JSON.stringify(values)} on ${which}`, async (t) => {
      if (!needCdp(t)) return;
      const input = which === "stereo" ? stereo : mono;
      const def = reg.get(id);
      const d = await work(`eq-${id}-${which}-${Object.values(values).join("_")}`);
      const direct = join(d, "direct.wav");
      await runCdp(programPath(install!, def.program), buildArgs(def, values, { inputs: [input], outputs: [direct], writeBreakpoint: () => "" }), { cwd: d });
      const job = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: input, chain: [{ processorId: id, values }] });
      assert.equal(await hashWavData(job.outputPath), await hashWavData(direct));
      const info = await readWavInfo(job.outputPath);
      const inInfo = await readWavInfo(input);
      assert.equal(info.channels, inInfo.channels);
      assert.equal(info.sampleRate, inInfo.sampleRate);
      assert.equal(info.format, inInfo.format, "sample format preserved");
      assert.equal(info.bitsPerSample, inInfo.bitsPerSample);
    });
  }

  it("deterministic: two runs give identical audio data (PEAK timestamps aside)", async (t) => {
    if (!needCdp(t)) return;
    const d = await work("determinism");
    const a = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: stereo, chain: [{ processorId: "modify.speed.semitones", values: { transposition: 7 } }] });
    const b = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: stereo, chain: [{ processorId: "modify.speed.semitones", values: { transposition: 7 } }] });
    assert.equal(await hashWavData(a.outputPath), await hashWavData(b.outputPath));
  });
});

describe("pipelines", () => {
  it("mono-only process on stereo input: split → per-channel → interleave", async (t) => {
    if (!needCdp(t)) return;
    const d = await work("split");
    const job = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: stereo, chain: [{ processorId: "distort.multiply", values: { multiplier: 2 } }] });
    assert.deepEqual(job.steps.map((s) => s.program), ["housekeep", "distort", "distort", "submix"]);
    assert.equal(job.output.channels, 2);
  });

  it("spectral process: pvoc anal → blur → pvoc synth, per channel", async (t) => {
    if (!needCdp(t)) return;
    const d = await work("spectral");
    const job = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: stereo, chain: [{ processorId: "blur.blur", values: { windows: 8 } }] });
    assert.deepEqual(job.steps.map((s) => s.program), ["housekeep", "pvoc", "blur", "pvoc", "pvoc", "blur", "pvoc", "submix"]);
    assert.equal(job.output.channels, 2);
    assert.ok(Math.abs(job.output.durationSec - 1.5) < 0.1, `duration ${job.output.durationSec}`);
  });

  it("variable-length output (spectral stretch ×2) is not truncated", async (t) => {
    if (!needCdp(t)) return;
    const d = await work("stretch");
    const job = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: mono, chain: [{ processorId: "stretch.time", values: { stretch: 2 } }] });
    assert.ok(job.output.durationSec > 2.9, `duration ${job.output.durationSec}`);
  });

  it("chains several processors and leaves only output.wav", async (t) => {
    if (!needCdp(t)) return;
    const d = await work("chain");
    const job = await runJob({
      install: install!,
      registry: reg,
      workRoot: d,
      inputPath: stereo,
      chain: [
        { processorId: "modify.loudness.db", values: { gain: -3 } },
        { processorId: "modify.radical.reverse", values: {} },
        { processorId: "modify.speed.semitones", values: { transposition: 12 } },
      ],
    });
    assert.ok(Math.abs(job.output.durationSec - 0.75) < 0.01);
    assert.deepEqual(await readdir(job.jobDir), ["output.wav"]);
  });

  it("time-varying parameter via breakpoint file", async (t) => {
    if (!needCdp(t)) return;
    const d = await work("brk");
    const job = await runJob({
      install: install!,
      registry: reg,
      workRoot: d,
      inputPath: mono,
      chain: [{ processorId: "modify.speed.semitones", values: { transposition: { points: [[0, 0], [1.5, 12]] } } }],
    });
    assert.ok(job.output.durationSec < 1.5 && job.output.durationSec > 0.75);
  });

  it("handles input paths with spaces and Unicode", async (t) => {
    if (!needCdp(t)) return;
    const d = await work("unicode ünï 音 dir");
    const input = await writeWav(d, "my clip — ü 音.wav", { freqs: [330], seconds: 0.5 });
    const job = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: input, chain: [{ processorId: "modify.radical.reverse", values: {} }] });
    assert.equal(job.output.frames, 24000);
  });

  it("16-bit and 24-bit (extensible) inputs are processed as 32-bit float by default", async (t) => {
    if (!needCdp(t)) return;
    const d = await work("formats");
    for (const [format, extensible] of [["s16", false], ["s24", true]] as const) {
      const input = await writeWav(d, `in_${format}.wav`, { format, extensible, seconds: 0.5 });
      const job = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: input, chain: [{ processorId: "modify.loudness.db", values: { gain: -1 } }] });
      assert.equal(job.output.format, "float");
      assert.equal(job.output.bitsPerSample, 32);
      assert.equal(job.steps[0]!.program, "modify", "conversion is not a CDP step");
    }
  });

  it("floatHeadroom: false keeps the input sample format", async (t) => {
    if (!needCdp(t)) return;
    const d = await work("formats-keep");
    for (const [format, extensible] of [["s16", false], ["s24", true]] as const) {
      const input = await writeWav(d, `in_${format}.wav`, { format, extensible, seconds: 0.5 });
      const job = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: input, floatHeadroom: false, chain: [{ processorId: "modify.loudness.db", values: { gain: -1 } }] });
      assert.equal(job.output.bitsPerSample, format === "s16" ? 16 : 24);
    }
  });

  it("24-bit render (like Live's) keeps overs after +12 dB", async (t) => {
    if (!needCdp(t)) return;
    const d = await work("headroom-24");
    const input = await writeWav(d, "render24.wav", { format: "s24", freqs: [220, 330], seconds: 0.5 });
    const job = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: input, chain: [{ processorId: "modify.loudness.db", values: { gain: 12 } }] });
    assert.ok((job.peak ?? 0) > 1.9, `peak ${job.peak}`);
    const clipped = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: input, floatHeadroom: false, chain: [{ processorId: "modify.loudness.db", values: { gain: 12 } }] });
    assert.ok((clipped.peak ?? 0) <= 1.0001, `without conversion peak ${clipped.peak}`);
  });

  it("float conversion does not change processing of a 24-bit input apart from headroom", async (t) => {
    if (!needCdp(t)) return;
    const d = await work("conv-equiv");
    const input = await writeWav(d, "in24.wav", { format: "s24", freqs: [220, 330], seconds: 0.5 });
    // Same CDP process on (a) our converted file and (b) CDP's own processing of a float copy must agree exactly.
    const { convertToFloat32 } = await import("../src/engine/wav.ts");
    const f32 = join(d, "manual_f32.wav");
    assert.equal(await convertToFloat32(input, f32), true);
    const direct = join(d, "direct.wav");
    await runCdp(programPath(install!, "modify"), ["speed", "2", f32, direct, "3"], { cwd: d });
    const job = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: input, chain: [{ processorId: "modify.speed.semitones", values: { transposition: 3 } }] });
    assert.equal(await hashWavData(job.outputPath), await hashWavData(direct));
  });

  it("long input (60 s stereo float) completes and reports progress", async (t) => {
    if (!needCdp(t)) return;
    const d = await work("long");
    const input = await writeWav(d, "long.wav", { seconds: 60 });
    const fractions: number[] = [];
    const job = await runJob({
      install: install!,
      registry: reg,
      workRoot: d,
      inputPath: input,
      chain: [{ processorId: "modify.speed.semitones", values: { transposition: -2 } }],
      onProgress: (p) => fractions.push(p.fraction),
    });
    assert.ok(job.output.durationSec > 60);
    assert.equal(fractions.at(-1), 1);
    assert.ok(fractions.every((f, i) => i === 0 || f >= fractions[i - 1]! - 1e-9), "progress is monotonic");
  });
});

describe("failure handling", () => {
  it("invalid parameters are rejected before any process runs; job dir removed", async (t) => {
    if (!needCdp(t)) return;
    const root = await work("invalid");
    await assert.rejects(
      runJob({ install: install!, registry: reg, workRoot: root, inputPath: mono, chain: [{ processorId: "distort.multiply", values: { multiplier: 40 } }] }),
      /above maximum/,
    );
    assert.deepEqual(await readdir(root), []);
  });

  it("CDP-side failure (stereo into a process the registry wrongly marks 'any') cleans up", async (t) => {
    if (!needCdp(t)) return;
    const root = await work("cdpfail");
    const { Registry } = await import("../src/engine/registry/registry.ts");
    const wrong = structuredClone(reg.get("distort.multiply"));
    wrong.input.channels = "any";
    const r2 = new Registry([wrong]);
    await assert.rejects(runJob({ install: install!, registry: r2, workRoot: root, inputPath: stereo, chain: [{ processorId: wrong.id, values: {} }] }));
    assert.deepEqual(await readdir(root), []);
  });

  it("non-WAV input is rejected", async (t) => {
    if (!needCdp(t)) return;
    const root = await work("notwav");
    const { writeFile } = await import("node:fs/promises");
    const bogus = join(root, "..", "bogus.wav");
    await writeFile(bogus, "hello");
    await assert.rejects(runJob({ install: install!, registry: reg, workRoot: root, inputPath: bogus, chain: [{ processorId: "modify.radical.reverse", values: {} }] }));
    assert.deepEqual(await readdir(root), []);
  });

  it("cancellation mid-job kills CDP and removes the job directory", async (t) => {
    if (!needCdp(t)) return;
    const root = await work("cancel");
    const input = await writeWav(root, "../cancel-in.wav", { seconds: 120, freqs: [200] });
    const ac = new AbortController();
    const p = runJob({
      install: install!,
      registry: reg,
      workRoot: root,
      inputPath: input,
      signal: ac.signal,
      chain: [{ processorId: "stretch.time", values: { stretch: 8 } }],
      onProgress: (pr) => {
        if (pr.message.includes("Stretch")) ac.abort();
      },
    });
    await assert.rejects(p, CancelledError);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(await readdir(root), []);
  });

  it("sweeps stale job directories", async () => {
    const root = await work("sweep");
    await mkdir(join(root, "job-old"));
    const { utimes } = await import("node:fs/promises");
    const old = new Date(Date.now() - 48 * 3600 * 1000);
    await utimes(join(root, "job-old"), old, old);
    await mkdir(join(root, "job-new"));
    assert.equal(await sweepStaleJobs(root), 1);
    assert.deepEqual(await readdir(root), ["job-new"]);
    void stat;
  });
});

describe("registry ↔ cdparams metadata", () => {
  it("every registry processor matches CDP's own parameter types, ranges and defaults", async (t) => {
    if (!install) return t.skip("CDP not installed");
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "..", "scripts", "extract-cdparams.ts")], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(!r.stdout.includes("✘"), r.stdout);
  });
});

describe("float headroom", () => {
  it("+12 dB on a 0.5-peak float signal keeps the overs (no clipping at 1.0)", async (t) => {
    if (!install) return t.skip("CDP not installed");
    const d = await work("headroom");
    const job = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: mono, chain: [{ processorId: "modify.loudness.db", values: { gain: 12 } }] });
    assert.ok((job.peak ?? 0) > 1.9, `peak ${job.peak}`);
  });
  it("without CDP_NOCLIP_FLOATS, CDP would clip (documents why the runner sets it)", async (t) => {
    if (!install) return t.skip("CDP not installed");
    const d = await work("headroom-default");
    const out = join(d, "clipped.wav");
    await runCdp(programPath(install!, "modify"), ["loudness", "2", mono, out, "12"], { cwd: d, env: { CDP_NOCLIP_FLOATS: "0" } });
    const { validateWav } = await import("../src/engine/wav.ts");
    const v = await validateWav(out);
    assert.ok((v.peak ?? 0) <= 1.0001, `peak ${v.peak}`);
  });
});

describe("generated (smoke-tested) library", () => {
  it("every generated definition passes the schema checks and has a unique id", async () => {
    const defs = builtinGeneratedDefs();
    const ids = new Set<string>();
    for (const d of defs) {
      assert.deepEqual(checkProcessorDef(d), [], d.id);
      assert.ok(!ids.has(d.id), `duplicate ${d.id}`);
      ids.add(d.id);
    }
  });

  // One representative per structural variant, run through the real pipeline on stereo input.
  const variants: [string, (d: import("../src/engine/registry/types.ts").ProcessorDef) => boolean][] = [
    ["time-domain, stereo-capable", (d) => d.domain === "time" && d.input.channels === "any" && d.deterministic],
    ["time-domain, mono-only (split per channel)", (d) => d.domain === "time" && d.input.channels === "mono" && !d.output.channels && d.deterministic],
    ["mono → stereo (mixdown first)", (d) => d.output.channels === 2],
    ["spectral analysis → analysis", (d) => d.io?.in === "analysis" && d.io.out === "analysis" && d.deterministic],
    ["spectral analysis → sound", (d) => d.io?.in === "analysis" && d.io.out === "sound"],
    ["with option flags", (d) => d.params.some((p) => p.cli.kind === "flag") && d.deterministic],
  ];
  for (const [label, pick] of variants) {
    it(`pipeline runs a ${label} processor with its defaults`, async (t) => {
      if (!install) return t.skip("CDP not installed");
      const def = builtinGeneratedDefs().find(pick);
      if (!def) return t.skip("no generated processor of this kind");
      const d = await work(`gen-${def.id}`);
      const { makeRichWav } = await import("./helpers.ts");
      const { writeFile } = await import("node:fs/promises");
      const input = join(d, "..", `gen-in-${def.id}.wav`);
      await writeFile(input, makeRichWav({ channels: 2, seconds: 2 }));
      const flagValues = Object.fromEntries(def.params.filter((p) => p.cli.kind === "flag").map((p) => [p.id, p.default]));
      const job = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: input, chain: [{ processorId: def.id, values: flagValues }] });
      assert.ok(job.output.frames > 0, def.id);
      assert.equal(job.output.channels, def.output.channels ?? 2, def.id);
    });
  }
});

describe("stereo-only processors", () => {
  it("a mono clip is made stereo by CDP before a stereo-only process", async (t) => {
    if (!install) return t.skip("CDP not installed");
    const def = builtinGeneratedDefs().find((d) => d.id === "spin.stereo.m1") ?? builtinGeneratedDefs().find((d) => d.input.channels === "stereo" && d.params.length > 0);
    if (!def) return t.skip("no stereo-only processor generated");
    const d = await work(`stereo-only-${def.id}`);
    const { makeRichWav } = await import("./helpers.ts");
    const { writeFile } = await import("node:fs/promises");
    const input = join(d, "..", `stereo-only-in.wav`);
    await writeFile(input, makeRichWav({ channels: 1, seconds: 2 }));
    const job = await runJob({ install: install!, registry: reg, workRoot: d, inputPath: input, chain: [{ processorId: def.id, values: {} }] });
    assert.equal(job.steps[0]!.program, "housekeep");
    assert.deepEqual(job.steps[0]!.args.slice(0, 2), ["chans", "5"]);
    assert.equal(job.output.channels, 2);
  });
});

  it("output with NaN samples (phase 2 on dual-mono) is rejected, never placed", async (t) => {
    if (!install) return t.skip("CDP not installed");
    if (!reg.processors.has("phase.phase.m2")) return t.skip("phase 2 not generated");
    const d = await work("nan-reject");
    const { makeRichWav } = await import("./helpers.ts");
    const { writeFile } = await import("node:fs/promises");
    const input = join(d, "..", "nan-in.wav");
    await writeFile(input, makeRichWav({ channels: 1, seconds: 1 }));
    await assert.rejects(runJob({ install: install!, registry: reg, workRoot: d, inputPath: input, chain: [{ processorId: "phase.phase.m2", values: {} }] }), /non-finite/);
    assert.deepEqual(await readdir(d), []);
  });
