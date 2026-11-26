import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";

/**
 * A located CDP installation: the directory that holds the executables
 * (`_cdprogs` in the official installer layout).
 *
 * Discovery deliberately works by *executing* candidates rather than
 * stat()ing them: inside Live's extension host, Node's permission model
 * restricts fs reads to the extension's own directories, but (when
 * child processes are allowed) executing a binary elsewhere still works.
 */
export interface CdpInstallation {
  programsDir: string;
  /** From `cdparams --version`, e.g. "8.0.0". */
  version: string;
  platform: NodeJS.Platform;
  arch: string;
}

export interface ProbeResult {
  ok: boolean;
  /** Program printed a CDP banner/usage (CDP programs exit non-zero when called without args). */
  output: string;
  errorCode?: string;
}

export class CdpNotFoundError extends Error {
  override name = "CdpNotFoundError";
  readonly tried: { dir: string; reason: string }[];
  constructor(tried: { dir: string; reason: string }[]) {
    super(
      "CDP was not found. Install CDP 8 (https://www.composersdesktop.com) or set its _cdprogs folder in the extension settings.\n" +
        tried.map((t) => `  ${t.dir}: ${t.reason}`).join("\n"),
    );
    this.tried = tried;
  }
}

export function exeName(program: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `${program}.exe` : program;
}

export function programPath(install: Pick<CdpInstallation, "programsDir" | "platform">, program: string): string {
  if (!/^[a-z0-9_]+$/.test(program)) throw new Error(`invalid CDP program name: ${program}`);
  return join(install.programsDir, exeName(program, install.platform));
}

export function candidateDirs(configured?: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string[] {
  const home = homedir();
  const list = [
    configured,
    env.CDP_PROGS,
    ...(platform === "win32"
      ? ["C:\\cdpr8\\_cdp\\_cdprogs", "C:\\CDPR8\\_CDP\\_CDPROGS", join(home, "cdpr8", "_cdp", "_cdprogs")]
      : [
          join(home, "cdpr8", "_cdp", "_cdprogs"),
          join(home, "Documents", "cdpr8", "_cdp", "_cdprogs"),
          "/Applications/cdpr8/_cdp/_cdprogs",
          join(home, "cdp", "_cdprogs"),
          "/usr/local/cdp/bin",
        ]),
  ];
  return [...new Set(list.filter((d): d is string => typeof d === "string" && d.length > 0 && isAbsolute(d)))];
}

/** Runs `program` with the given args, never through a shell, with a short timeout. */
export function probe(path: string, args: string[] = [], timeoutMs = 8000): Promise<ProbeResult> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (r: ProbeResult) => {
      if (!done) {
        done = true;
        resolve(r);
      }
    };
    let child;
    try {
      // Run from the temp dir so a misbehaving program can never write into the cwd (e.g. a project folder).
      child = spawn(path, args, { cwd: tmpdir(), shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (e) {
      finish({ ok: false, output: "", errorCode: (e as NodeJS.ErrnoException).code ?? "SPAWN_THROW" });
      return;
    }
    const t = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, output: out, errorCode: "TIMEOUT" });
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.on("error", (e: NodeJS.ErrnoException) => {
      clearTimeout(t);
      finish({ ok: false, output: out, errorCode: e.code ?? "SPAWN_ERROR" });
    });
    child.on("close", () => {
      clearTimeout(t);
      finish({ ok: /CDP|USAGE|usage/.test(out) || out.trim().length > 0, output: out.slice(0, 4000) });
    });
  });
}

function describe(code: string | undefined): string {
  switch (code) {
    case "ENOENT":
      return "not found";
    case "EACCES":
      return "not executable (permissions or macOS quarantine)";
    case "EBADARCH":
    case "ENOEXEC":
      return "wrong CPU architecture (install Rosetta 2 or a native arm64 build of CDP)";
    case "ERR_ACCESS_DENIED":
      return "the extension host forbids launching programs";
    case "TIMEOUT":
      return "did not respond";
    default:
      return code ?? "unknown error";
  }
}

/** Finds the first candidate directory that contains a working `cdparams`. */
export async function locateCdp(configured?: string): Promise<CdpInstallation> {
  const tried: { dir: string; reason: string }[] = [];
  for (const dir of candidateDirs(configured)) {
    const r = await probe(join(dir, exeName("cdparams")), ["--version"]);
    if (!r.ok) {
      tried.push({ dir, reason: describe(r.errorCode) });
      continue;
    }
    const version = r.output.trim().split(/\s+/)[0] ?? "unknown";
    return { programsDir: dir, version, platform: process.platform, arch: process.arch };
  }
  throw new CdpNotFoundError(tried);
}

const availability = new Map<string, Promise<ProbeResult>>();

/** Checks (once per path) that each program exists and runs. Returns missing programs with reasons. */
export async function checkPrograms(install: CdpInstallation, programs: string[]): Promise<{ program: string; reason: string }[]> {
  const missing: { program: string; reason: string }[] = [];
  await Promise.all(
    programs.map(async (p) => {
      const path = programPath(install, p);
      let pr = availability.get(path);
      if (!pr) {
        pr = probe(path);
        availability.set(path, pr);
      }
      const r = await pr;
      if (!r.ok) {
        availability.delete(path);
        missing.push({ program: p, reason: describe(r.errorCode) });
      }
    }),
  );
  return missing;
}
