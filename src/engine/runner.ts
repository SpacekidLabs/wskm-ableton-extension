import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";

export interface RunOptions {
  cwd: string;
  /** Extra environment for the child. Merged over a minimal, explicit base. */
  env?: Record<string, string>;
  signal?: AbortSignal;
  /** Hard limit; the process is killed when exceeded. Default 30 min. */
  timeoutMs?: number;
  /** Called with the latest "N min S.SS sec" position CDP reports, in seconds. */
  onPosition?: (seconds: number) => void;
}

export interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export class CdpProcessError extends Error {
  override name = "CdpProcessError";
  readonly program: string;
  readonly args: readonly string[];
  readonly result: RunResult | null;
  readonly code: string | undefined;
  constructor(message: string, program: string, args: readonly string[], result: RunResult | null, code?: string) {
    super(message);
    this.program = program;
    this.args = args;
    this.result = result;
    this.code = code;
  }
}

export class CancelledError extends Error {
  override name = "CancelledError";
  constructor() {
    super("cancelled");
  }
}

const MAX_CAPTURE = 256 * 1024;
const POSITION_RE = /(\d+)\s+min\s+(\d+(?:\.\d+)?)\s+sec/g;

/** Errors CDP prints look like "ERROR: INCORRECT USE\nERROR: Parameter[1] ...". */
export function extractCdpErrors(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^ERROR:/i.test(l))
    .map((l) => l.replace(/^ERROR:\s*/i, ""))
    .filter((l) => l.length > 0);
}

/**
 * Runs one CDP executable. Arguments are passed as an argv array with
 * `shell: false`, so no string is ever interpreted by a shell; paths with
 * spaces, quotes or Unicode are passed verbatim.
 *
 * Rejects with CancelledError if `signal` aborts (child is SIGTERM'd, then
 * SIGKILL'd after a grace period), or CdpProcessError on spawn failure,
 * timeout, non-zero exit, or "ERROR:" output.
 */
export function runCdp(program: string, args: readonly string[], opts: RunOptions): Promise<RunResult> {
  if (!isAbsolute(program)) {
    return Promise.reject(new CdpProcessError(`program path must be absolute: ${program}`, program, args, null));
  }
  for (const a of args) {
    if (typeof a !== "string" || a.includes("\0")) {
      return Promise.reject(new CdpProcessError("invalid argument (non-string or NUL byte)", program, args, null));
    }
  }
  if (opts.signal?.aborted) return Promise.reject(new CancelledError());

  return new Promise<RunResult>((resolve, reject) => {
    const started = Date.now();
    let stdout = "";
    let stderr = "";
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const env: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      HOME: process.env.HOME ?? "",
      TMPDIR: opts.cwd,
      LANG: process.env.LANG ?? "en_US.UTF-8",
      // CDP clips float samples to ±1.0 by default (dzsetup.c: clip_floatsams = 1).
      // Live mixes in float, so keep the headroom; integer outputs are unaffected.
      CDP_NOCLIP_FLOATS: "1",
      // CDP refuses to overwrite existing outputs unless CDP_OVERWRITE_FILE is set;
      // we keep that safety net by never setting it.
      ...opts.env,
    };

    const child = spawn(program, args as string[], {
      cwd: opts.cwd,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const onData = (which: "out" | "err") => (d: Buffer) => {
      const s = d.toString("utf8");
      if (which === "out") stdout = (stdout + s).slice(-MAX_CAPTURE);
      else stderr = (stderr + s).slice(-MAX_CAPTURE);
      if (opts.onPosition) {
        let m: RegExpExecArray | null;
        let last: number | null = null;
        POSITION_RE.lastIndex = 0;
        while ((m = POSITION_RE.exec(s))) last = Number(m[1]) * 60 + Number(m[2]);
        if (last !== null) opts.onPosition(last);
      }
    };
    child.stdout!.on("data", onData("out"));
    child.stderr!.on("data", onData("err"));

    const terminate = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 2000);
      killTimer.unref?.();
    };

    const onAbort = () => {
      terminate();
      finish(new CancelledError());
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timeout = setTimeout(() => {
      terminate();
      finish(new CdpProcessError(`timed out after ${opts.timeoutMs ?? 1_800_000} ms`, program, args, snapshot(null, null)));
    }, opts.timeoutMs ?? 1_800_000);
    timeout.unref?.();

    function snapshot(code: number | null, sig: NodeJS.Signals | null): RunResult {
      return { exitCode: code, signal: sig, stdout, stderr, durationMs: Date.now() - started };
    }

    function finish(err: Error | null, result?: RunResult) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(result!);
    }

    child.on("error", (e: NodeJS.ErrnoException) => {
      const hint =
        e.code === "ENOENT"
          ? "executable not found"
          : e.code === "EBADARCH" || e.code === "ENOEXEC"
            ? "executable architecture not supported (on Apple silicon the CDP 8 binaries need Rosetta 2)"
            : e.code === "EACCES"
              ? "permission denied (is the file executable / quarantined?)"
              : e.code === "ERR_ACCESS_DENIED"
                ? "the extension host does not allow child processes"
                : e.message;
      finish(new CdpProcessError(`failed to start ${program}: ${hint}`, program, args, null, e.code));
    });

    child.on("close", (code, sig) => {
      if (killTimer) clearTimeout(killTimer);
      const result = snapshot(code, sig);
      const errors = extractCdpErrors(stdout + "\n" + stderr);
      if (code !== 0 || errors.length > 0) {
        const msg = errors.length > 0 ? errors.join(" — ") : `exited with code ${code}${sig ? ` (signal ${sig})` : ""}`;
        finish(new CdpProcessError(msg, program, args, result));
        return;
      }
      finish(null, result);
    });
  });
}
