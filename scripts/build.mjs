// Bundles the extension (or the capability probe) with esbuild.
//
// SDK resolution order for `@ableton-extensions/sdk`:
//   1. node_modules/@ableton-extensions/sdk (official tarball, see vendor/README.md)
//   2. $ABLETON_SDK_RUNTIME — path to an ESM file exporting the SDK runtime
//      (local experiments only; never commit a copy of Ableton's code)
import * as esbuild from "esbuild";
import { cpSync, existsSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const probe = process.argv.includes("--probe");
const production = process.argv.includes("--production");

const official = join(root, "node_modules", "@ableton-extensions", "sdk");
const alias = {};
if (existsSync(official)) {
  console.log("SDK: node_modules/@ableton-extensions/sdk");
} else if (process.env.ABLETON_SDK_RUNTIME && existsSync(process.env.ABLETON_SDK_RUNTIME)) {
  alias["@ableton-extensions/sdk"] = resolve(process.env.ABLETON_SDK_RUNTIME);
  console.log(`SDK: $ABLETON_SDK_RUNTIME (${alias["@ableton-extensions/sdk"]})`);
} else {
  console.error(
    "The Ableton Extensions SDK is not installed.\n" +
      "Download it from the Ableton beta program (see vendor/README.md), put the .tgz files in vendor/, then:\n" +
      "  npm install ./vendor/ableton-extensions-sdk-<version>.tgz",
  );
  process.exit(1);
}

const outdir = join(root, probe ? "dist-probe" : "dist");
rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

await esbuild.build({
  entryPoints: [join(root, probe ? "probes/capability-probe/src/extension.ts" : "src/extension.ts")],
  outfile: join(outdir, "extension.cjs"),
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node22",
  tsconfig: join(root, "tsconfig.build.json"),
  alias,
  logLevel: "info",
  minify: production,
  sourcemap: production ? false : "inline",
  sourcesContent: false,
  legalComments: "inline",
});

if (!probe) cpSync(join(root, "src", "dialog"), join(outdir, "dialog"), { recursive: true });
const manifest = JSON.parse(readFileSync(join(root, probe ? "probes/capability-probe/manifest.json" : "manifest.json"), "utf8"));
console.log(`built ${manifest.name} ${manifest.version} → ${outdir}`);
