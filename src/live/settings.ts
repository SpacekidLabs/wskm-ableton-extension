import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { StageSpec } from "../engine/pipeline.ts";

export interface Preset {
  name: string;
  chain: StageSpec[];
}

export interface HistoryEntry {
  at: string;
  clipName: string;
  chain: StageSpec[];
  placement: string;
  outputPath?: string;
}

export interface Settings {
  /** Absolute path to CDP's `_cdprogs` directory; empty = auto-detect. */
  cdpPath: string;
  favorites: string[];
  recents: string[];
  presets: Preset[];
  history: HistoryEntry[];
  lastPlacement: string;
}

const DEFAULTS: Settings = { cdpPath: "", favorites: [], recents: [], presets: [], history: [], lastPlacement: "newTrack" };

/** JSON settings in the extension's storageDirectory (persists across Live sessions). */
export class SettingsStore {
  readonly #file: string;
  #cache: Settings | null = null;

  constructor(storageDirectory: string) {
    this.#file = join(storageDirectory, "settings.json");
  }

  async load(): Promise<Settings> {
    if (this.#cache) return this.#cache;
    try {
      const raw = JSON.parse(await readFile(this.#file, "utf8")) as Partial<Settings>;
      this.#cache = sanitize({ ...DEFAULTS, ...raw });
    } catch {
      this.#cache = { ...DEFAULTS };
    }
    return this.#cache;
  }

  async update(patch: Partial<Settings>): Promise<Settings> {
    const next = sanitize({ ...(await this.load()), ...patch });
    await mkdir(join(this.#file, ".."), { recursive: true });
    const tmp = `${this.#file}.tmp`;
    await writeFile(tmp, JSON.stringify(next, null, 2), "utf8");
    await rename(tmp, this.#file);
    this.#cache = next;
    return next;
  }
}

function sanitize(s: Settings): Settings {
  const strs = (a: unknown, max: number) => (Array.isArray(a) ? a.filter((x): x is string => typeof x === "string").slice(0, max) : []);
  return {
    cdpPath: typeof s.cdpPath === "string" ? s.cdpPath : "",
    favorites: strs(s.favorites, 200),
    recents: strs(s.recents, 20),
    presets: Array.isArray(s.presets) ? s.presets.slice(0, 500) : [],
    history: Array.isArray(s.history) ? s.history.slice(0, 200) : [],
    lastPlacement: typeof s.lastPlacement === "string" ? s.lastPlacement : "newTrack",
  };
}
