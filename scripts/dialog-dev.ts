// Runs the dialog server outside Live with a synthetic clip, for UI work:
//   node scripts/dialog-dev.ts [path/to/input.wav]
// Prints the URL to open in a browser. Uses the real CDP installation.
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { locateCdp } from "../src/engine/cdp.ts";
import { builtinRegistry } from "../src/engine/registry/registry.ts";
import { readWavInfo } from "../src/engine/wav.ts";
import { DialogServer } from "../src/live/dialog-server.ts";
import { planPlacement, secondsToBeats } from "../src/live/placement-plan.ts";
import { SettingsStore } from "../src/live/settings.ts";
import { makeWav } from "../test/helpers.ts";
import { writeFile } from "node:fs/promises";

const root = resolve(import.meta.dirname, "..");
const work = join(root, ".test-tmp", "dialog-dev");
await mkdir(join(work, "jobs"), { recursive: true });
let input = process.argv[2];
if (!input) {
  input = join(work, "input.wav");
  await writeFile(input, makeWav({ seconds: 4, freqs: [110, 165] }));
}
const info = await readWavInfo(input);
const install = await locateCdp();
const registry = builtinRegistry();
const server = new DialogServer({
  dialogDir: join(root, "src", "dialog"),
  inputWav: input,
  jobsRoot: join(work, "jobs"),
  install,
  registry,
  settings: new SettingsStore(join(work, "storage")),
  log: (l, m) => console.log(`[${l}] ${m}`),
  bootstrap: {
    clip: { name: "Test Clip", trackName: "Audio 1", startBeat: 8, endBeat: 16, tempo: 120, kind: "clip" },
    input: { durationSec: info.durationSec, channels: info.channels, sampleRate: info.sampleRate, format: info.format, bitsPerSample: info.bitsPerSample },
    cdp: { version: install.version, programsDir: install.programsDir },
    processors: registry.list(),
    placementModes: [
      { value: "newTrack", label: "New track (same position)", available: true },
      { value: "replace", label: "Replace clip", available: true },
      { value: "after", label: "After the original", available: true },
      { value: "export", label: "Export only (add to project, no clip)", available: true },
    ],
  },
});
server.planner = (mode, sec) => planPlacement(mode, { id: "t", name: "Test Clip", start: 8, end: 16 }, [{ id: "n", name: "Next Clip", start: 18, end: 22 }], secondsToBeats(sec, 120));
console.log(await server.start());
