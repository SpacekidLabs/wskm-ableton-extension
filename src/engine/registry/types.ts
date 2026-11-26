/**
 * Processor registry schema. Definitions are pure data (processors.json) so
 * the UI, validation, argument generation and docs are all generated from
 * one source, and so definitions can be extracted/compared against
 * `cdparams` (see scripts/extract-cdparams.ts).
 */

export type ParamType = "int" | "float" | "bool" | "enum" | "file" | "breakpoint";

/** How a parameter appears on the CDP command line. */
export type CliForm =
  /** Positional, in declaration order, after the output file(s). */
  | { kind: "positional" }
  /** Attached flag value, e.g. `-l0.5` (CDP style: no space). */
  | { kind: "flag"; flag: string }
  /** Boolean switch present only when true, e.g. `-s`. */
  | { kind: "switch"; flag: string };

/** Range limits that depend on the input file, as cdparams computes them. */
export type DynamicLimit = "nyquist" | "durationSec" | "analysisWindows";

export interface ParamDef {
  id: string;
  label: string;
  type: ParamType;
  cli: CliForm;
  description: string;
  unit?: string;
  default: number | boolean | string;
  /** Hard limits enforced by CDP. */
  min?: number;
  max?: number;
  /** Replace min/max with a value derived from the input (CDP does the same). */
  minFrom?: DynamicLimit;
  maxFrom?: DynamicLimit;
  /** Suggested UI range (cdparams "display" range). */
  displayMin?: number;
  displayMax?: number;
  scale?: "linear" | "log";
  /** For type "enum". */
  options?: { value: string; label: string }[];
  /**
   * For numeric params: whether CDP accepts a breakpoint file (time-varying
   * value) in place of a constant. UI exposes an envelope editor when true.
   */
  timeVarying?: boolean;
  /** Only meaningful/sent when another param has a given value. */
  visibleWhen?: { param: string; equals: number | boolean | string };
  /** Must be a power of two (e.g. pvoc points). */
  powerOfTwo?: boolean;
}

export type VerificationStatus =
  /** Invoked against real CDP binaries with automated tests in this repo. */
  | "verified-cli"
  /** Additionally exercised inside Live end-to-end (manual test log). */
  | "verified-live"
  /** Extracted from cdparams/docs, never executed. Hidden by default. */
  | "extracted";

export interface ProcessorDef {
  id: string;
  name: string;
  category: string;
  description: string;
  /** Executable basename inside the CDP programs directory (no path, no extension). */
  program: string;
  subcommand?: string;
  /** CDP mode number (1-based, as on the command line). Omit for modeless processes. */
  mode?: number;
  /** CDP internal process number (processno.h) used for cdparams queries. */
  cdpProcess?: number;
  /** "spectral" processors take/produce .ana files; the pipeline wraps them in pvoc anal/synth. */
  domain: "time" | "spectral";
  input: {
    /** "mono": stereo/multichannel input is split, processed per channel, then re-interleaved. */
    channels: "any" | "mono";
  };
  output: {
    /** "variable": output duration can differ from input (placement must handle it). */
    length: "same" | "variable";
  };
  params: ParamDef[];
  /** Whether identical input + params give bit-identical audio. */
  deterministic: boolean;
  docs: string;
  /** Platform keys where the processor is known to run (darwin-x64, darwin-arm64-rosetta, win32-x64, linux-x64). */
  platforms: string[];
  verification: {
    status: VerificationStatus;
    cdpVersion?: string;
    date?: string;
    notes?: string;
  };
}

export type ParamValue = number | boolean | string | BreakpointEnvelope;

/** Time-varying value: [timeSeconds, value] pairs, times ascending from 0. */
export interface BreakpointEnvelope {
  points: [number, number][];
}

export type ParamValues = Record<string, ParamValue>;

/** Facts about the actual input, used for dynamic limits. */
export interface InputContext {
  sampleRate: number;
  channels: number;
  durationSec: number;
  /** Number of analysis windows (spectral only), if known. */
  analysisWindows?: number;
}
