# Architecture

## 1. Decision

**Architecture A — direct integration**: the extension (running in Live's
Node-based ExtensionHost) launches CDP executables itself through a small,
shell-free process layer. No companion app.

**Confirmed in Live 13.0b26** (capability probe, 2026-11-26): Live starts the
extension host with `--allow-child-process`, and CDP ran inside Live
(docs/SDK_CAPABILITIES.md §6). The engine stays SDK-free, so fallback B could
reuse it unchanged if a future Live version removes that flag.

### Why not the alternatives

| Option | Verdict |
|---|---|
| **A. Direct child processes** | Simplest; one process tree; cancellation = kill child; no IPC auth problem. Chosen. |
| **B. Local companion service** | Only if Live forbids child processes. The extension already runs a loopback HTTP server (Paulstretch does too), so the reverse direction is plausible. Would be the **same Node engine** (`src/engine/*`) behind a token-authenticated `127.0.0.1` API, started by the user (login item / launch agent). A Rust backend was evaluated and **rejected for now**: it would duplicate the engine, the engine's work is I/O and process supervision (no DSP — CDP does all DSP), and Node is already guaranteed present (Live ships it). Revisit only if a single self-contained installer becomes important. |
| C. WebAssembly CDP inside the extension | Violates "use the actual CDP executables"; large porting effort. Rejected. |
| Max for Live / plugins / private APIs | Excluded by requirements. |

## 2. Component map

```
Live (C++)
 └─ ExtensionHost (Node 24, --permission …)
     └─ src/extension.ts ───────────────── SDK calls only here
          │  context menu: "AudioClip", "AudioTrack.ArrangementSelection"
          │  renderPreFxAudio → importIntoProject → create/delete clips
          ├─ src/live/dialog-server.ts ─── 127.0.0.1:ephemeral, per-dialog token
          │     ⇅ HTTP (JSON + WAV)
          │   src/dialog/{index.html, app.js, style.css}  ← showModalDialog(url)
          ├─ src/live/placement-plan.ts ── pure: where may the result go?
          ├─ src/live/settings.ts ──────── favorites/recents/presets/history (storageDirectory)
          └─ src/engine/ ───────────────── no SDK dependency (testable in plain Node, reusable in B)
               cdp.ts       locate CDP by *executing* candidates; check programs
               registry/    processors.json + schema checks + validation + argv builder
               pipeline.ts  job dir, channel split/interleave, pvoc anal/synth, chains, cleanup
               runner.ts    spawn(argv, shell:false), progress, cancel (TERM→KILL), timeout
               wav.ts       header parse, validation (finite, rate, channels), data hash
               peaks.ts     waveform overview for the UI
```

## 3. Data flow of one operation

1. **Entry**: right-click an arrangement audio clip → `cdp.processClip(handle)`.
   The handle is resolved by scanning `song.tracks[*].arrangementClips`.
2. **Preconditions**: `process.permission.has("child")`; CDP located (configured
   path or known install locations; discovery executes `cdparams --version`
   because the extension may not `stat` outside its sandbox).
3. **Render** the clip *as heard before track devices*:
   `renderPreFxAudio(track, clip.startTime, clip.endTime)` → WAV in
   Live's render folder (24-bit WAV in Live 13.0b26). This includes warping, clip gain, transpose and fades —
   so we never have to reproduce Live's playback engine.
4. **Dialog**: loopback server + `showModalDialog`. The UI only ever sends
   `{processorId, values}` stages; the server rejects unknown ids.
5. **Job** (preview): `runJob` copies the render into `tempDirectory/jobs/job-<uuid>/`,
   validates every stage's values (with input-dependent limits), checks the
   needed programs exist, then runs the planned steps. Failure or cancel ⇒ the
   job directory is deleted. Integer input (≤24-bit, e.g. Live's 24-bit render) is first converted exactly to 32-bit float so CDP keeps overs above 0 dBFS. Success ⇒ only `output.wav` remains, already
   validated (parseable, ≥1 frame, finite samples, same channels/rate).
6. **Placement check** (live, per mode): length in beats = seconds × tempo / 60;
   `replace` and `after` are refused if the result would touch any other clip.
   Apply stays disabled until a plan is OK and the preview matches the current
   parameters.
7. **Commit** (only now is the Set touched): re-validate → copy to a
   descriptive filename → `importIntoProject` (fallback: persistent
   `storageDirectory/rendered/`, never a temp path) → place:
   `newTrack` (default) | `replace` (`deleteClip` the original, create at its
   start) | `after` | `export` (import only). New clips are **unwarped** so the
   rendered timing is reproduced exactly.
8. **Cleanup**: all job directories and the render are deleted; stale job
   dirs older than 24 h are swept at activation.

## 4. Clip semantics

| Mode | How | Status |
|---|---|---|
| **As heard (default)** | `renderPreFxAudio` over the clip's arrangement range | Implemented. Pre-FX: track devices and mixer excluded by design. |
| Audible portion of the source (no warp/gain) | `filePath` + `startMarker`/`endMarker`; CDP's `sfedit cut` could extract it as a child process (it can read files the extension can't) | Not implemented: marker units for unwarped clips and the source format (AIFF/FLAC/MP3) need probe data first. |
| Whole source file | `filePath` directly | Not implemented (same reasons). |

Variable-length output is never truncated. If it doesn't fit, the UI says
which clip it would overlap and offers New track / Export.

## 5. Security model

- No shell anywhere: `spawn(absolutePath, argv, {shell:false})`.
- Executable = registry *bare name* (`^[a-z0-9_]+$`, schema-checked) joined to
  the located CDP directory. There is no API that accepts a program or a path.
- Parameter values are type/range-checked; unknown keys rejected; values that
  look like flags rejected by the argv builder; envelopes written by us to
  job-local files.
- Loopback server: `127.0.0.1` only, ephemeral port, 192-bit random token
  (constant-time compare), `Host` header must be the loopback origin
  (DNS-rebinding guard), 1 MB request cap, CSP `default-src 'self'`.
- Minimal child environment; `CDP_OVERWRITE_FILE` never set.
- Every job in its own directory; original audio never written; arrangement
  untouched until validated output is imported.

## 6. Repository structure

```
manifest.json                 extension manifest (entry dist/extension.cjs)
package.json, tsconfig*.json  Node ≥22.18 (type stripping), esbuild, tsc
types/ableton-extensions-sdk.d.ts  typed SDK surface (until the real SDK is vendored)
vendor/README.md              how to obtain the gated SDK tarballs
src/extension.ts              Live integration
src/live/                     dialog server, placement planning, settings
src/engine/                   CDP engine (SDK-free)
src/engine/registry/processors.json   processor definitions (data)
src/dialog/                   web UI served to showModalDialog
probes/capability-probe/      in-Live capability probe extension
scripts/                      build, package, cdparams cross-check, dialog dev server
test/                         unit, CDP integration, host-level (fake SDK) tests
docs/                         this, SDK_CAPABILITIES, CDP_RESEARCH, MANUAL_TESTS
```

## 7. Technical blockers and risks

| # | Item | Severity | Status / mitigation |
|---|---|---|---|
| B1 | Child processes inside Live | ~~Decisive~~ | **Resolved**: allowed in Live 13.0b26. |
| B2 | SDK tarball and docs are behind the beta login | High (build) | Typed shim from Ableton's runtime JSDoc; `npm install ./vendor/*.tgz` replaces it. Builds for local testing can alias the runtime (`ABLETON_SDK_RUNTIME`). |
| B3 | Extensions require **Live Suite beta ≥ 12.4.5** | High (users) | Live 12.4.6 *release* here has no ExtensionHost; Live 13.0b26 beta does. |
| B4 | CDP 8 macOS binaries are **x86_64** | Medium | Needs Rosetta 2 on Apple silicon; detected (`EBADARCH`) and explained. Native arm64 build from source = Milestone 6. |
| B5 | `importIntoProject` | ~~Medium~~ | **Resolved**: works from the extension temp dir, also in unsaved Sets ("Temp Project"). Imported files are unreadable by the extension, so never read them back. Storage fallback kept. |
| B10 | Renders are 24-bit integer → CDP output would clip above 0 dBFS | ~~Medium~~ | **Resolved**: jobs convert ≤24-bit integer input to 32-bit float first (exact; `convertToFloat32`), so results are float WAVs with headroom. `floatHeadroom: false` keeps the input format. |
| B6 | Undo grouping of delete+create unknown | Medium | Wrapped in `withinTransaction`; manual test M-UNDO. |
| B7 | No tempo-map API | Low | Beats↔seconds at current tempo + safety margin; unwarped clips keep real-time length regardless. |
| B8 | No multi-clip selection API | Low | Batch via time selection range later. |
| B9 | `<audio>` playback of float WAV in Live's web view unverified | Low | Fallback: decode in JS / serve 24-bit preview copy. |

## 8. Implementation plan

| Milestone | Scope | State |
|---|---|---|
| **M0** Research & audit | SDK matrix, CDP report, architecture, probe | **Done** (in-Live probe run pending) |
| **M1** End-to-end PoC | clip → render → CDP → validate → import → place | Code complete; every step **verified inside Live by the probe** (render, CDP, import, track creation). The full extension's in-Live run (MANUAL_TESTS M1-*) is next. |
| **M2** Processing engine | job lifecycle, registry, validation, chains, cancel, cleanup | Done for time-domain + spectral, mono/stereo, chains, breakpoints. |
| **M3** Interface | browser/search/categories, favorites/recents, generated controls, preview/A-B, randomize (seeded), reset, placement, progress/cancel | Done (vanilla web UI); verified in a browser against the real dialog server, not yet inside Live's web view. |
| **M4** CDP expansion | Automatic import from CDP's own tables (`tools/cdparams-ext`, `scripts/import-cdp.ts`) + smoke tests; curated entries promoted to `verified-cli` with equivalence tests | **279 smoke-tested + 7 verified** (of 1317 candidates). Remaining: data-file processes (needs a data/breakpoint editor), multi-input, pitch/envelope inputs. |
| **M5** Advanced | multi-input processors, batch over selection, graphical breakpoint editor, CDP-side seeds, history/recipes export, render cache keyed by (input hash, chain) | Presets/history/chains partly done. |
| **M6** Distribution | `.ablx` packaging (done), CDP install check UI, optional native arm64 CDP build, Windows paths/`.exe` (coded, untested), docs | — |
