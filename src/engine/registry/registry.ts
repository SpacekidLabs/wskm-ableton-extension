import type {
  BreakpointEnvelope,
  InputContext,
  ParamDef,
  ParamValue,
  ParamValues,
  ProcessorDef,
} from "./types.ts";
import data from "./processors.json" with { type: "json" };
import generated from "./generated.json" with { type: "json" };

const ID_RE = /^[a-z0-9]+(\.[a-z0-9]+)+$/;
const PROGRAM_RE = /^[a-z0-9_]+$/;
const FLAG_RE = /^-[a-zA-Z]$/;
const PARAM_TYPES = new Set(["int", "float", "bool", "enum", "file", "breakpoint"]);

/** Structural checks for one definition. Returns human-readable problems. */
export function checkProcessorDef(def: ProcessorDef): string[] {
  const p: string[] = [];
  const where = `processor ${def.id ?? "<no id>"}`;
  if (!ID_RE.test(def.id ?? "")) p.push(`${where}: id must be dotted lowercase`);
  if (!def.name) p.push(`${where}: missing name`);
  if (!def.category) p.push(`${where}: missing category`);
  // The program name is joined onto the CDP directory: it must never contain a path.
  if (!PROGRAM_RE.test(def.program ?? "")) p.push(`${where}: program must be a bare executable name`);
  if (def.subcommand !== undefined && !PROGRAM_RE.test(def.subcommand)) p.push(`${where}: invalid subcommand`);
  if (def.mode !== undefined && (!Number.isInteger(def.mode) || def.mode < 1)) p.push(`${where}: mode must be a positive integer`);
  if (def.domain !== "time" && def.domain !== "spectral") p.push(`${where}: domain must be time|spectral`);
  if (def.domain === "spectral" && def.input?.channels !== "mono") p.push(`${where}: spectral processors operate on mono analysis files`);
  if (!["any", "mono", "stereo"].includes(def.input?.channels)) p.push(`${where}: input.channels must be any|mono|stereo`);
  if (!["same", "variable"].includes(def.output?.length)) p.push(`${where}: output.length must be same|variable`);
  if (!def.verification?.status) p.push(`${where}: missing verification status`);
  const ids = new Set<string>();
  let sawFlag = false;
  for (const prm of def.params ?? []) {
    const w = `${where} param ${prm.id}`;
    if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(prm.id ?? "")) p.push(`${w}: invalid id`);
    if (ids.has(prm.id)) p.push(`${w}: duplicate id`);
    ids.add(prm.id);
    if (!PARAM_TYPES.has(prm.type)) p.push(`${w}: unknown type ${prm.type}`);
    if (prm.cli.kind !== "positional" && !FLAG_RE.test(prm.cli.flag)) p.push(`${w}: flag must look like -x`);
    if (prm.cli.kind === "positional" && sawFlag) p.push(`${w}: positional params must precede flags`);
    if (prm.cli.kind !== "positional") sawFlag = true;
    if (prm.cli.kind === "switch" && prm.type !== "bool") p.push(`${w}: switches must be bool`);
    if (prm.type === "bool" && prm.cli.kind !== "switch") p.push(`${w}: bool params must be switches`);
    if (prm.type === "int" || prm.type === "float" || prm.type === "breakpoint") {
      if (typeof prm.default !== "number") p.push(`${w}: numeric default required`);
      if (prm.min !== undefined && prm.max !== undefined && prm.min > prm.max) p.push(`${w}: min > max`);
      if (typeof prm.default === "number" && prm.min !== undefined && prm.default < prm.min) p.push(`${w}: default < min`);
      if (typeof prm.default === "number" && prm.max !== undefined && prm.default > prm.max) p.push(`${w}: default > max`);
    }
    if (prm.type === "enum" && !(prm.options ?? []).some((o) => o.value === prm.default)) p.push(`${w}: enum default not among options`);
    if (prm.visibleWhen && !(def.params ?? []).some((q) => q.id === prm.visibleWhen!.param)) p.push(`${w}: visibleWhen refers to unknown param`);
  }
  return p;
}

export class Registry {
  readonly processors: ReadonlyMap<string, ProcessorDef>;

  constructor(defs: ProcessorDef[]) {
    const problems = defs.flatMap(checkProcessorDef);
    const seen = new Set<string>();
    for (const d of defs) {
      if (seen.has(d.id)) problems.push(`duplicate processor id ${d.id}`);
      seen.add(d.id);
    }
    if (problems.length) throw new Error(`invalid processor registry:\n  ${problems.join("\n  ")}`);
    this.processors = new Map(defs.map((d) => [d.id, d]));
  }

  get(id: string): ProcessorDef {
    const d = this.processors.get(id);
    if (!d) throw new Error(`unknown processor: ${id}`);
    return d;
  }

  list(opts: { includeUnverified?: boolean } = {}): ProcessorDef[] {
    return [...this.processors.values()].filter((d) => opts.includeUnverified || d.verification.status !== "extracted");
  }

  /** Programs a processor needs, including pipeline helpers. */
  requiredPrograms(def: ProcessorDef, inputChannels: number): string[] {
    const s = new Set([def.program]);
    if (def.domain === "spectral" || def.io?.in === "analysis" || def.io?.out === "analysis") s.add("pvoc");
    if (def.input.channels === "stereo" && inputChannels === 1) s.add("housekeep");
    if (def.input.channels === "mono" && inputChannels > 1) {
      s.add("housekeep");
      if (!def.output.channels) s.add("submix");
    }
    return [...s];
  }
}

export function builtinCuratedDefs(): ProcessorDef[] {
  return (data as { processors: ProcessorDef[] }).processors;
}

export function builtinGeneratedDefs(): ProcessorDef[] {
  return (generated as unknown as { processors: ProcessorDef[] }).processors;
}

let builtin: Registry | null = null;
/** Curated (verified) definitions plus the generated, smoke-tested library. Curated ids win. */
export function builtinRegistry(): Registry {
  if (!builtin) {
    const curated = builtinCuratedDefs();
    const ids = new Set(curated.map((d) => d.id));
    builtin = new Registry([...curated, ...builtinGeneratedDefs().filter((d) => !ids.has(d.id))]);
  }
  return builtin;
}

// ---------------------------------------------------------------- values

export function defaultValues(def: ProcessorDef): ParamValues {
  return Object.fromEntries(def.params.map((p) => [p.id, p.default]));
}

export function effectiveRange(prm: ParamDef, ctx?: InputContext): { min?: number; max?: number } {
  const dyn = (k: ParamDef["maxFrom"]): number | undefined => {
    if (!ctx || !k) return undefined;
    if (k === "nyquist") return ctx.sampleRate / 2;
    if (k === "durationSec") return ctx.durationSec;
    if (k === "analysisWindows") return ctx.analysisWindows;
    return undefined;
  };
  return { min: dyn(prm.minFrom) ?? prm.min, max: dyn(prm.maxFrom) ?? prm.max };
}

function isEnvelope(v: unknown): v is BreakpointEnvelope {
  return typeof v === "object" && v !== null && Array.isArray((v as BreakpointEnvelope).points);
}

function isVisible(prm: ParamDef, values: ParamValues): boolean {
  if (!prm.visibleWhen) return true;
  return values[prm.visibleWhen.param] === prm.visibleWhen.equals;
}

export interface ValidationIssue {
  param?: string;
  message: string;
}

/**
 * Validates user values against a definition. Unknown keys are rejected so a
 * crafted request cannot smuggle extra arguments. Missing values fall back to
 * defaults in `resolveValues`.
 */
export function validateValues(def: ProcessorDef, values: ParamValues, ctx?: InputContext): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const known = new Set(def.params.map((p) => p.id));
  for (const k of Object.keys(values)) {
    if (!known.has(k)) issues.push({ param: k, message: `unknown parameter "${k}"` });
  }
  for (const prm of def.params) {
    const v = values[prm.id];
    if (v === undefined) continue;
    const { min, max } = effectiveRange(prm, ctx);
    const checkNum = (n: number, label: string) => {
      if (typeof n !== "number" || !Number.isFinite(n)) return issues.push({ param: prm.id, message: `${label} must be a finite number` });
      if (prm.type === "int" && !Number.isInteger(n)) issues.push({ param: prm.id, message: `${label} must be an integer` });
      if (min !== undefined && n < min) issues.push({ param: prm.id, message: `${label} ${n} is below minimum ${min}` });
      if (max !== undefined && n > max) issues.push({ param: prm.id, message: `${label} ${n} is above maximum ${max}` });
      if (prm.powerOfTwo && (n <= 0 || (n & (n - 1)) !== 0)) issues.push({ param: prm.id, message: `${label} must be a power of two` });
      return 0;
    };
    switch (prm.type) {
      case "bool":
        if (typeof v !== "boolean") issues.push({ param: prm.id, message: "must be true/false" });
        break;
      case "enum":
        if (typeof v !== "string" || !(prm.options ?? []).some((o) => o.value === v)) issues.push({ param: prm.id, message: "not one of the allowed options" });
        break;
      case "file":
        // File params are resolved by the host to job-local copies; only opaque ids are accepted here.
        if (typeof v !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(v)) issues.push({ param: prm.id, message: "invalid file reference" });
        break;
      case "int":
      case "float":
      case "breakpoint":
        if (isEnvelope(v)) {
          if (!prm.timeVarying && prm.type !== "breakpoint") {
            issues.push({ param: prm.id, message: "does not accept an envelope" });
            break;
          }
          if (v.points.length < 1 || v.points.length > 10000) {
            issues.push({ param: prm.id, message: "envelope needs 1–10000 points" });
            break;
          }
          let prevT = -Infinity;
          v.points.forEach((pt, i) => {
            if (!Array.isArray(pt) || pt.length !== 2) return issues.push({ param: prm.id, message: `point ${i} malformed` });
            const [t, y] = pt;
            if (!Number.isFinite(t) || t < 0) issues.push({ param: prm.id, message: `point ${i}: time must be ≥ 0` });
            if (i === 0 && t !== 0) issues.push({ param: prm.id, message: "first point must be at time 0" });
            if (t <= prevT) issues.push({ param: prm.id, message: `point ${i}: times must increase` });
            prevT = t;
            checkNum(y, `point ${i} value`);
            return 0;
          });
        } else if (typeof v === "number") {
          checkNum(v, "value");
        } else {
          issues.push({ param: prm.id, message: "must be a number or an envelope" });
        }
        break;
    }
  }
  return issues;
}

export function resolveValues(def: ProcessorDef, values: ParamValues): ParamValues {
  return { ...defaultValues(def), ...values };
}

/** Formats a number for CDP: plain decimal, no exponent, no locale. */
export function formatNumber(n: number): string {
  if (Number.isInteger(n)) return String(n);
  const s = n.toFixed(10).replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}

export function breakpointFileText(env: BreakpointEnvelope): string {
  return env.points.map(([t, v]) => `${formatNumber(t)} ${formatNumber(v)}`).join("\n") + "\n";
}

export interface ArgIO {
  inputs: string[];
  outputs: string[];
  /** Writes a breakpoint file into the job directory and returns its path. */
  writeBreakpoint: (paramId: string, text: string) => string;
}

/**
 * Builds the argv (excluding the executable) for one CDP invocation:
 *   [subcommand] [mode] inputs... outputs... positional... flags...
 * Values must already be validated.
 */
export function buildArgs(def: ProcessorDef, values: ParamValues, io: ArgIO): string[] {
  const v = resolveValues(def, values);
  const argv: string[] = [];
  if (def.subcommand) argv.push(def.subcommand);
  if (def.mode !== undefined) argv.push(String(def.mode));
  argv.push(...io.inputs, ...io.outputs);
  const flags: string[] = [];
  for (const prm of def.params) {
    if (!isVisible(prm, v)) continue;
    const val = v[prm.id];
    let token: string | null;
    if (prm.type === "bool") {
      token = val === true ? "" : null;
    } else if (isEnvelope(val)) {
      token = io.writeBreakpoint(prm.id, breakpointFileText(val));
    } else if (typeof val === "number") {
      token = formatNumber(val);
    } else {
      token = String(val);
    }
    if (prm.cli.kind === "positional") {
      if (token === null) throw new Error(`positional param ${prm.id} has no value`);
      argv.push(token);
    } else if (prm.cli.kind === "switch") {
      if (token !== null) flags.push(prm.cli.flag);
    } else if (token !== null) {
      flags.push(prm.cli.flag + token);
    }
  }
  for (const a of argv) {
    // Defence in depth: positional values must never be read as CDP flags.
    // (Negative numbers are legitimate values and start with "-<digit>".)
    if (/^-[a-zA-Z]/.test(a) && !io.inputs.includes(a) && !io.outputs.includes(a)) {
      throw new Error(`refusing argument that looks like a flag: ${a}`);
    }
  }
  return [...argv, ...flags];
}

export type { ParamValue };
