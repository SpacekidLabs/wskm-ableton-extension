// Packs an .ablx (zip of manifest.json + dist/) — the format of Ableton's published examples.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const probe = process.argv.includes("--probe");
const manifestPath = join(root, probe ? "probes/capability-probe/manifest.json" : "manifest.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const stage = mkdtempSync(join(tmpdir(), "ablx-"));
cpSync(manifestPath, join(stage, "manifest.json"));
cpSync(join(root, probe ? "dist-probe" : "dist"), join(stage, "dist"), { recursive: true });
const out = join(root, `${manifest.name.replace(/[^A-Za-z0-9]+/g, "-")}-${manifest.version}.ablx`);
rmSync(out, { force: true });
execFileSync("zip", ["-q", "-r", "-X", out, "."], { cwd: stage, stdio: "inherit" });
rmSync(stage, { recursive: true, force: true });
console.log(`packaged ${out}`);
