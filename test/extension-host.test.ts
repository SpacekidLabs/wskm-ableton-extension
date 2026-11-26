/**
 * Host-level tests: the real src/extension.ts, bundled against test/fake-sdk.ts,
 * driven through the real dialog server over HTTP, running real CDP.
 * Validates control flow, security of the loopback API, placement rules and
 * cleanup. Does NOT validate Live's behaviour (see docs/MANUAL_TESTS.md).
 */
import assert from "node:assert/strict";
import { copyFile, cp, mkdir, readdir, rm } from "node:fs/promises";
import { request } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { before, describe, it } from "node:test";
import * as esbuild from "esbuild";
import { locateCdp } from "../src/engine/cdp.ts";
import { readWavInfo } from "../src/engine/wav.ts";
import { tempDir, writeWav } from "./helpers.ts";

const root = resolve(import.meta.dirname, "..");
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let cdpOk = false;
let SDK: Any;
let activate: (a: unknown) => void;

before(async () => {
  cdpOk = await locateCdp().then(() => true, () => false);
  const out = join(root, ".test-tmp", "bundle");
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await esbuild.build({
    entryPoints: { ext: join(root, "src/extension.ts"), sdk: join(root, "test/fake-sdk.ts") },
    outdir: out,
    bundle: true,
    format: "cjs",
    platform: "node",
    outExtension: { ".js": ".cjs" },
    tsconfig: join(root, "tsconfig.build.json"),
    // Both entry points must share one copy of the fake SDK classes for instanceof.
    external: ["@ableton-extensions/sdk"],
    logLevel: "silent",
  });
  await cp(join(root, "src/dialog"), join(out, "dialog"), { recursive: true });
  const req = createRequire(join(out, "ext.cjs"));
  SDK = req("./sdk.cjs");
  // Resolve the extension's SDK import to the fake module.
  const Module = req("node:module");
  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request: string, ...rest: unknown[]) {
    if (request === "@ableton-extensions/sdk") return join(out, "sdk.cjs");
    return origResolve.call(this, request, ...rest);
  };
  activate = req("./ext.cjs").activate;
});

interface World {
  ctx: Any;
  track: Any;
  clip: Any;
  neighbour: Any;
  commands: Map<string, (...a: unknown[]) => unknown>;
  menus: string[];
  projectDir: string;
  tempDirectory: string;
  storageDirectory: string;
  dialogs: string[];
  done: Promise<void>;
}

async function makeWorld(drive: (url: string, w: World) => Promise<string>, opts: { neighbourAt?: number } = {}): Promise<World> {
  const base = await tempDir("cdp-host-");
  const fixture = await writeWav(base, "fixture.wav", { seconds: 2, freqs: [220, 330] });
  const w = {} as World;
  w.projectDir = join(base, "Project", "Samples", "Imported");
  w.tempDirectory = join(base, "ext-temp");
  w.storageDirectory = join(base, "ext-storage");
  await mkdir(w.projectDir, { recursive: true });
  await mkdir(w.tempDirectory, { recursive: true });
  w.commands = new Map();
  w.menus = [];
  w.dialogs = [];

  SDK.AudioTrack.tempo = 120;
  SDK.AudioTrack.lengthOf = () => 0; // replaced below once files exist
  w.track = new SDK.AudioTrack();
  w.track.name = "Drums";
  w.clip = new SDK.AudioClip();
  Object.assign(w.clip, { name: "Break", startTime: 8, endTime: 12, filePath: "/Users/x/Samples/break.aif" });
  w.clip.parent = w.track;
  w.track.arrangementClips.push(w.clip);
  if (opts.neighbourAt !== undefined) {
    w.neighbour = new SDK.AudioClip();
    Object.assign(w.neighbour, { name: "Next", startTime: opts.neighbourAt, endTime: opts.neighbourAt + 4, filePath: "/x.wav" });
    w.track.arrangementClips.push(w.neighbour);
  }
  const lengths = new Map<string, number>();
  SDK.AudioTrack.lengthOf = (p: string) => lengths.get(p) ?? 0;

  const tracks = [w.track];
  let resolveDone!: () => void;
  w.done = new Promise((r) => (resolveDone = r));

  w.ctx = {
    application: {
      song: {
        get tracks() {
          return tracks;
        },
        tempo: 120,
        async createAudioTrack() {
          const t = new SDK.AudioTrack();
          tracks.push(t);
          return t;
        },
      },
    },
    commands: { registerCommand: (id: string, fn: Any) => w.commands.set(id, fn), executeCommand() {} },
    environment: { storageDirectory: w.storageDirectory, tempDirectory: w.tempDirectory, language: "EN" },
    resources: {
      async renderPreFxAudio(track: Any, s: number, e: number) {
        assert.equal(track, w.track);
        assert.deepEqual([s, e], [w.clip.startTime, w.clip.endTime]);
        const p = join(w.tempDirectory, `render-${Date.now()}.wav`);
        await copyFile(fixture, p);
        return p;
      },
      async importIntoProject(p: string) {
        const dest = join(w.projectDir, p.split("/").pop()!);
        await copyFile(p, dest);
        lengths.set(dest, (await readWavInfo(dest)).durationSec);
        return dest;
      },
    },
    ui: {
      async registerContextMenuAction(scope: string, title: string, cmd: string) {
        w.menus.push(`${scope}|${title}|${cmd}`);
        return async () => {};
      },
      async showModalDialog(url: string) {
        w.dialogs.push(url);
        if (url.startsWith("data:")) {
          resolveDone();
          return "";
        }
        const r = await drive(url, w);
        // Completion is signalled after commit; give the flow a tick.
        setTimeout(resolveDone, 400);
        return r;
      },
      async withinProgressDialog(_t: string, _o: unknown, cb: Any) {
        return cb(async () => {}, new AbortController().signal);
      },
    },
    getObjectFromHandle: (h: Any) => tracks.find((t) => t.handle.id === h.id),
    withinTransaction: (fn: () => unknown) => fn(),
  };
  activate({ ctx: w.ctx });
  return w;
}

const http = async (url: string, path: string, init: RequestInit = {}) => {
  const u = new URL(url);
  const token = u.searchParams.get("t")!;
  const r = await fetch(new URL(path, u.origin), { ...init, headers: { "X-CDP-Token": token, "Content-Type": "application/json", ...(init.headers ?? {}) } });
  return { status: r.status, body: r.status === 204 ? null : await r.json().catch(() => null) };
};

async function previewAndWait(url: string, chain: unknown) {
  const start = await http(url, "/api/jobs", { method: "POST", body: JSON.stringify({ chain }) });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  for (let i = 0; i < 200; i++) {
    const j = await http(url, `/api/jobs/${start.body.id}`);
    if (j.body.state !== "running") return j.body;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("job did not finish");
}

describe("extension host flow (fake SDK, real CDP)", () => {
  it("registers the context-menu actions", async () => {
    const w = await makeWorld(async () => "");
    assert.deepEqual(w.menus, ["AudioClip|CDP Process…|cdp.processClip", "AudioTrack.ArrangementSelection|CDP Process Selection…|cdp.processSelection"]);
  });

  it("loopback API rejects missing token, wrong Host and unknown processors", async (t) => {
    if (!cdpOk) return t.skip("CDP not installed");
    let checked = false;
    const w = await makeWorld(async (url) => {
      const u = new URL(url);
      assert.equal(u.hostname, "127.0.0.1");
      assert.equal((await fetch(new URL("/api/bootstrap", u.origin))).status, 403, "no token");
      assert.equal((await http(url, "/api/bootstrap", { headers: { "X-CDP-Token": "nope" } })).status, 403, "wrong token");
      // fetch() ignores a custom Host header, so use node:http to simulate DNS rebinding.
      const rebindStatus = await new Promise<number>((res, rej) => {
        const r = request({ host: "127.0.0.1", port: Number(u.port), path: "/api/bootstrap", headers: { Host: "evil.example", "X-CDP-Token": u.searchParams.get("t")! } }, (resp) => {
          resp.resume();
          res(resp.statusCode ?? 0);
        });
        r.on("error", rej);
        r.end();
      });
      assert.equal(rebindStatus, 403, "Host header check");
      assert.equal((await http(url, "/api/jobs", { method: "POST", body: JSON.stringify({ chain: [{ processorId: "../../bin/sh", values: {} }] }) })).status, 400);
      const boot = await http(url, "/api/bootstrap");
      assert.equal(boot.status, 200);
      assert.equal(boot.body.clip.name, "Break");
      assert.equal(boot.body.input.channels, 2);
      const bad = await previewAndWait(url, [{ processorId: "distort.multiply", values: { multiplier: 99 } }]);
      assert.equal(bad.state, "error");
      assert.match(bad.error, /above maximum/);
      checked = true;
      return "";
    });
    w.commands.get("cdp.processClip")!(w.clip.handle);
    await w.done;
    assert.ok(checked);
  });

  it("replace is refused when longer output would overlap the next clip; new-track placement leaves the original intact", async (t) => {
    if (!cdpOk) return t.skip("CDP not installed");
    let jobId = "";
    const w = await makeWorld(
      async (url) => {
        const job = await previewAndWait(url, [{ processorId: "modify.speed.semitones", values: { transposition: -12 } }]);
        assert.equal(job.state, "done");
        assert.ok(job.output.durationSec > 3.9, "octave down doubles the length");
        const replace = await http(url, `/api/jobs/${job.id}/placement?mode=replace`);
        assert.equal(replace.body.ok, false);
        assert.match(replace.body.reason, /overlap "Next"/);
        const after = await http(url, `/api/jobs/${job.id}/placement?mode=after`);
        assert.equal(after.body.ok, false);
        const nt = await http(url, `/api/jobs/${job.id}/placement?mode=newTrack`);
        assert.equal(nt.body.ok, true);
        jobId = job.id;
        return JSON.stringify({ action: "apply", jobId, placement: "newTrack" });
      },
      { neighbourAt: 13 },
    );
    w.commands.get("cdp.processClip")!(w.clip.handle);
    await w.done;
    const tracks = w.ctx.application.song.tracks;
    assert.equal(tracks.length, 2);
    assert.ok(w.track.arrangementClips.includes(w.clip), "original kept");
    assert.ok(w.track.arrangementClips.includes(w.neighbour), "neighbour kept");
    const created = tracks[1].arrangementClips[0];
    assert.equal(created.startTime, 8);
    assert.ok(created.endTime > 15.8, "not truncated");
    assert.ok(created.filePath.startsWith(w.projectDir), "references the project copy, not a temp file");
    assert.equal(created.warping, false);
    assert.match(created.name, /Break · CDP Tape Transpose/);
    assert.deepEqual(await readdir(join(w.tempDirectory, "jobs")), [], "job dirs cleaned");
    assert.ok(!(await readdir(w.tempDirectory)).some((f) => f.startsWith("render-")), "render removed");
  });

  it("replace when there is room: original removed only at commit, new clip at the same start", async (t) => {
    if (!cdpOk) return t.skip("CDP not installed");
    const w = await makeWorld(async (url, w) => {
      const job = await previewAndWait(url, [
        { processorId: "modify.radical.reverse", values: {} },
        { processorId: "blur.blur", values: { windows: 4 } },
      ]);
      assert.equal(job.state, "done", job.error);
      assert.ok(w.track.arrangementClips.includes(w.clip), "original untouched during preview");
      const plan = await http(url, `/api/jobs/${job.id}/placement?mode=replace`);
      assert.equal(plan.body.ok, true);
      return JSON.stringify({ action: "apply", jobId: job.id, placement: "replace" });
    });
    w.commands.get("cdp.processClip")!(w.clip.handle);
    await w.done;
    assert.ok(!w.track.arrangementClips.includes(w.clip));
    assert.equal(w.track.arrangementClips.length, 1);
    assert.equal(w.track.arrangementClips[0].startTime, 8);
  });

  it("closing the dialog changes nothing and cleans up", async (t) => {
    if (!cdpOk) return t.skip("CDP not installed");
    const w = await makeWorld(async (url) => {
      await previewAndWait(url, [{ processorId: "modify.loudness.db", values: { gain: -3 } }]);
      return "";
    });
    w.commands.get("cdp.processClip")!(w.clip.handle);
    await w.done;
    assert.deepEqual(w.track.arrangementClips, [w.clip]);
    assert.equal(w.ctx.application.song.tracks.length, 1);
    assert.deepEqual(await readdir(join(w.tempDirectory, "jobs")), []);
    assert.deepEqual(await readdir(w.projectDir), []);
  });

  it("forged apply with a job id that does not exist shows an error and changes nothing", async (t) => {
    if (!cdpOk) return t.skip("CDP not installed");
    const w = await makeWorld(async () => JSON.stringify({ action: "apply", jobId: "00000000-0000-0000-0000-000000000000", placement: "replace" }));
    w.commands.get("cdp.processClip")!(w.clip.handle);
    await w.done;
    assert.deepEqual(w.track.arrangementClips, [w.clip]);
    assert.ok(w.dialogs.some((d) => d.startsWith("data:") && decodeURIComponent(d).includes("no longer available")));
  });
});
