/**
 * CDP Audio Processor — Ableton Live extension entry point.
 *
 * Flow (Milestone 1):
 *   right-click arrangement AudioClip (or a time selection on an audio track)
 *   → renderPreFxAudio (the clip as heard, before track devices)
 *   → modal dialog (loopback server) → CDP job (isolated temp dir)
 *   → validate output → importIntoProject → place per the chosen mode.
 * The arrangement is touched only after the output has been validated and imported.
 */
import { copyFile, mkdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import {
  AudioClip,
  AudioTrack,
  DataModelObject,
  initialize,
  type ActivationContext,
  type ArrangementSelection,
  type ExtensionContext,
  type Handle,
  type Track,
} from "@ableton-extensions/sdk";
import { CdpNotFoundError, locateCdp, type CdpInstallation } from "./engine/cdp.ts";
import { sweepStaleJobs } from "./engine/pipeline.ts";
import { builtinRegistry } from "./engine/registry/registry.ts";
import { readWavInfo, validateWav } from "./engine/wav.ts";
import { DialogServer } from "./live/dialog-server.ts";
import { planPlacement, secondsToBeats, type PlacementMode, type Span } from "./live/placement-plan.ts";
import { SettingsStore } from "./live/settings.ts";

const TAG = "[cdp]";
const log = (level: string, msg: string) => (level === "error" ? console.error : level === "warn" ? console.warn : console.log)(`${TAG} ${msg}`);

type Target =
  | { kind: "clip"; track: AudioTrack; clip: AudioClip; start: number; end: number; name: string }
  | { kind: "selection"; track: AudioTrack; start: number; end: number; name: string };

export function activate(activation: ActivationContext): void {
  const ctx = initialize(activation, "1.0.0");
  const settings = new SettingsStore(ctx.environment.storageDirectory);

  ctx.commands.registerCommand("cdp.processClip", (arg: unknown) => {
    void guarded(ctx, () => run(ctx, settings, () => resolveClip(ctx, arg as Handle)));
  });
  ctx.commands.registerCommand("cdp.processSelection", (arg: unknown) => {
    void guarded(ctx, () => run(ctx, settings, () => resolveSelection(ctx, arg as ArrangementSelection)));
  });
  void ctx.ui.registerContextMenuAction("AudioClip", "CDP Process…", "cdp.processClip");
  void ctx.ui.registerContextMenuAction("AudioTrack.ArrangementSelection", "CDP Process Selection…", "cdp.processSelection");
  void sweepStaleJobs(join(ctx.environment.tempDirectory, "jobs")).catch(() => {});
  log("info", `activated (node ${process.version}, child processes ${childProcessesAllowed() ? "allowed" : "NOT allowed"})`);
}

function childProcessesAllowed(): boolean {
  const perm = (process as unknown as { permission?: { has(scope: string): boolean } }).permission;
  // No permission model active → allowed. Otherwise ask it.
  return perm ? perm.has("child") : true;
}

async function guarded(ctx: ExtensionContext, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    log("error", (e as Error).stack ?? String(e));
    await showMessage(ctx, "CDP Audio Processor", (e as Error).message ?? String(e)).catch(() => {});
  }
}

// ------------------------------------------------------------------ targets

function findArrangementClip(ctx: ExtensionContext, handle: Handle): { track: Track; clip: AudioClip } | null {
  for (const track of ctx.application.song.tracks) {
    for (const clip of track.arrangementClips) {
      if (clip.handle.id === handle.id) return clip instanceof AudioClip ? { track, clip } : null;
    }
  }
  return null;
}

function resolveClip(ctx: ExtensionContext, handle: Handle): Target {
  const found = findArrangementClip(ctx, handle);
  if (!found) throw new Error("Select an audio clip in Arrangement View. Session View clips are not supported yet.");
  if (!(found.track instanceof AudioTrack)) throw new Error("The clip is not on an audio track.");
  const { clip } = found;
  return { kind: "clip", track: found.track, clip, start: clip.startTime, end: clip.endTime, name: clip.name || basename(clip.filePath) };
}

function resolveSelection(ctx: ExtensionContext, sel: ArrangementSelection): Target {
  const tracks = sel.selected_lanes
    .map((h) => ctx.getObjectFromHandle(h, DataModelObject))
    .filter((o): o is AudioTrack => o instanceof AudioTrack);
  if (tracks.length !== 1) throw new Error("Select a time range on exactly one audio track.");
  if (!(sel.time_selection_end > sel.time_selection_start)) throw new Error("The time selection is empty.");
  const track = tracks[0]!;
  return { kind: "selection", track, start: sel.time_selection_start, end: sel.time_selection_end, name: `${track.name} ${sel.time_selection_start.toFixed(1)}–${sel.time_selection_end.toFixed(1)}` };
}

function otherSpans(target: Target): Span[] {
  return target.track.arrangementClips
    .filter((c) => target.kind !== "clip" || c.handle.id !== target.clip.handle.id)
    .map((c) => ({ id: String(c.handle.id), name: c.name, start: c.startTime, end: c.endTime }));
}

function targetSpan(target: Target): Span {
  return { id: target.kind === "clip" ? String(target.clip.handle.id) : "selection", name: target.name, start: target.start, end: target.end };
}

// ------------------------------------------------------------------ main flow

async function run(ctx: ExtensionContext, settings: SettingsStore, resolve: () => Target): Promise<void> {
  const target = resolve();
  log("info", `start: ${target.kind} "${target.name}" beats ${target.start}–${target.end} on "${target.track.name}"`);
  if (!childProcessesAllowed()) {
    throw new Error(
      "This version of Live does not let extensions start programs, so CDP cannot run. " +
        "See docs/ARCHITECTURE.md (companion backend) for the fallback.",
    );
  }
  const prefs = await settings.load();
  let install: CdpInstallation;
  try {
    install = await locateCdp(prefs.cdpPath || undefined);
  } catch (e) {
    if (e instanceof CdpNotFoundError) throw new Error(e.message);
    throw e;
  }
  const registry = builtinRegistry();
  const tempRoot = ctx.environment.tempDirectory;
  const jobsRoot = join(tempRoot, "jobs");
  await mkdir(jobsRoot, { recursive: true });

  // 1. Render the audible clip/selection (pre track-FX: includes warp, clip gain, transpose, fades).
  const rendered = await ctx.ui.withinProgressDialog("CDP: preparing audio…", { progress: 0 }, async (update) => {
    await update("Rendering clip…", 20);
    return stripWin32ExtPrefix(await ctx.resources.renderPreFxAudio(target.track, target.start, target.end));
  });
  const inputInfo = await readWavInfo(rendered);
  log("info", `rendered ${rendered} ${inputInfo.channels}ch ${inputInfo.sampleRate}Hz ${inputInfo.format}${inputInfo.bitsPerSample} ${inputInfo.durationSec.toFixed(3)}s`);
  const tempo = ctx.application.song.tempo;

  const server = new DialogServer({
    dialogDir: join(__dirname, "dialog"),
    inputWav: rendered,
    jobsRoot,
    install,
    registry,
    settings,
    log,
    bootstrap: {
      clip: { name: target.name, trackName: target.track.name, startBeat: target.start, endBeat: target.end, tempo, kind: target.kind },
      input: { durationSec: inputInfo.durationSec, channels: inputInfo.channels, sampleRate: inputInfo.sampleRate, format: inputInfo.format, bitsPerSample: inputInfo.bitsPerSample },
      cdp: { version: install.version, programsDir: install.programsDir },
      processors: registry.list(),
      placementModes: [
        { value: "newTrack", label: "New track (same position)", available: true },
        { value: "replace", label: target.kind === "clip" ? "Replace clip" : "Replace selection", available: true },
        { value: "after", label: "After the original", available: true },
        { value: "export", label: "Export only (add to project, no clip)", available: true },
      ],
    },
  });
  server.planner = (mode: PlacementMode, outSec: number) => planPlacement(mode, targetSpan(target), otherSpans(target), secondsToBeats(outSec, tempo));

  try {
    const url = await server.start();
    log("info", `dialog server listening, opening ${url.replace(/t=.*/, "t=…")}`);
    const watchdog = setTimeout(() => {
      if (server.requests === 0) log("warn", "the dialog has not requested its page after 10 s (web view did not load it)");
    }, 10_000);
    let raw: string;
    try {
      raw = await ctx.ui.showModalDialog(url, 1040, 680);
    } finally {
      clearTimeout(watchdog);
    }
    log("info", `dialog closed: ${raw ? raw.slice(0, 200) : "(cancelled)"}`);
    const result = parseDialogResult(raw);
    if (!result) return; // cancelled
    const job = server.job(result.jobId);
    if (!job || job.state !== "done" || !job.result) throw new Error("The processed audio is no longer available. Please preview again.");
    await commit(ctx, settings, target, job.result.outputPath, result.placement, tempo, job.chain, registry.get(job.chain[0]!.processorId).name);
  } finally {
    // Output has been imported (copied) into the project by now, so every job dir can go.
    await server.close();
    await rm(rendered, { force: true }).catch(() => {});
    log("info", "finished, temp files removed");
  }
}

function parseDialogResult(raw: string): { jobId: string; placement: PlacementMode } | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as { action?: string; jobId?: string; placement?: string };
    if (r.action !== "apply" || typeof r.jobId !== "string") return null;
    const placement = (["replace", "newTrack", "after", "export"] as const).find((m) => m === r.placement);
    if (!placement) throw new Error("invalid placement");
    return { jobId: r.jobId, placement };
  } catch {
    return null;
  }
}

async function commit(
  ctx: ExtensionContext,
  settings: SettingsStore,
  target: Target,
  outputPath: string,
  placement: PlacementMode,
  tempo: number,
  chain: { processorId: string }[],
  firstName: string,
): Promise<void> {
  // Re-validate right before touching the Set.
  const v = await validateWav(outputPath);
  if (!v.ok || !v.info) throw new Error(`Processed audio failed validation: ${v.problems.join("; ")}`);
  const plan = planPlacement(placement, targetSpan(target), otherSpans(target), secondsToBeats(v.info.durationSec, tempo));
  if (!plan.ok) throw new Error(plan.reason ?? "Cannot place the processed audio.");

  const clipName = `${target.name} · CDP ${firstName}${chain.length > 1 ? ` +${chain.length - 1}` : ""}`.slice(0, 120);
  const stableName = `${sanitizeFileStem(clipName)}-${Date.now()}.wav`;
  const named = join(outputPath, "..", stableName);
  await copyFile(outputPath, named);

  await ctx.ui.withinProgressDialog("CDP: applying…", { progress: 0 }, async (update) => {
    await update("Copying audio into the project…", 30);
    let filePath: string;
    try {
      filePath = stripWin32ExtPrefix(await ctx.resources.importIntoProject(named));
    } catch (e) {
      // Never reference a temp file from the Set: fall back to persistent extension storage.
      log("warn", `importIntoProject failed (${String(e)}); using extension storage`);
      const dir = join(ctx.environment.storageDirectory, "rendered");
      await mkdir(dir, { recursive: true });
      filePath = join(dir, stableName);
      await copyFile(named, filePath);
    }
    if (placement === "export") {
      await update("Done", 100);
      await recordHistory(settings, target, chain, placement, filePath);
      return;
    }
    await update("Placing clip…", 70);
    const song = ctx.application.song;
    let track: AudioTrack = target.track;
    if (placement === "newTrack") {
      track = await song.createAudioTrack();
      track.name = `${target.track.name} · CDP`;
    }
    await ctx.withinTransaction(async () => {
      if (placement === "replace") {
        if (target.kind === "clip") await target.track.deleteClip(target.clip);
        else await target.track.clearClipsInRange(target.start, target.end);
      }
      const created = await track.createAudioClip({ filePath, startTime: plan.start, isWarped: false });
      created.name = clipName;
    });
    await update("Done", 100);
    await recordHistory(settings, target, chain, placement, filePath);
  });
  log("info", `applied (${placement})`);
}

async function recordHistory(settings: SettingsStore, target: Target, chain: { processorId: string }[], placement: string, outputPath: string) {
  const s = await settings.load();
  const ids = chain.map((c) => c.processorId);
  await settings.update({
    recents: [...new Set([...ids, ...s.recents])].slice(0, 20),
    lastPlacement: placement,
    history: [{ at: new Date().toISOString(), clipName: target.name, chain: chain as never, placement, outputPath }, ...s.history].slice(0, 200),
  });
}

function sanitizeFileStem(s: string): string {
  return s.normalize("NFC").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 80) || "cdp";
}

/** Windows SDK paths come back as \\?\C:\…; Node's permission allow-list matches the plain form. */
function stripWin32ExtPrefix(p: string): string {
  if (process.platform !== "win32") return p;
  if (p.startsWith("\\\\?\\UNC\\")) return "\\\\" + p.slice(8);
  if (p.startsWith("\\\\?\\")) return p.slice(4);
  return p;
}

async function showMessage(ctx: ExtensionContext, title: string, message: string): Promise<void> {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;padding:20px 22px;background:#2b2b2b;color:#d6d6d6;font:12px/1.45 -apple-system,"Segoe UI",sans-serif}
h1{font-size:13px;margin:0 0 10px;color:#fff;font-weight:600}pre{white-space:pre-wrap;margin:0;font:inherit}
button{position:fixed;right:18px;bottom:16px;background:#3d3d3d;color:#e6e6e6;border:1px solid #555;border-radius:2px;padding:4px 14px;font:inherit}
</style></head><body><h1>${esc(title)}</h1><pre>${esc(message)}</pre>
<button onclick="(window.webkit?.messageHandlers?.live||window.chrome?.webview)?.postMessage({method:'close_and_send',params:['']})">OK</button></body></html>`;
  await ctx.ui.showModalDialog(`data:text/html,${encodeURIComponent(html)}`, 520, 240);
}

