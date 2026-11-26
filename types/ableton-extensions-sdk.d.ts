/**
 * Minimal type surface for `@ableton-extensions/sdk` (API version "1.0.0").
 *
 * WHY THIS FILE EXISTS
 * The official SDK tarball is distributed only through Ableton's beta program
 * (Centercode) and is not on npm. This file lets `tsc` type-check the project
 * without it. It declares ONLY members that were observed in the SDK runtime
 * bundled (unminified) inside Ableton's own published example extensions
 * (Beat Buddy 1.0.0, Photo MIDI, Vivarium, RNMR, Notation) — see
 * docs/SDK_CAPABILITIES.md for the evidence of every member.
 *
 * When the real SDK is vendored (vendor/ableton-extensions-sdk-*.tgz), delete
 * the `paths` entry in tsconfig.json so the official .d.ts files are used and
 * any drift between this file and the real API becomes a type error.
 */

export interface Handle {
  readonly id: number | string;
}

export interface ActivationContext {
  /** @internal provided by Live's ExtensionHostNodeModule */
  initializeExtensionHost(opts: { apiVersion: string }): unknown;
}

export declare class DataModelObject {
  readonly handle: Handle;
  /** Canonical parent in Live's object hierarchy, or null. */
  readonly parent: DataModelObject | null;
}

export interface LoopSettings {
  looping: boolean;
  startMarker: number;
  endMarker: number;
  loopStart: number;
  loopEnd: number;
}

export interface WarpMarker {
  // Shape not documented in the runtime; treat as opaque until verified in Live.
  [key: string]: unknown;
}

export declare class Clip extends DataModelObject {
  name: string;
  readonly startTime: number;
  readonly endTime: number;
  readonly duration: number;
  readonly startMarker: number;
  readonly endMarker: number;
  looping: boolean;
  readonly loopStart: number;
  readonly loopEnd: number;
  color: number;
  muted: boolean;
}

export declare class AudioClip extends Clip {
  readonly filePath: string;
  warping: boolean;
  warpMode: unknown;
  readonly warpMarkers: WarpMarker[];
}

export declare class MidiClip extends Clip {
  notes: unknown[];
}

export interface CreateAudioClipArgs {
  filePath: string;
  startTime: number;
  duration?: number;
  isWarped?: boolean;
  loopSettings?: LoopSettings;
}

export declare class ClipSlot extends DataModelObject {
  readonly clip: Clip | null;
  deleteClip(): Promise<void>;
  createAudioClip(args: Omit<CreateAudioClipArgs, "startTime" | "duration">): Promise<AudioClip>;
}

export declare class TakeLane extends DataModelObject {
  readonly clips: Clip[];
  name: string;
  createAudioClip(args: CreateAudioClipArgs): Promise<AudioClip>;
}

export declare class Track<V extends string = "1.0.0"> extends DataModelObject {
  name: string;
  mute: boolean;
  solo: boolean;
  arm: boolean;
  readonly clipSlots: ClipSlot[];
  readonly takeLanes: TakeLane[];
  readonly arrangementClips: Clip[];
  readonly groupTrack: Track | null;
  deleteClip(clip: Clip): Promise<void>;
  /** Clips overlapping a boundary are truncated to the range edge. */
  clearClipsInRange(startTime: number, endTime: number): Promise<void>;
  createTakeLane(): Promise<TakeLane>;
  /** phantom to keep the generic parameter used */
  readonly __apiVersion?: V;
}

export declare class AudioTrack<V extends string = "1.0.0"> extends Track<V> {
  createAudioClip(args: CreateAudioClipArgs): Promise<AudioClip>;
}

export declare class MidiTrack<V extends string = "1.0.0"> extends Track<V> {}

export declare class Song extends DataModelObject {
  readonly tracks: Track[];
  readonly returnTracks: Track[];
  tempo: number;
  /** Inserted after the last selected track, or appended if none is selected. */
  createAudioTrack(): Promise<AudioTrack>;
  deleteTrack(track: Track): Promise<void>;
}

export declare class Application extends DataModelObject {
  readonly song: Song;
}

export interface ArrangementSelection {
  selected_lanes: Handle[];
  time_selection_start: number;
  time_selection_end: number;
}

export type ContextMenuScope =
  | "AudioClip"
  | "MidiClip"
  | "AudioTrack"
  | "MidiTrack"
  | "AudioTrack.ArrangementSelection"
  | "MidiTrack.ArrangementSelection"
  | "ClipSlot"
  | "ClipSlotSelection"
  | "Scene";

export type ProgressUpdate = (text: string, progress?: number) => Promise<void>;

export interface ExtensionContext {
  readonly application: Application;
  readonly commands: {
    registerCommand(commandId: string, callback: (...args: unknown[]) => unknown): void;
    executeCommand(commandId: string, ...args: unknown[]): void;
  };
  readonly environment: {
    readonly storageDirectory: string;
    readonly tempDirectory: string;
    readonly language: string;
  };
  readonly resources: {
    /** Renders pre-FX track audio between two beat positions; returns a WAV path in tempDirectory. */
    renderPreFxAudio(track: Track, startTime: number, endTime: number): Promise<string>;
    /** Copies a file into the Live project folder; returns the managed copy's path. */
    importIntoProject(filePath: string): Promise<string>;
  };
  readonly ui: {
    registerContextMenuAction(
      scope: ContextMenuScope,
      title: string,
      commandId: string,
    ): Promise<() => Promise<void>>;
    /** Supported schemes: file:, data:, https:, http://localhost. Resolves with the close_and_send string. */
    showModalDialog(url: string, width: number, height: number): Promise<string>;
    withinProgressDialog<T>(
      text: string,
      options: { progress?: number },
      callback: (update: ProgressUpdate, signal: AbortSignal) => Promise<T>,
    ): Promise<T>;
  };
  getObjectFromHandle<T extends DataModelObject>(
    handle: Handle,
    type: abstract new (...args: never[]) => T,
  ): T;
  withinTransaction<T>(fn: () => T): T;
}

export declare function initialize(activation: ActivationContext, apiVersion: "1.0.0"): ExtensionContext;
