# CDP Audio Processor for Ableton Live

Offline, AudioSuite-style processing of Arrangement audio clips with the
original [Composers' Desktop Project](https://www.composersdesktop.com) programs,
as a native **Ableton Live Extension** (Extensions SDK — not Max for Live, not a plug-in).

Right-click a clip → **CDP Process…** → pick a processor (or a chain) → Preview →
Apply to a new track, replace the clip, place after it, or just add the file to the project.

## Status

| | |
|---|---|
| Milestone 0 (research) | Done — see `docs/` |
| Milestone 1 (round trip) | Code complete. Every step (render, CDP run, import, track creation) **verified inside Live 13.0b26** by the capability probe; the full extension has not been run in Live yet. |
| Processors | **286**: 7 curated and `verified-cli` (Tape Transpose, Gain, Reverse, Ring Modulate, Wavecycle Multiply, Spectral Blur, Spectral Time-Stretch) + 279 imported automatically from CDP 8.0.0 and `smoke-tested` (85 spectral). See `docs/IMPORT_REPORT.md` for all 1317 candidates. |
| Tests | 77 automated (unit, CDP integration, host flow); Live tests in `docs/MANUAL_TESTS.md` — probe checks passed, extension checks not run yet |

Live 13.0b26 runs extensions with `--allow-child-process`, so CDP runs
directly from the extension (confirmed by the capability probe).

## Requirements

- Ableton Live **Suite beta** with Extensions (≥ 12.4.5; tested target: Live 13.0b26)
- CDP 8 installed (default location `~/cdpr8/_cdp/_cdprogs` or `~/Documents/cdpr8/_cdp/_cdprogs`); on Apple silicon, Rosetta 2
- Node ≥ 22.18 for development

## Develop

```bash
npm install
npm test               # unit + real-CDP integration + host-flow tests
npm run typecheck
node scripts/dialog-dev.ts           # dialog UI in a browser against real CDP
node scripts/extract-cdparams.ts     # cross-check registry vs CDP's cdparams
```

Build (needs the SDK — see `vendor/README.md`):

```bash
npm run build && npm run package           # CDP-Audio-Processor-0.1.0.ablx
npm run build:probe && npm run package:probe   # CDP-Capability-Probe-0.1.0.ablx
```

## Docs

- `docs/SDK_CAPABILITIES.md` — what the SDK can and cannot do, with evidence and classification
- `docs/CDP_RESEARCH.md` — CDP invocation, formats, channels, spectral workflow, metadata, licensing
- `docs/ARCHITECTURE.md` — decision, components, data flow, security, blockers, plan
- `docs/MANUAL_TESTS.md` — in-Live test suite

## Importing the CDP library

```bash
git clone https://github.com/ComposersDesktop/CDP8 ../CDP8
node tools/cdparams-ext/build.mjs ../CDP8     # cdparams + layout tables (needs clang)
node scripts/import-cdp.ts ../CDP8            # → src/engine/registry/generated.json, docs/IMPORT_REPORT.md
```

Not imported yet: processes that need an extra data file (~300), two or more
inputs (~80), pitch/envelope/text inputs (~75), or write more than 2 channels.

## Adding a curated (verified) processor

1. Capture usage (`<program> <sub>`), find the process number in CDP8 `dev/include/processno.h`.
2. Add an entry to `src/engine/registry/processors.json` with `"status": "extracted"` (hidden in the UI).
3. `node scripts/extract-cdparams.ts` must report ✔.
4. Add a CLI-equivalence case to `test/cdp.test.ts`; when it passes, set `"verified-cli"`.
