import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, sep } from "node:path";
// Live's extension host does not expose the WHATWG `URL` global (ReferenceError in Live 13.0b26).
import { URL } from "node:url";
import { setTimeout } from "node:timers";
import { computePeaks } from "../engine/peaks.ts";
import { runJob, type JobResult, type StageSpec } from "../engine/pipeline.ts";
import type { Registry } from "../engine/registry/registry.ts";
import type { CdpInstallation } from "../engine/cdp.ts";
import type { Settings, SettingsStore } from "./settings.ts";
import type { PlacementMode, PlacementPlan } from "./placement-plan.ts";

interface JobRecord {
  id: string;
  state: "running" | "done" | "error" | "cancelled";
  fraction: number;
  message: string;
  error?: string;
  result?: JobResult;
  abort: AbortController;
  chain: StageSpec[];
}

export interface DialogBootstrap {
  clip: { name: string; trackName: string; startBeat: number; endBeat: number; tempo: number; kind: "clip" | "selection" };
  input: { durationSec: number; channels: number; sampleRate: number; format: string; bitsPerSample: number };
  cdp: { version: string; programsDir: string };
  processors: unknown[];
  settings: Settings;
  placementModes: { value: string; label: string; available: boolean; note?: string }[];
}

export interface DialogServerOptions {
  dialogDir: string;
  inputWav: string;
  jobsRoot: string;
  install: CdpInstallation;
  registry: Registry;
  settings: SettingsStore;
  bootstrap: Omit<DialogBootstrap, "settings">;
  log: (level: string, msg: string) => void;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

const MAX_BODY = 1 << 20;

/**
 * Loopback HTTP server that backs the modal dialog. Security model:
 *  - binds 127.0.0.1 on an ephemeral port only;
 *  - every /api request must carry the per-dialog random token
 *    (header X-CDP-Token, or ?t= for <audio> sources) — compared in constant time;
 *  - Host header must be the loopback origin (DNS-rebinding guard);
 *  - the API only accepts registry processor ids + parameter values. There is
 *    no endpoint that takes a program name, a path or a command line.
 */
export class DialogServer {
  readonly token = randomBytes(24).toString("hex");
  /** Number of requests received (diagnostics: 0 means the web view never loaded the page). */
  requests = 0;
  /** Host-provided placement feasibility check (reads the live arrangement). */
  planner: ((mode: PlacementMode, outSec: number) => PlacementPlan) | null = null;
  url = "";
  readonly #jobs = new Map<string, JobRecord>();
  readonly #opts: DialogServerOptions;
  #server = createServer((req, res) => void this.#handle(req, res));
  #port = 0;

  constructor(opts: DialogServerOptions) {
    this.#opts = opts;
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(0, "127.0.0.1", () => resolve());
    });
    this.#port = (this.#server.address() as AddressInfo).port;
    // 127.0.0.1 rather than "localhost": the server binds IPv4 loopback only, and
    // "localhost" may resolve to ::1 first. Paulstretch for Live uses the same form.
    this.url = `http://127.0.0.1:${this.#port}/?t=${this.token}`;
    return this.url;
  }

  job(id: string): JobRecord | undefined {
    return this.#jobs.get(id);
  }

  /** Stops the server, cancels running jobs and deletes every job directory except `keepJobId`. */
  async close(keepJobId?: string): Promise<void> {
    // Drop open connections first: the web view may keep a keep-alive or an
    // <audio> stream open, and server.close() waits for those forever.
    const closed = new Promise<void>((r) => this.#server.close(() => r()));
    this.#server.closeAllConnections?.();
    await Promise.race([closed, new Promise<void>((r) => setTimeout(r, 2000))]);
    this.#opts.log("info", `dialog server closed (requests served: ${this.requests})`);
    for (const j of this.#jobs.values()) {
      if (j.state === "running") j.abort.abort();
      if (j.id !== keepJobId && j.result) await rm(j.result.jobDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  #authorized(req: IncomingMessage, url: URL): boolean {
    const host = req.headers.host ?? "";
    if (host !== `localhost:${this.#port}` && host !== `127.0.0.1:${this.#port}`) return false;
    const given = (req.headers["x-cdp-token"] as string | undefined) ?? url.searchParams.get("t") ?? "";
    const a = Buffer.from(given);
    const b = Buffer.from(this.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; img-src 'self' data:");
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.#port}`);
    this.requests++;
    if (!url.pathname.startsWith("/api/jobs/") || req.method !== "GET") {
      this.#opts.log("info", `dialog ${req.method} ${url.pathname}`);
    }
    try {
      if (!this.#authorized(req, url) && !(req.method === "GET" && /^\/(app\.js|style\.css)$/.test(url.pathname))) {
        return send(res, 403, { error: "forbidden" });
      }
      const p = url.pathname;
      if (req.method === "GET" && (p === "/" || p === "/index.html")) return this.#static("/index.html", res);
      if (req.method === "GET" && p === "/api/bootstrap") {
        return send(res, 200, { ...this.#opts.bootstrap, settings: await this.#opts.settings.load() });
      }
      if (req.method === "GET" && !p.startsWith("/api/")) return this.#static(p, res);

      // ---- API
      if (req.method === "GET" && p === "/api/input.wav") return this.#wav(this.#opts.inputWav, req, res);
      if (req.method === "GET" && p === "/api/input/peaks") return send(res, 200, await computePeaks(this.#opts.inputWav));
      if (req.method === "POST" && p === "/api/jobs") return this.#startJob(await body(req), res);
      if (req.method === "POST" && p === "/api/settings") {
        const patch = (await body(req)) as Partial<Settings>;
        delete (patch as Record<string, unknown>).cdpPath; // changed only via the settings flow, not the dialog
        return send(res, 200, await this.#opts.settings.update(patch));
      }
      if (req.method === "POST" && p === "/api/log") {
        const b = (await body(req)) as { level?: string; message?: string };
        this.#opts.log(String(b.level ?? "log"), `[dialog] ${String(b.message ?? "").slice(0, 2000)}`);
        return send(res, 204, null);
      }
      const m = /^\/api\/jobs\/([0-9a-f-]{36})(\/(cancel|output\.wav|peaks|placement))?$/.exec(p);
      if (m) {
        const job = this.#jobs.get(m[1]!);
        if (!job) return send(res, 404, { error: "no such job" });
        const sub = m[3];
        if (!sub && req.method === "GET") return send(res, 200, publicJob(job));
        if (sub === "cancel" && req.method === "POST") {
          job.abort.abort();
          return send(res, 200, publicJob(job));
        }
        if (job.state !== "done" || !job.result) return send(res, 409, { error: "job not finished" });
        if (sub === "output.wav" && req.method === "GET") return this.#wav(job.result.outputPath, req, res);
        if (sub === "peaks" && req.method === "GET") return send(res, 200, await computePeaks(job.result.outputPath));
        if (sub === "placement" && req.method === "GET") {
          const mode = url.searchParams.get("mode") as PlacementMode;
          if (!["replace", "newTrack", "after", "export"].includes(mode)) return send(res, 400, { error: "bad mode" });
          if (!this.planner) return send(res, 200, { ok: true, mode });
          return send(res, 200, this.planner(mode, job.result.output.durationSec));
        }
      }
      send(res, 404, { error: "not found" });
    } catch (e) {
      this.#opts.log("error", `dialog server: ${(e as Error).stack ?? e}`);
      if (!res.headersSent) send(res, 500, { error: (e as Error).message });
    }
  }

  #startJob(b: unknown, res: ServerResponse) {
    const chain = parseChain(b, this.#opts.registry);
    if (typeof chain === "string") return send(res, 400, { error: chain });
    // One render at a time: a new preview supersedes the previous one.
    for (const j of this.#jobs.values()) if (j.state === "running") j.abort.abort();
    const rec: JobRecord = { id: randomUUID(), state: "running", fraction: 0, message: "starting", abort: new AbortController(), chain };
    this.#jobs.set(rec.id, rec);
    runJob({
      install: this.#opts.install,
      registry: this.#opts.registry,
      workRoot: this.#opts.jobsRoot,
      inputPath: this.#opts.inputWav,
      chain,
      signal: rec.abort.signal,
      onProgress: (pr) => {
        rec.fraction = pr.fraction;
        rec.message = pr.message;
      },
    }).then(
      (r) => {
        rec.state = "done";
        rec.result = r;
        rec.fraction = 1;
        rec.message = "done";
        this.#opts.log("info", `job ${rec.id} done: ${r.output.durationSec.toFixed(3)}s`);
      },
      (e: Error) => {
        rec.state = e.name === "CancelledError" ? "cancelled" : "error";
        rec.error = e.message;
        this.#opts.log("warn", `job ${rec.id} ${rec.state}: ${e.message}`);
      },
    );
    this.#opts.log("info", `job ${rec.id} started: ${chain.map((c) => c.processorId).join(" → ")}`);
    send(res, 202, publicJob(rec));
  }

  async #static(p: string, res: ServerResponse) {
    const rel = normalize(decodeURIComponent(p)).replace(/^[\\/]+/, "");
    const file = join(this.#opts.dialogDir, rel);
    if (!file.startsWith(this.#opts.dialogDir + sep)) return send(res, 403, { error: "forbidden" });
    try {
      const data = await readFile(file);
      res.setHeader("Content-Type", MIME[extname(file)] ?? "application/octet-stream");
      res.end(data);
    } catch {
      send(res, 404, { error: "not found" });
    }
  }

  async #wav(path: string, req: IncomingMessage, res: ServerResponse) {
    const { size } = await stat(path);
    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Accept-Ranges", "bytes");
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (range) {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start > end || start >= size) {
        res.writeHead(416, { "Content-Range": `bytes */${size}` });
        return void res.end();
      }
      res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
      return void createReadStream(path, { start, end }).pipe(res);
    }
    res.writeHead(200, { "Content-Length": size });
    createReadStream(path).pipe(res);
  }
}

function publicJob(j: JobRecord) {
  return {
    id: j.id,
    state: j.state,
    fraction: j.fraction,
    message: j.message,
    error: j.error,
    output: j.result ? { durationSec: j.result.output.durationSec, channels: j.result.output.channels, peak: j.result.peak, steps: j.result.steps.length } : undefined,
  };
}

/** Accepts only {chain: [{processorId, values}]} with known ids; values are validated later by runJob. */
export function parseChain(b: unknown, registry: Registry): StageSpec[] | string {
  const chain = (b as { chain?: unknown })?.chain;
  if (!Array.isArray(chain) || chain.length === 0 || chain.length > 16) return "chain must be 1–16 stages";
  const out: StageSpec[] = [];
  for (const s of chain) {
    const id = (s as StageSpec)?.processorId;
    const values = (s as StageSpec)?.values ?? {};
    if (typeof id !== "string" || !registry.processors.has(id)) return `unknown processor ${String(id)}`;
    if (typeof values !== "object" || values === null || Array.isArray(values)) return "values must be an object";
    out.push({ processorId: id, values });
  }
  return out;
}

function send(res: ServerResponse, code: number, obj: unknown) {
  if (obj === null) {
    res.writeHead(code);
    return void res.end();
  }
  res.writeHead(code, { "Content-Type": MIME[".json"]! });
  res.end(JSON.stringify(obj));
}

function body(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > MAX_BODY) {
        reject(new Error("request too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new Error("invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}
