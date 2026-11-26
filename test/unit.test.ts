import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildArgs,
  builtinRegistry,
  checkProcessorDef,
  formatNumber,
  Registry,
  validateValues,
} from "../src/engine/registry/registry.ts";
import type { ProcessorDef } from "../src/engine/registry/types.ts";
import { CancelledError, CdpProcessError, extractCdpErrors, runCdp } from "../src/engine/runner.ts";
import { convertToFloat32, parseWavHeader, readWavInfo, validateWav } from "../src/engine/wav.ts";
import { makeWav, tempDir } from "./helpers.ts";

const reg = builtinRegistry();
const io = (brk: Record<string, string> = {}) => ({
  inputs: ["/job/in.wav"],
  outputs: ["/job/out.wav"],
  writeBreakpoint: (id: string, text: string) => {
    brk[id] = text;
    return `/job/brk_${id}.txt`;
  },
});

describe("registry definitions", () => {
  it("built-in registry loads and every definition passes structural checks", () => {
    assert.ok(reg.list().length >= 7);
    for (const d of reg.list({ includeUnverified: true })) assert.deepEqual(checkProcessorDef(d), [], d.id);
  });

  it("rejects program names that could escape the CDP directory", () => {
    const bad = { ...reg.get("modify.radical.reverse"), id: "x.y", program: "../../bin/rm" } as ProcessorDef;
    assert.ok(checkProcessorDef(bad).some((p) => p.includes("bare executable")));
    assert.throws(() => new Registry([bad]));
  });

  it("rejects duplicate ids, bad defaults and positional-after-flag ordering", () => {
    const base = reg.get("distort.multiply");
    assert.throws(() => new Registry([base, base]), /duplicate/);
    const badDefault = structuredClone(base);
    badDefault.params[0]!.default = 99;
    assert.ok(checkProcessorDef(badDefault).some((p) => p.includes("default > max")));
    const badOrder = structuredClone(base);
    badOrder.params.reverse();
    assert.ok(checkProcessorDef(badOrder).some((p) => p.includes("precede flags")));
  });

  it("spectral processors must declare mono input", () => {
    const d = structuredClone(reg.get("blur.blur"));
    d.input.channels = "any";
    assert.ok(checkProcessorDef(d).some((p) => p.includes("mono")));
  });
});

describe("parameter validation", () => {
  const speed = reg.get("modify.speed.semitones");
  const mult = reg.get("distort.multiply");
  const ring = reg.get("modify.radical.ringmod");

  it("accepts defaults and in-range values", () => {
    assert.deepEqual(validateValues(speed, {}), []);
    assert.deepEqual(validateValues(speed, { transposition: -12.5, outfileTimes: true }), []);
  });
  it("rejects out-of-range, wrong type, non-integer, non-finite and unknown keys", () => {
    assert.equal(validateValues(speed, { transposition: 97 }).length, 1);
    assert.equal(validateValues(speed, { transposition: "3" as unknown as number }).length, 1);
    assert.equal(validateValues(speed, { transposition: NaN }).length, 1);
    assert.equal(validateValues(mult, { multiplier: 2.5 }).length, 1);
    assert.equal(validateValues(mult, { smooth: 1 as unknown as boolean }).length, 1);
    assert.equal(validateValues(speed, { evil: "; rm -rf /" }).length, 1);
  });
  it("applies input-dependent limits (Nyquist)", () => {
    const ctx = { sampleRate: 22050, channels: 1, durationSec: 1 };
    assert.equal(validateValues(ring, { frequency: 20000 }, ctx).length, 1);
    assert.deepEqual(validateValues(ring, { frequency: 11025 }, ctx), []);
  });
  it("validates breakpoint envelopes", () => {
    assert.deepEqual(validateValues(speed, { transposition: { points: [[0, 0], [1, 12]] } }), []);
    assert.ok(validateValues(speed, { transposition: { points: [[0.5, 0]] } }).length > 0, "must start at 0");
    assert.ok(validateValues(speed, { transposition: { points: [[0, 0], [0, 1]] } }).length > 0, "times must increase");
    assert.ok(validateValues(speed, { transposition: { points: [[0, 200]] } }).length > 0, "value range");
    assert.ok(validateValues(mult, { multiplier: { points: [[0, 2]] } }).length > 0, "not time-varying");
  });
});

describe("argument generation", () => {
  it("builds exact argv for each processor", () => {
    assert.deepEqual(buildArgs(reg.get("modify.speed.semitones"), { transposition: 3 }, io()), ["speed", "2", "/job/in.wav", "/job/out.wav", "3"]);
    assert.deepEqual(buildArgs(reg.get("modify.speed.semitones"), { transposition: -0.25, outfileTimes: true }, io()), [
      "speed", "2", "/job/in.wav", "/job/out.wav", "-0.25", "-o",
    ]);
    assert.deepEqual(buildArgs(reg.get("modify.loudness.db"), { gain: -6 }, io()), ["loudness", "2", "/job/in.wav", "/job/out.wav", "-6"]);
    assert.deepEqual(buildArgs(reg.get("modify.radical.reverse"), {}, io()), ["radical", "1", "/job/in.wav", "/job/out.wav"]);
    assert.deepEqual(buildArgs(reg.get("distort.multiply"), { multiplier: 3, smooth: true }, io()), ["multiply", "/job/in.wav", "/job/out.wav", "3", "-s"]);
    assert.deepEqual(buildArgs(reg.get("blur.blur"), {}, io()), ["blur", "/job/in.wav", "/job/out.wav", "16"]);
    assert.deepEqual(buildArgs(reg.get("stretch.time"), { stretch: 2.5 }, io()), ["time", "1", "/job/in.wav", "/job/out.wav", "2.5"]);
  });
  it("writes envelopes to breakpoint files", () => {
    const brk: Record<string, string> = {};
    const args = buildArgs(reg.get("modify.speed.semitones"), { transposition: { points: [[0, 0], [1.5, -7]] } }, io(brk));
    assert.equal(args.at(-1), "/job/brk_transposition.txt");
    assert.equal(brk.transposition, "0 0\n1.5 -7\n");
  });
  it("formats numbers without exponents or locale", () => {
    assert.equal(formatNumber(1e-7), "0.0000001");
    assert.equal(formatNumber(-0.0000000000001), "0");
    assert.equal(formatNumber(1234567), "1234567");
    assert.equal(formatNumber(0.1 + 0.2), "0.3");
  });
  it("passes paths with spaces, quotes and Unicode verbatim as single argv entries", () => {
    const weird = "/tmp/a b/'quote\" $(x) ünï 音.wav";
    const args = buildArgs(reg.get("modify.radical.reverse"), {}, { inputs: [weird], outputs: ["/o.wav"], writeBreakpoint: () => "" });
    assert.equal(args[2], weird);
  });
});

describe("WAV parsing and validation", () => {
  it("parses float, PCM and WAVE_FORMAT_EXTENSIBLE headers", () => {
    const f = parseWavHeader(makeWav({ format: "f32", seconds: 0.1 }));
    assert.equal(f.format, "float");
    assert.equal(f.channels, 2);
    assert.equal(f.frames, 4800);
    const s = parseWavHeader(makeWav({ format: "s16", freqs: [440], seconds: 0.1 }));
    assert.equal(s.format, "pcm");
    assert.equal(s.channels, 1);
    const x = parseWavHeader(makeWav({ format: "s24", extensible: true, seconds: 0.1 }));
    assert.equal(x.formatTag, 0xfffe);
    assert.equal(x.format, "pcm");
    assert.equal(x.bitsPerSample, 24);
  });
  it("rejects non-WAV data", () => {
    assert.throws(() => parseWavHeader(Buffer.from("not a wav file at all")));
  });
  it("detects NaN samples, wrong channel counts and empty files", async () => {
    const dir = await tempDir();
    const nan = join(dir, "nan.wav");
    await writeFile(nan, makeWav({ nanAt: 10, seconds: 0.05 }));
    assert.equal((await validateWav(nan)).ok, false);
    const ok = join(dir, "ok.wav");
    await writeFile(ok, makeWav({ seconds: 0.05 }));
    const r = await validateWav(ok, { channels: 2, sampleRate: 48000 });
    assert.ok(r.ok, r.problems.join());
    assert.ok(Math.abs((r.peak ?? 0) - 0.5) < 0.01);
    assert.equal((await validateWav(ok, { channels: 1 })).ok, false);
    const empty = join(dir, "empty.wav");
    await writeFile(empty, makeWav({ seconds: 0 }));
    assert.equal((await validateWav(empty)).ok, false);
  });
});

describe("process runner", () => {
  it("extracts CDP error lines", () => {
    assert.deepEqual(extractCdpErrors("x\nERROR: INCORRECT USE\nERROR: Parameter[1] out of range\n"), ["INCORRECT USE", "Parameter[1] out of range"]);
  });
  it("reports missing executables", async () => {
    await assert.rejects(runCdp("/nonexistent/cdp/modify", [], { cwd: "/tmp" }), (e: unknown) => e instanceof CdpProcessError && e.code === "ENOENT");
  });
  it("refuses relative program paths", async () => {
    await assert.rejects(runCdp("modify", [], { cwd: "/tmp" }), CdpProcessError);
  });
  it("cancellation terminates the child process", async () => {
    const ac = new AbortController();
    const t0 = Date.now();
    const p = runCdp("/bin/sleep", ["30"], { cwd: "/tmp", signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(p, CancelledError);
    assert.ok(Date.now() - t0 < 3000);
  });
  it("times out runaway processes", async () => {
    await assert.rejects(runCdp("/bin/sleep", ["30"], { cwd: "/tmp", timeoutMs: 200 }), /timed out/);
  });
  it("does not interpret shell metacharacters", async () => {
    const r = await runCdp("/bin/echo", ["$(whoami)", "; ls", "`id`"], { cwd: "/tmp" });
    assert.equal(r.stdout.trim(), "$(whoami) ; ls `id`");
  });
});

import { planPlacement, secondsToBeats } from "../src/live/placement-plan.ts";

describe("placement planning", () => {
  const target = { id: "t", name: "Break", start: 8, end: 12 };
  const next = { id: "n", name: "Next", start: 13, end: 17 };
  it("converts seconds to beats at the song tempo", () => {
    assert.equal(secondsToBeats(2, 120), 4);
  });
  it("replace fits when output stays clear of the next clip", () => {
    assert.equal(planPlacement("replace", target, [next], 4.99).ok, true);
  });
  it("output ending exactly at the next clip counts as a conflict (safety margin for Live's length rounding)", () => {
    assert.equal(planPlacement("replace", target, [next], 5).ok, false);
  });
  it("replace refuses to overlap the next clip (never truncates, never overwrites)", () => {
    const p = planPlacement("replace", target, [next], 5.5);
    assert.equal(p.ok, false);
    assert.equal(p.conflicts[0]!.id, "n");
  });
  it("after starts at the original's end and checks neighbours", () => {
    const p = planPlacement("after", target, [next], 0.5);
    assert.deepEqual([p.ok, p.start, p.end], [true, 12, 12.5]);
    assert.equal(planPlacement("after", target, [next], 1.5).ok, false);
  });
  it("new track and export are always possible; zero-length output never is", () => {
    assert.equal(planPlacement("newTrack", target, [next], 100).ok, true);
    assert.equal(planPlacement("export", target, [next], 100).ok, true);
    assert.equal(planPlacement("newTrack", target, [], 0).ok, false);
  });
  it("ignores the target itself and clips that end exactly where the output starts", () => {
    const prev = { id: "p", start: 4, end: 8 };
    assert.equal(planPlacement("replace", target, [target, prev], 4).ok, true);
  });
});

describe("integer → float32 conversion", () => {
  for (const [format, bits, extensible] of [["s16", 16, false], ["s24", 24, false], ["s24", 24, true]] as const) {
    it(`${bits}-bit${extensible ? " extensible" : ""} converts exactly (every sample round-trips)`, async () => {
      const dir = await tempDir();
      const src = join(dir, "in.wav");
      const dst = join(dir, "out.wav");
      const raw = makeWav({ format, extensible, seconds: 0.2, amplitude: 1 });
      await writeFile(src, raw);
      assert.equal(await convertToFloat32(src, dst), true);
      const a = parseWavHeader(raw);
      const b = await readWavInfo(dst);
      assert.deepEqual([b.format, b.bitsPerSample, b.channels, b.sampleRate, b.frames], ["float", 32, a.channels, a.sampleRate, a.frames]);
      const { readFile } = await import("node:fs/promises");
      const out = await readFile(dst);
      const scale = 2 ** (bits - 1);
      const n = a.frames * a.channels;
      for (let i = 0; i < n; i++) {
        const orig = bits === 16 ? raw.readInt16LE(a.dataOffset + i * 2) : raw.readIntLE(a.dataOffset + i * 3, 3);
        const f = out.readFloatLE(b.dataOffset + i * 4);
        assert.equal(Math.round(f * scale), orig);
        assert.equal(f * scale, orig, `sample ${i} not exact`);
      }
      // Full-scale negative maps to exactly -1.0.
      assert.ok(Math.abs(Math.min(...Array.from({ length: n }, (_, i) => out.readFloatLE(b.dataOffset + i * 4)))) <= 1);
    });
  }
  it("leaves float input alone and never overwrites an existing file", async () => {
    const dir = await tempDir();
    const src = join(dir, "f.wav");
    await writeFile(src, makeWav({ format: "f32", seconds: 0.05 }));
    assert.equal(await convertToFloat32(src, join(dir, "x.wav")), false);
    const s16 = join(dir, "s.wav");
    await writeFile(s16, makeWav({ format: "s16", seconds: 0.05 }));
    await writeFile(join(dir, "exists.wav"), "x");
    await assert.rejects(convertToFloat32(s16, join(dir, "exists.wav")), /EEXIST/);
  });
});
