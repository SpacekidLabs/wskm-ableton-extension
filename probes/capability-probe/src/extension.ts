/**
 * CDP capability probe — a throwaway Live extension that answers, inside a
 * real Live installation, the questions the SDK docs/runtime cannot:
 *
 *   - Is child_process allowed in the extension host? (decides Architecture A vs B)
 *   - Which paths can the extension read/write?
 *   - What exactly does the "AudioClip" context-menu command receive (one clip? several?)
 *   - What WAV format does renderPreFxAudio produce, and does its length match the clip?
 *   - Does a real CDP run on that render succeed inside the host?
 *   - Does importIntoProject work (also for unsaved Sets), and what path does it return?
 *   - Can we create a track + unwarped clip from the result, and with what length?
 *
 * Results are written to <storageDirectory>/probe-report.json and shown in a dialog.
 * It adds ONE new audio track with ONE clip to the Set (use a scratch Set).
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  AudioClip,
  AudioTrack,
  DataModelObject,
  initialize,
  type ActivationContext,
  type ExtensionContext,
  type Handle,
} from "@ableton-extensions/sdk";
import { candidateDirs, exeName, locateCdp, programPath } from "../../../src/engine/cdp.ts";
import { runCdp } from "../../../src/engine/runner.ts";
import { readWavInfo, validateWav } from "../../../src/engine/wav.ts";

type Entry = { step: string; ok: boolean; ms: number; data?: unknown; error?: string };

export function activate(activation: ActivationContext): void {
  const ctx = initialize(activation, "1.0.0");
  const env = environmentReport(ctx);
  console.log("[cdp-probe] environment", JSON.stringify(env));

  ctx.commands.registerCommand("cdpProbe.clip", (...args: unknown[]) => void probeClip(ctx, env, args));
  ctx.commands.registerCommand("cdpProbe.selection", (...args: unknown[]) => void probeSelection(ctx, env, args));
  void ctx.ui.registerContextMenuAction("AudioClip", "CDP Probe: test this clip", "cdpProbe.clip");
  void ctx.ui.registerContextMenuAction("AudioTrack.ArrangementSelection", "CDP Probe: log selection", "cdpProbe.selection");
}

function environmentReport(ctx: ExtensionContext) {
  const perm = (process as unknown as { permission?: { has(s: string, ref?: string): boolean } }).permission;
  const has = (s: string, ref?: string) => {
    try {
      return perm ? perm.has(s, ref) : "no-permission-model";
    } catch (e) {
      return `error: ${(e as Error).message}`;
    }
  };
  const home = process.env.HOME ?? "";
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    execArgv: process.execArgv,
    argv: process.argv.slice(0, 3),
    storageDirectory: ctx.environment.storageDirectory,
    tempDirectory: ctx.environment.tempDirectory,
    language: ctx.environment.language,
    dirname: __dirname,
    permission: {
      modelActive: !!perm,
      child: has("child"),
      worker: has("worker"),
      addon: has("addon"),
      fsReadHome: has("fs.read", home),
      fsReadTemp: has("fs.read", ctx.environment.tempDirectory),
      fsWriteTemp: has("fs.write", ctx.environment.tempDirectory),
      fsWriteStorage: has("fs.write", ctx.environment.storageDirectory),
      fsReadCdpCandidates: Object.fromEntries(candidateDirs().map((d) => [d, has("fs.read", d)])),
    },
  };
}

async function step<T>(report: Entry[], name: string, fn: () => Promise<T> | T): Promise<T | undefined> {
  const t0 = Date.now();
  try {
    const data = await fn();
    report.push({ step: name, ok: true, ms: Date.now() - t0, data: safe(data) });
    console.log(`[cdp-probe] ✔ ${name}`, JSON.stringify(safe(data)));
    return data;
  } catch (e) {
    const err = e instanceof Error ? `${e.name}: ${e.message}` : e === undefined ? "<rejected with undefined>" : JSON.stringify(e);
    report.push({ step: name, ok: false, ms: Date.now() - t0, error: err });
    console.error(`[cdp-probe] ✘ ${name}: ${err}`);
    return undefined;
  }
}

function safe(v: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x)));
  } catch {
    return String(v);
  }
}

async function probeClip(ctx: ExtensionContext, env: unknown, args: unknown[]) {
  const report: Entry[] = [];
  await step(report, "command arguments", () => ({ count: args.length, isArray0: Array.isArray(args[0]), args }));

  const handle = (Array.isArray(args[0]) ? args[0][0] : args[0]) as Handle;
  const located = await step(report, "locate clip in arrangement", () => {
    for (const track of ctx.application.song.tracks) {
      for (const clip of track.arrangementClips) {
        if (clip.handle.id === handle.id) return { track, clip };
      }
    }
    throw new Error("clip not found among song.tracks[*].arrangementClips (session clip? take lane?)");
  });
  if (!located) return finish(ctx, env, report);
  const { track, clip } = located;
  if (!(clip instanceof AudioClip) || !(track instanceof AudioTrack)) {
    report.push({ step: "type check", ok: false, ms: 0, error: "not an AudioClip on an AudioTrack" });
    return finish(ctx, env, report);
  }

  await step(report, "parent object of clip", () => {
    const p = clip.parent;
    return { parentIsTrack: p instanceof AudioTrack, parentClass: p?.constructor?.name ?? null };
  });
  const tempo = ctx.application.song.tempo;
  await step(report, "clip properties", () => ({
    name: clip.name,
    startTime: clip.startTime,
    endTime: clip.endTime,
    startMarker: clip.startMarker,
    endMarker: clip.endMarker,
    looping: clip.looping,
    loopStart: clip.loopStart,
    loopEnd: clip.loopEnd,
    muted: clip.muted,
    warping: clip.warping,
    warpMode: clip.warpMode,
    warpMarkers: clip.warpMarkers,
    filePath: clip.filePath,
    tempo,
    trackName: track.name,
    otherClipsOnTrack: track.arrangementClips.length - 1,
  }));
  await step(report, "fs.read original source file (expected to be denied)", () => readFileSync(clip.filePath).length);

  await step(report, "spawn /bin/echo", () => {
    const r = spawnSync("/bin/echo", ["hello"], { encoding: "utf8" });
    if (r.error) throw r.error;
    return { status: r.status, out: r.stdout.trim() };
  });

  const install = await step(report, "locate CDP (by executing cdparams --version)", () => locateCdp());

  const rendered = await step(report, "renderPreFxAudio(track, clip.startTime, clip.endTime)", () =>
    ctx.resources.renderPreFxAudio(track, clip.startTime, clip.endTime),
  );
  if (rendered) {
    await step(report, "rendered WAV format", async () => {
      const i = await readWavInfo(rendered);
      const expectedSec = ((clip.endTime - clip.startTime) * 60) / tempo;
      return { ...i, expectedSecAtSongTempo: expectedSec, diffSec: i.durationSec - expectedSec };
    });
    await step(report, "rendered WAV content check", () => validateWav(rendered));
  }

  let processed: string | undefined;
  if (rendered && install) {
    processed = join(ctx.environment.tempDirectory, `probe-${Date.now()}.wav`);
    const out = processed;
    await step(report, "run CDP: modify loudness 2 <render> <out> -6", async () => {
      const r = await runCdp(programPath(install, "modify"), ["loudness", "2", rendered, out, "-6"], { cwd: ctx.environment.tempDirectory });
      return { ms: r.durationMs, tail: (r.stdout + r.stderr).slice(-200) };
    });
    await step(report, "validate CDP output", () => validateWav(out));
  }

  let imported: string | undefined;
  if (processed) {
    const src = processed;
    imported = await step(report, "importIntoProject(output)", () => ctx.resources.importIntoProject(src));
    if (imported) {
      const p = imported;
      await step(report, "fs.read imported path", () => readFileSync(p).length);
    }
  }

  const clipPath = imported ?? processed;
  if (clipPath) {
    const newTrack = await step(report, "song.createAudioTrack()", () => ctx.application.song.createAudioTrack());
    if (newTrack) {
      await step(report, "rename new track", () => {
        newTrack.name = "CDP probe";
        return newTrack.name;
      });
      await step(report, "createAudioClip(unwarped, same start) inside withinTransaction", async () => {
        const c = await ctx.withinTransaction(() =>
          newTrack.createAudioClip({ filePath: clipPath, startTime: clip.startTime, isWarped: false }),
        );
        // Length comes from the temp copy: the extension may not read the imported project file.
        const sec = processed ? (await readWavInfo(processed)).durationSec : NaN;
        return { startTime: c.startTime, endTime: c.endTime, warping: c.warping, filePath: c.filePath, expectedEnd: clip.startTime + (sec * tempo) / 60 };
      });
    }
  }

  await step(report, "write file into storageDirectory", () => {
    mkdirSync(ctx.environment.storageDirectory, { recursive: true });
    writeFileSync(join(ctx.environment.storageDirectory, "probe-write-test.txt"), "ok");
    return true;
  });
  await step(report, "CDP candidate binaries (exe names)", () => candidateDirs().map((d) => join(d, exeName("cdparams"))));
  return finish(ctx, env, report);
}

async function probeSelection(ctx: ExtensionContext, env: unknown, args: unknown[]) {
  const report: Entry[] = [];
  await step(report, "selection command arguments", () => args);
  const sel = args[0] as { selected_lanes?: Handle[] };
  await step(report, "selected lanes resolve to", () =>
    (sel.selected_lanes ?? []).map((h) => ctx.getObjectFromHandle(h, DataModelObject).constructor.name),
  );
  return finish(ctx, env, report);
}

async function finish(ctx: ExtensionContext, env: unknown, report: Entry[]) {
  const full = { probeVersion: 2, at: new Date().toISOString(), environment: env, steps: report };
  const text = JSON.stringify(full, null, 2);
  let where = "(could not write report)";
  try {
    mkdirSync(ctx.environment.storageDirectory, { recursive: true });
    where = join(ctx.environment.storageDirectory, "probe-report.json");
    writeFileSync(where, text);
  } catch (e) {
    console.error("[cdp-probe] report write failed", e);
  }
  console.log("[cdp-probe] REPORT", text);
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const rows = report.map((r) => `<tr class="${r.ok ? "ok" : "bad"}"><td>${r.ok ? "✔" : "✘"}</td><td>${esc(r.step)}</td><td>${esc(r.error ?? JSON.stringify(r.data ?? "").slice(0, 300))}</td></tr>`).join("");
  const html = `<!doctype html><meta charset="utf-8"><style>body{background:#222;color:#ccc;font:11px -apple-system,sans-serif;margin:12px}table{border-collapse:collapse;width:100%}td{border-bottom:1px solid #333;padding:3px 5px;vertical-align:top;word-break:break-all}.ok td:first-child{color:#7c7}.bad td:first-child{color:#e66}h1{font-size:13px;color:#fff}code{color:#fa5}</style>
<h1>CDP capability probe</h1><p>Full report saved to <code>${esc(where)}</code></p><table>${rows}</table>
<p><button onclick="(window.webkit?.messageHandlers?.live||window.chrome?.webview)?.postMessage({method:'close_and_send',params:['']})">Close</button></p>`;
  await ctx.ui.showModalDialog(`data:text/html,${encodeURIComponent(html)}`, 900, 600).catch((e) => console.error(e));
}
