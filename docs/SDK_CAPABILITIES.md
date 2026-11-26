# Ableton Extensions SDK — capability audit

Status date: 2026-11-26. SDK API version `1.0.0` (package `@ableton-extensions/sdk` `1.0.0-beta.0`).
Machine audited: macOS 26 (Darwin 25.0), Apple silicon, **Live 13.0b26 (beta)** and Live 12.4.6 (release).

> This is about the **Extensions SDK** (JavaScript/TypeScript, runs in Live's
> Node-based *ExtensionHost*). It is **not** the Max for Live Live Object Model,
> and nothing here uses Max, VST/AU/CLAP, private APIs or memory injection.

## 1. Sources and how much to trust them

| # | Source | What it is | Access |
|---|--------|-----------|--------|
| S1 | https://ableton.github.io/extensions-sdk/ | Landing page only. SDK zip + docs are **behind the Ableton beta program (Centercode login)**. | Public page; SDK gated |
| S2 | https://www.ableton.com/en/live/extensions/ | Marketing page + FAQ + downloadable example extensions | Public |
| S3 | Official example `.ablx` files from S2 (Beat Buddy 1.0.0, Photo MIDI 0.0.1, Vivarium 0.0.1, Notation 1.0.0, RNMR 1.0.0) | Each bundles the **unminified SDK runtime** (`node_modules/@ableton/extensions-sdk/dist/index.mjs`) including its JSDoc comments | Public downloads from `cdn-resources.ableton.com` |
| S4 | `github.com/olilarkin/paulstretch-for-live` (linked from S2) | Third-party audio-processing extension: render → process → import → create clip | Public, GPL-2.0 |
| S5 | `github.com/bencodec/BBenCut` (linked from S2) | Third-party audio-clip slicer: reads clip/loop markers, creates many clips | Public |
| S6 | `/Applications/Ableton Live 13 Beta.app/Contents/Helpers/ExtensionHost/` | The host: a Node **v24.22.1** binary + `ExtensionHostNodeModule.node` | Local |
| S7 | Strings in the Live 13 beta executable | Launch flags for the host process | Local |

**The official SDK tarball, its `.d.ts` files and its documentation were not
available to this audit** (S1 requires a beta-program login). Everything marked
"Documented" below is documented by **Ableton's own JSDoc inside the SDK
runtime shipped in Ableton's published examples (S3)** — the same text the
official docs are generated from, but possibly an older beta than the current
download. `types/ableton-extensions-sdk.d.ts` in this repo mirrors exactly that
surface; once the real SDK is vendored, `tsc` will flag any drift.

Classification legend:

- **Documented** — present in the SDK runtime with Ableton's JSDoc (S3).
- **Used in the wild** — used by a published extension (S4/S5) — strong evidence it works, not proof.
- **Verified (outside Live)** — reproduced on this machine using Live's own host binary (S6) and the flags in S7, but not yet inside a running Live.
- **Verified (in Live)** — reproduced inside Live 13.0b26 by the capability probe on 2026-11-26 (see §6).
- **Unsupported** — no API exists in the SDK surface.
- **Unknown** — needs a test inside Live (the capability probe covers it).

## 2. Capability matrix

| Capability | Classification | API / evidence | Notes for this project |
|---|---|---|---|
| Context-menu command on an audio clip | **Documented** + used | `ui.registerContextMenuAction("AudioClip", title, commandId)`; command receives the clip's `Handle` (S3 Beat Buddy `feedClip(clipHandle)`) | Primary entry point. Scopes seen: `AudioClip`, `MidiClip`, `AudioTrack`, `MidiTrack`, `AudioTrack.ArrangementSelection`, `MidiTrack.ArrangementSelection`, `ClipSlotSelection`, `Scene`. |
| Context menu on an arrangement time selection | **Documented** + used | scope `"AudioTrack.ArrangementSelection"`, arg `{ selected_lanes: Handle[], time_selection_start, time_selection_end }` (beats) (S4, S5) | Secondary entry point ("process selection"). |
| Access to the selected arrangement audio clip | **Verified (in Live)** | The command receives one `Handle` (`{id: <bigint>}`); found by scanning `song.tracks[i].arrangementClips`. `clip.parent` is the `AudioTrack`. | Handle ids are BigInts: compare `handle.id` values directly, never via `JSON.stringify`. |
| Multiple selected clips | **Unknown** | No multi-clip scope found. `AudioClip` command appears to get one handle; `ArrangementSelection` gives lanes + one time range | Batch processing must iterate clips inside a selection range, or wait for an API. Probe logs the raw command args. |
| Original audio file path | **Verified (in Live)** | `AudioClip.filePath` returns the absolute source path | Reading it from the extension fails with `ERR_ACCESS_DENIED` (`FileSystemRead`) — as expected. |
| Raw sample data | **Unsupported** (no API) | — | Use `renderPreFxAudio` instead. |
| Clip start/end on the timeline | **Documented** | `Clip.startTime`, `endTime`, `duration` (beats) | |
| Source offsets / markers | **Verified (in Live)** for warped clips | `startMarker`, `endMarker`, `loopStart`, `loopEnd`, `looping` — **beats** for a warped clip (0/8/0/8 on an 8-beat loop) | Units for *unwarped* clips still **Unknown**. |
| Warp markers / warp mode | **Verified (in Live)** (read) | `warpMarkers`: `[{sampleTime: <seconds>, beatTime: <beats>}, …]`; `warpMode` is a number (0 seen) | Not needed when rendering "as heard". |
| Tempo | **Documented** | `Song.tempo` (get/set) | No tempo-map API → beats↔seconds assumes constant tempo. |
| Clip gain, pitch (transpose), fades, envelopes | **Unsupported** (no getters) | — | All are included in the *rendered* audio, so not needed for the default mode. Cannot be copied to a new clip. |
| Audio rendering | **Verified (in Live)** | `resources.renderPreFxAudio(track, startBeat, endBeat): Promise<wavPath>` — "Renders the pre-effects audio of a track in the arrangement between two beat positions. Returns a path to a WAV file written to the extension's temp directory." | Gives the clip **as heard before track devices** (warp, clip gain/transpose/fades included; mixer/devices excluded). In Live 13.0b26: **24-bit integer PCM WAV**, stereo, at the Set sample rate (48 kHz here), chunks `JUNK, fmt, data`, written under `$TMPDIR/Ableton Extensions/AudioRender-…/`. Length matched `beats × 60 / tempo` to 10 µs for a warped 8-beat clip. BBenCut comment: the host can render protected factory content the extension cannot read. |
| Consolidation | **Unsupported** (no API) | — | `renderPreFxAudio` is the equivalent for our purposes. |
| Audio file import into the project | **Verified (in Live)** | `resources.importIntoProject(path): Promise<projectPath>` — "Copies a file into the Live project folder so that Live manages it." | Paulstretch notes it **rejects with `undefined` for macOS symlinked `/tmp` paths** and falls back. Works in an **unsaved Set**: the file goes to `~/Music/Ableton/Live Recordings/<date> Temp Project/Samples/Imported/`. The extension **cannot read** the returned path afterwards (`ERR_ACCESS_DENIED`). |
| Create audio clip (arrangement) | **Documented** + used | `AudioTrack.createAudioClip({filePath, startTime, duration?, isWarped?, loopSettings?})` | Length "capped at the sample's natural length for non-looping clips". |
| Replace / delete clips | **Documented** + used | `Track.deleteClip(clip)`, `Track.clearClipsInRange(start, end)` ("clips overlapping a boundary are truncated") | We use `deleteClip` for replace so neighbours are never truncated. |
| Create tracks | **Verified (in Live)** | `Song.createAudioTrack()` — inserted after the last *selected* track; `track.name = …` works | Exact position not controllable. |
| Take lanes | **Documented** | `Track.takeLanes`, `createTakeLane()`, `TakeLane.createAudioClip(...)` | Candidate for a non-destructive "new take lane" placement mode later. |
| Undo transactions | **Documented** (mechanism) / **Unknown** (grouping) | `context.withinTransaction(fn)`; every mutating SDK call already wraps itself in `dataModel.withinTransaction` | Whether several async operations inside one `withinTransaction` form **one undo step** is **Unknown** → manual test M-UNDO. |
| Custom interactive UI | **Documented** + used | `ui.showModalDialog(url, w, h): Promise<string>`; schemes `file:`, `data:`, `https:`, `http://localhost`; dialog returns via `postMessage({method:"close_and_send", params:[string]})` on `webkit.messageHandlers.live` (macOS) / `chrome.webview` (Windows) | Modal only (no dockable panel). Paulstretch: web view blocks ES modules/AudioWorklet from `file://`, so serve over loopback HTTP; no devtools → bridge logs to host. |
| Progress + cancellation UI | **Documented** | `ui.withinProgressDialog(text, {progress}, async (update, abortSignal) => …)` | Used for render/import steps. |
| Audio preview | **Used in the wild** (indirect) | No preview API. Paulstretch plays audio inside its web view (WebAudio/AudioWorklet over loopback HTTP) | We serve WAVs over the loopback server to an `<audio>` element. Whether WebKit's `<audio>` plays 32-bit float WAV in Live's web view is **Unknown** (fallback: decode in JS). |
| Local filesystem access | **Verified (in Live)**, restricted | Host runs Node with `--permission --allow-fs-read=… --allow-fs-write=…` (S7). Paulstretch: "Extension Host's FileSystemRead allow-list"; reading `\\?\` paths fails with `ERR_ACCESS_DENIED` | Exact allow-list in §6. Read: the host module, `~/Library/Application Support/Ableton/Extensions` (installed extensions), `…/Extensions Data` (storage), `$TMPDIR/Ableton Extensions` (temp + renders). Write: `Extensions Data` and `$TMPDIR/Ableton Extensions`. Nothing else — not the project folder, not samples. |
| Native executable invocation | **Verified (in Live)** — **decisive** | Live's binary contains the literal flag `--allow-child-process` next to `--permission`/`--allow-addons`/`--allow-fs-*` (S7). With Live's own Node 24 and those flags, `child_process.spawn` of a CDP binary **works**; without `--allow-child-process` it throws `ERR_ACCESS_DENIED`. No macOS seatbelt sandbox symbols in the host module. | Live 13.0b26 **does** pass `--allow-child-process`; `process.permission.has("child") === true`; `/bin/echo` and CDP (`cdparams`, `modify loudness`) ran inside Live. Architecture A confirmed. |
| Child processes' own file access | **Verified (outside Live)** | Node's permission model does not apply to non-Node children: CDP read/wrote files outside the allow-list | CDP can therefore read inputs anywhere — but the extension still uses the render, and writes only in its temp dir. |
| Communication with a local companion app | **Verified (outside Live)** + used | Node `http` server on `127.0.0.1` works in the host (Paulstretch). Outbound loopback requests from the host: **Unknown** but `net` is not a permission-model scope in Node 24 | Basis for Architecture B. |
| Asynchronous / long-running work | **Documented** | All SDK mutators return Promises; the host is a normal Node event loop | Jobs run as child processes; UI polls. |
| Persistent storage | **Documented** | `environment.storageDirectory` ("survive across Live sessions"), `environment.tempDirectory` ("may be cleaned up between sessions") | Settings/presets in storage; jobs in temp. |
| Device chain access | **Documented** | `Track.devices`, `insertDevice(name, index)` (built-in devices only) | Not used. |
| Editions | **Documented** (FAQ) | Live **Suite** only, 12.4.5 beta and later | Live 12.4.6 *release* on this machine has **no ExtensionHost**; Live 13.0b26 beta does. |

## 3. Runtime facts established on this machine

```text
ExtensionHost: /Applications/Ableton Live 13 Beta.app/Contents/Helpers/ExtensionHost/node
  node v24.22.1, universal (x86_64 + arm64), hardened-runtime entitlements:
  allow-jit, allow-unsigned-executable-memory, disable-library-validation, ...
Live 13.0b26 strings near the launcher code:
  --permission  --allow-addons  --allow-child-process  --allow-fs-read=  --allow-fs-write=
  "const addon = require('{}'); addon.initialize({})"
  TSandboxedExtensionHostProcess / TExtensionHostUnsandboxedProcess
```

Reproduction (run from any directory; prints the result of a spawn and a read outside the allow-list):

```bash
N="/Applications/Ableton Live 13 Beta.app/Contents/Helpers/ExtensionHost/node"
"$N" --permission --allow-child-process --allow-fs-read="$PWD" -e '
const r = require("child_process").spawnSync(process.env.HOME + "/Documents/cdpr8/_cdp/_cdprogs/cdparams", ["--version"], {encoding:"utf8"});
console.log("spawn:", r.error ? r.error.code : r.stdout.trim());
try { require("fs").readFileSync("/etc/hosts"); console.log("read: ok") } catch (e) { console.log("read:", e.code) }'
# → spawn: 8.0.0     read: ERR_ACCESS_DENIED
```

Without `--allow-child-process` the spawn line throws `ERR_ACCESS_DENIED`.
Whether Live passes the flag in its *sandboxed* mode, only in Developer Mode,
or never, cannot be determined statically → **probe**.

## 4. Minimal reproducible tests inside Live (capability probe)

`probes/capability-probe/` is a ~250-line extension that records every
unknown above into `<storageDirectory>/probe-report.json` and shows a table.
Build and install:

```bash
npm run build:probe && npm run package:probe   # → CDP-Capability-Probe-0.1.0.ablx
```

Live 13 beta → Settings → Extensions → install the `.ablx` (or Developer Mode +
`extensions-cli run`). In a **scratch Set**, right-click an arrangement audio
clip → *CDP Probe: test this clip*.

| Probe step | Answers |
|---|---|
| `command arguments` | What the `AudioClip` command receives; single vs multiple selection (select 2 clips first) |
| `environment.execArgv`, `permission.*` | Exact host flags; child-process and fs allow-lists |
| `locate clip`, `parent object of clip` | Handle resolution; `Clip.parent` type |
| `clip properties` | Marker units, warp marker shape, file path |
| `fs.read original source file` | Expected `ERR_ACCESS_DENIED` |
| `spawn /bin/echo`, `locate CDP` | **Architecture A go/no-go** |
| `renderPreFxAudio`, `rendered WAV format` | Sample format, rate, channels; duration vs `beats × 60 / tempo` |
| `run CDP …`, `validate CDP output` | Real CDP inside the host |
| `importIntoProject` | Works for saved and unsaved Sets? Returned path |
| `createAudioTrack`, `createAudioClip(unwarped)` | Placement and resulting clip length |

Then press **Undo** once and note whether the track *and* clip disappear
together (undo grouping), and save/close/reopen the Set to check for missing
media. Record results in `docs/MANUAL_TESTS.md`.

## 5. Summary

- Everything the workflow needs has an API **except**: multi-clip selection,
  clip-gain/pitch/fade getters, a tempo map, and a native audio preview. None
  blocks Milestone 1; rendering "as heard" removes the need for most of them.
- The decisive question — whether Live passes `--allow-child-process` to the
  extension host — is **answered yes** for Live 13.0b26 (§6).

## 6. In-Live probe results (Live 13.0b26, macOS arm64, 2026-11-26)

Host command line as observed by the probe (`process.execArgv`):

```text
--permission --allow-addons --allow-child-process
--allow-fs-read=…/Ableton Live 13 Beta.app/Contents/Helpers/ExtensionHost/ExtensionHostNodeModule.node
--allow-fs-read=~/Library/Application Support/Ableton/Extensions
--allow-fs-read=~/Library/Application Support/Ableton/Extensions Data
--allow-fs-read=$TMPDIR/Ableton Extensions
--allow-fs-write=~/Library/Application Support/Ableton/Extensions Data
--allow-fs-write=$TMPDIR/Ableton Extensions
```

- `storageDirectory` = `…/Extensions Data/<author-slug>.<name-slug>`; `tempDirectory` = `$TMPDIR/Ableton Extensions/<author-slug>.<name-slug>`; extension code lives in `…/Extensions/<slug>/dist`. Log: `~/Library/Preferences/Ableton/Live 13.0b26/ExtensionHost.txt`.
- `process.permission.has("child")` → `true`; `worker` → `false`.
- CDP located by execution (no read access to its folder needed); `modify loudness 2 … -6` on the render: 212 ms, output valid, peak −6.02 dB as expected.
- **Probe v1 bug** (fixed in v2): the step labelled `createAudioClip … ✘ ERR_ACCESS_DENIED` failed on the probe's *own* read of the imported file after the clip call, not inside `createAudioClip`. The production extension never reads imported or source files (audited: every read is in the render folder, its temp/storage folders, or its install folder).

Consequences:
1. **Architecture A is confirmed.** No companion service.
2. Renders are **24-bit integer**, and CDP writes output in its input's sample type, so results above 0 dBFS would clip. **Decided and implemented**: each job converts the render to 32-bit float first (exact for ≤24-bit), so processed clips are 32-bit float WAVs (ARCHITECTURE.md B10).
3. **The host is not a full Node global environment.** In Live 13.0b26 the WHATWG `URL` global is missing (`ReferenceError: URL is not defined`, first M1-1 run). `Buffer`, `setTimeout` and `AbortController` were observed working. Host code therefore imports `URL`, `randomUUID` and timers from `node:` modules, and `test/host-globals.test.ts` fails on any unimported use of such globals.
4. Still open: undo grouping, unwarped marker units, multi-clip selection, `<audio>` playback in Live's web view, reopen-without-missing-media.
