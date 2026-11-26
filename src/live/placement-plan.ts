/**
 * Pure placement planning (no SDK calls) so it can be unit-tested.
 * All positions are arrangement beats.
 */

export type PlacementMode = "replace" | "newTrack" | "after" | "export";

export interface Span {
  id: string;
  name?: string;
  start: number;
  end: number;
}

export interface PlacementPlan {
  ok: boolean;
  mode: PlacementMode;
  /** Where the new clip starts. */
  start: number;
  /** Estimated end (start + output length in beats). */
  end: number;
  /** Clips that would be overlapped; non-empty only when ok === false. */
  conflicts: Span[];
  reason?: string;
}

/** Seconds → beats at a constant tempo. Tempo automation is not accounted for. */
export function secondsToBeats(seconds: number, bpm: number): number {
  return (seconds * bpm) / 60;
}

/** Small safety margin so rounding in Live's own length computation can't touch a neighbour. */
export const EPSILON_BEATS = 1e-3;

/**
 * Decides where processed audio of `outBeats` length can go.
 *
 * Rules (never silently truncate, never overwrite neighbours):
 *  - replace: starts at target.start; the extended range must not touch any
 *    other clip on the same track. The target itself is removed only at commit.
 *  - after: starts at target.end; must not touch any other clip.
 *  - newTrack: always possible (new empty track), same start as target.
 *  - export: no arrangement change.
 */
export function planPlacement(mode: PlacementMode, target: Span, others: Span[], outBeats: number): PlacementPlan {
  if (!(outBeats > 0) || !Number.isFinite(outBeats)) {
    return { ok: false, mode, start: target.start, end: target.start, conflicts: [], reason: "processed audio has no length" };
  }
  const start = mode === "after" ? target.end : target.start;
  const end = start + outBeats;
  if (mode === "newTrack" || mode === "export") return { ok: true, mode, start, end, conflicts: [] };

  const conflicts = others.filter(
    (o) => o.id !== target.id && o.start < end + EPSILON_BEATS && o.end > start + EPSILON_BEATS,
  );
  if (conflicts.length) {
    const names = conflicts.map((c) => `"${c.name ?? c.id}" at beat ${c.start.toFixed(2)}`).join(", ");
    return {
      ok: false,
      mode,
      start,
      end,
      conflicts,
      reason: `The processed audio (${outBeats.toFixed(2)} beats) would overlap ${names}. Choose "New track" or "Export only", or make room first.`,
    };
  }
  return { ok: true, mode, start, end, conflicts: [] };
}
