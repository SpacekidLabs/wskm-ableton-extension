/**
 * Live's extension host is not a full Node global environment: in Live 13.0b26
 * `URL` is undefined (ReferenceError at runtime). Host-side code must import
 * such APIs from node: modules. This test fails if a host source file uses one
 * of these globals without importing it.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { it } from "node:test";

const root = resolve(import.meta.dirname, "..");
const RISKY: [string, RegExp][] = [
  ["URL", /\bnew URL\(|\bURL\.(?:canParse|parse)\(/],
  ["URLSearchParams", /\bURLSearchParams\b/],
  ["crypto", /(?<![.\w])crypto\./],
  ["fetch", /(?<![.\w])fetch\(/],
  ["structuredClone", /(?<![.\w])structuredClone\(/],
  ["TextEncoder", /\bTextEncoder\b/],
  ["TextDecoder", /\bTextDecoder\b/],
  ["performance", /(?<![.\w])performance\./],
  ["queueMicrotask", /(?<![.\w])queueMicrotask\(/],
  ["setTimeout", /(?<![.\w])setTimeout\(/],
  ["setInterval", /(?<![.\w])setInterval\(/],
  ["setImmediate", /(?<![.\w])setImmediate\(/],
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === "dialog" ? [] : files(p); // src/dialog runs in the web view
    return p.endsWith(".ts") ? [p] : [];
  });
}

it("host code imports risky globals explicitly", () => {
  const problems: string[] = [];
  for (const f of [...files(join(root, "src")), ...files(join(root, "probes"))]) {
    const src = readFileSync(f, "utf8").replace(/\/\/.*$/gm, "");
    const imports = [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"node:[^"]+"/g)].flatMap((m) => m[1]!.split(",").map((x) => x.trim().split(/\s+as\s+/).pop()!));
    for (const [name, re] of RISKY) {
      if (re.test(src) && !imports.includes(name) && !(name === "crypto" && /import \* as crypto/.test(src))) {
        problems.push(`${f.slice(root.length + 1)} uses global ${name} without importing it`);
      }
    }
  }
  assert.deepEqual(problems, []);
});
