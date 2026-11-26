/**
 * In-memory stand-in for @ableton-extensions/sdk used ONLY by host-level tests.
 * It models just enough of the arrangement (tracks, clips, positions in beats)
 * to exercise the extension's control flow. It says nothing about how Live
 * behaves — those questions are answered by the capability probe in Live.
 */
let nextId = 1;

export class DataModelObject {
  handle: { id: number };
  parent: DataModelObject | null = null;
  constructor() {
    this.handle = { id: nextId++ };
  }
}

export class Clip extends DataModelObject {
  name = "";
  startTime = 0;
  endTime = 0;
  startMarker = 0;
  endMarker = 0;
  looping = false;
  loopStart = 0;
  loopEnd = 0;
  color = 0;
  muted = false;
  get duration() {
    return this.endTime - this.startTime;
  }
}

export class AudioClip extends Clip {
  filePath = "";
  warping = false;
  warpMode = 0;
  warpMarkers: unknown[] = [];
}

export class Track extends DataModelObject {
  name = "";
  arrangementClips: Clip[] = [];
  clipSlots: unknown[] = [];
  takeLanes: unknown[] = [];
  async deleteClip(c: Clip) {
    this.arrangementClips = this.arrangementClips.filter((x) => x !== c);
  }
  async clearClipsInRange(s: number, e: number) {
    this.arrangementClips = this.arrangementClips.filter((c) => c.endTime <= s || c.startTime >= e);
  }
}

export class AudioTrack extends Track {
  /** Test hook: seconds of audio for a given path (set by the test). */
  static lengthOf: (path: string) => number = () => 1;
  static tempo = 120;
  async createAudioClip(args: { filePath: string; startTime: number; isWarped?: boolean; duration?: number }) {
    const c = new AudioClip();
    c.filePath = args.filePath;
    c.startTime = args.startTime;
    c.endTime = args.startTime + (AudioTrack.lengthOf(args.filePath) * AudioTrack.tempo) / 60;
    c.warping = !!args.isWarped;
    c.parent = this;
    this.arrangementClips.push(c);
    this.arrangementClips.sort((a, b) => a.startTime - b.startTime);
    return c;
  }
}

export class MidiTrack extends Track {}

export function initialize(activation: { ctx: unknown }, _v: string) {
  return activation.ctx;
}
