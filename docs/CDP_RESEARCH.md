# CDP (Composers' Desktop Project) — integration research

Status date: 2026-11-26. Everything marked ✅ was executed on this machine
against the installed CDP; the automated tests in `test/cdp.test.ts` re-check
most of it on every run.

## 1. Release, platforms, source, licence

| Item | Finding |
|---|---|
| Current release | **CDP Release 8** — `github.com/ComposersDesktop/CDP8`, "Full release as of 24 October 2023", tag `CDP8.0` (2023-11-18), repo still active (last push 2026-06). ~80 new programs vs CDP7. |
| Installed here | `~/Documents/cdpr8/` (official installer layout): `_cdp/_cdprogs/` holds **~230 executables**; also `docs/`, `soundloomE.app`. ✅ |
| Version string | `cdparams --version` → `8.0.0` ✅. Individual programs still print a `CDP Release 7.1 2016` banner — don't parse versions from banners. |
| Binary architecture (macOS) | `Mach-O 64-bit x86_64` ✅ → on Apple silicon they run **under Rosetta 2**. Spawning without Rosetta gives `EBADARCH`; the engine reports that explicitly. A native arm64 build from source (CMake, see `building.txt`) is possible but not done yet. |
| Platforms | macOS, Windows (official installers + docs), Linux (build from source). |
| Licence | **LGPL-2.1** (CDP7, CDP8, PVXTOOLS per GitHub). Sound Loom and Tabula Vigilans repos carry no licence metadata. |
| Redistribution | We invoke unmodified CDP executables as **separate processes** (no linking), so our code's licence is unconstrained by CDP. If a later milestone *bundles* CDP binaries, ship the LGPL text, CDP copyright notice and a source offer/link to CDP8. Until then the user installs CDP themselves (decision for Milestone 6). |

## 2. Invocation model ✅

```
<program> <subcommand> [mode] <infile(s)> <outfile(s)> [datafile] <params…> [-flags…]
modify speed 2 in.wav out.wav -5.5
distort multiply in.wav out.wav 3 -s
pvoc anal 1 in.wav out.ana [-c1024] [-o3]
```

- Program with no/insufficient args prints usage and exits non-zero.
- **Flags are attached**: `-l0.5`, `-c1024` (no space). Boolean switches: `-s`.
- Negative numeric parameters are positional and fine (`-5.5`); the arg builder refuses any *other* value that looks like a flag.
- **Exit code 255** on failure, with `ERROR: …` lines on stdout/stderr, e.g.
  `ERROR: Parameter[1] Value (999.000000) out of range (-96.000000 to 96.000000)`.
  Some errors have no prefix: `Application doesn't work with this type of infile.`
- **Progress**: `0 min  1.68 sec` written repeatedly (no newline) — parsed for the progress bar.
- **Refuses to overwrite** an existing output file (`Cannot open output file`) unless `CDP_OVERWRITE_FILE` is set. We never set it: it's a free extra guard against clobbering.
- Programs are self-contained; no `_cdpenv` or config is needed for command-line use (that is Sound Loom's).

### Environment variables (from `dev/sfsys`, `dev/cdp2k` source)

| Variable | Effect | Our use |
|---|---|---|
| `CDP_SOUND_EXT` | default sound extension when a name has none | not set (we always pass `.wav`) |
| `CDP_OVERWRITE_FILE` | allow overwriting outputs | **never set** |
| `CDP_NOCLIP_FLOATS` | CDP **clips float samples to ±1.0 by default** (`dev/cdp2k/dzsetup.c`: `clip_floatsams = 1`); a non-zero value disables that | **set to `1`** so float renders keep headroom (✅ test: +12 dB on a 0.5-peak signal → peak ≈ 2.0; without it → 1.0) |
| `CDP_MEMORY_BBSIZE` | buffer size | not set |

The runner passes a minimal explicit environment (`PATH=/usr/bin:/bin`, `HOME`, `TMPDIR`=job dir, `LANG`, `CDP_NOCLIP_FLOATS=1`).

## 3. Audio formats, channels, sample rates ✅

| Input | Result |
|---|---|
| WAV 32-bit float, stereo, 48 kHz | ✅ output 32-bit float, stereo, 48 kHz |
| WAV 16-bit | ✅ output 16-bit |
| WAV 24-bit `WAVE_FORMAT_EXTENSIBLE` | ✅ output 24-bit |
| Mono float | ✅ |
| Paths with spaces / Unicode (`ünï 音`) | ✅ |

- **Sample format, rate and channel count are preserved** by the processes tested. We never resample. The one conversion we do: ≤24-bit integer input → 32-bit float before the first stage (exact; every sample round-trips), because CDP writes output in the input's sample type and integer output clips at full scale. Live's renders are 24-bit, so processed clips come back as 32-bit float.
- Output headers carry `PEAK` (with a **wall-clock timestamp**), `cue`, `LIST` chunks and an 18-byte `fmt`. ⇒ Whole-file hashes differ between identical runs; **audio data is bit-identical**. Equivalence tests hash the `data` chunk only (`hashWavData`).
- **Channel restrictions** are per process. Waveset ("wavecycle") processes such as `distort multiply` and the phase vocoder (`pvoc anal`) are **mono-only** (exit 255). Strategy (verified bit-exact round trip):
  `housekeep chans 2 in.wav` → `in_c1.wav … in_cN.wav` → process each → `submix interleave c1 c2 … out.wav`.
  `submix interleave` **pads shorter channels to the longest** ✅ (per-channel length can differ for waveset processes).
- AIFF is supported by CDP per its docs (not exercised; Live's render is WAV).

## 4. Spectral workflow ✅

```
pvoc anal 1 in_mono.wav x.ana        # -cPOINTS (2..32768, power of 2, default 1024), -oOVERLAP (1..4, default 3)
blur blur x.ana y.ana 16             # any spectral process: .ana → .ana
pvoc synth y.ana out.wav
```

`.ana` files are float WAV-like files with `points+2` channels (1026 for the
default). CDP8 also reads/writes `.pvx` (PVOCEX). The pipeline wraps every
`domain: "spectral"` processor in anal/synth automatically, per channel.
Spectral time-stretch output length differs slightly from `stretch × input`
(2 s ×2.5 → 5.05 s) — placement uses the *actual* output length.

## 5. Parameter metadata: `cdparams` ✅

`cdparams` is the program Sound Loom uses to build its dialogs. It returns
names, types, hard ranges, defaults and suggested display ranges for a
process/mode **given properties of the actual input** (sample rate, duration,
window count…):

```
$ cdparams 197 2 1 1 0 96000 48000 1 0 0 0 0 0 24000 2.0     # modify speed, mode 2
0
LINEAR "TRANSPOSITION" D -96.000000 96.000000 0.000000 -12.000000 12.000000
CHECKBUTTON "OUTFILE_TIMES"
ENDPARAMS
```

Arguments: `process mode infilecnt filetype infilesize insams srate channels wanted wlength linecnt arate frametime nyquist duration`
(`filetype` 1 = sound, 24 = analysis; process numbers in `dev/include/processno.h`; mode is 1-based, 0 for modeless).
Display types seen: `LINEAR`, `LOG`, `PLOG`, `CHECKBUTTON`.

Input-dependent limits found so far: ring-mod frequency max = Nyquist; blur
window count max = number of analysis windows. The registry models these as
`maxFrom: "nyquist" | "analysisWindows" | "durationSec"`.

**What `cdparams` does not give**: the command-line *shape* (which values are
positional vs which flag letter), units, descriptions, or which processes are
mono-only. Those come from usage text and the HTML docs (`docs/html/*.htm`,
anchors like `cgromody.htm#SPEED`) and are confirmed by running the program.
`scripts/extract-cdparams.ts` diffs the registry against `cdparams` (all 7
current entries match; it runs in the test suite).

## 6. Other findings

- **Breakpoint files** ✅: plain text, `time value` per line, times from 0 ascending. Any parameter documented "may vary over time" accepts a file path in place of the number.
- **Determinism** ✅: all 7 registered processes give bit-identical audio across runs. Many texture/granular processes are random; whether each exposes a seed must be checked per process before registering it (registry field `deterministic`). Our UI randomizer is seeded (mulberry32) and reproducible independent of CDP.
- **Clipping / levels**: by default CDP clips float output at ±1.0; we disable that (above). Integer outputs necessarily clip at full scale. The validator reports the peak; the UI shows it when > 0 dBFS. We never normalise.
- **Multi-input / multi-output**: e.g. `modify radical 6 infile1 infile2 outfile`, `housekeep chans 2` (N outputs), `submix`. The pipeline already handles N outputs for channel splitting; user-facing multi-input processors are Milestone 5.
- **Length**: tested 60 s stereo float input (≈0.5 s processing for `modify speed`). Very long spectral jobs are bounded by a 30-min per-process timeout and are cancellable.

## 7. Existing front-ends (architecture lessons, nothing copied)

| Front-end | Approach | Lesson for us |
|---|---|---|
| **Sound Loom** (Trevor Wishart; Tcl/Tk; bundled here as `soundloomE.app`) | Process numbers + `cdparams` to generate dialogs; runs executables per step; keeps a "workspace" of intermediate files; long process tree. | Generated dialogs from metadata work at the scale of hundreds of processes → our data-driven registry + `cdparams` cross-check. |
| **Soundshaper** (Robert Fraser; Windows) | Patch/chain-oriented, "process-then-audition" workflow, CDP docs embedded. | Chains with audition before commit → our editable chain + preview. |
| **CDP Web** | Not investigated in this pass (no authoritative source found quickly). | — |

## 8. Implications for the design

1. Invoke executables directly with argv arrays; never a shell.
2. Treat each processor as data; compute pipelines (split/interleave, anal/synth) from `input.channels` and `domain` rather than hand-writing them.
3. Validate parameters before running, using registry ranges plus input-dependent limits; still surface CDP's own `ERROR:` text.
4. Validate output (parseable, non-empty, finite samples, same channels and rate) before anything touches Live.
5. Compare audio *data*, not files, when checking equivalence.

## 9. Importing the whole library (scripts/import-cdp.ts)

Hand-writing hundreds of definitions is not realistic, and usage text is too
irregular to parse reliably (the mode appears as `mode`, `1-2` or a number;
flag letters are only in prose). The importer uses CDP's own tables instead:

1. **CDP8 source** — every `strcmp(prog_identifier_from_cmdline,"<sub>") … dz->process = <NAME>`
   pair (303), process numbers from `#define`s (CDP 8 programs define theirs in
   their own files), mode counts from `get_maxmode()` in `cdp2k/tklib1.c` or
   `dz->maxmode` in standalone programs.
2. **`tools/cdparams-ext`** — CDP's `cdparams`/`cdparams_other`, compiled from
   the unmodified CDP8 source with one addition: after the normal output they
   print the layout tables they already load (`param_list`, `option_list`,
   `option_flags`, `variant_list`, `variant_flags`, `special_data`). Facts
   learned building it: type codes `i`/`d` are constants and `I`/`D` may also
   be breakpoint files; `param_list` has `0` placeholders for internal slots;
   `NUMERIC` lines carry no display range; CDP sources use CRLF line endings.
   Input-dependent limits are detected by querying again at 96 kHz, 7 s, or a
   different window count.
3. **Smoke tests** with the installed executables, each in its own temp
   directory, on a 2 s 48 kHz float test signal (harmonic tone with vibrato,
   noise bursts, envelope): sound input, then analysis input; output kind via
   `sfprops`; stereo support; mono→stereo outputs; determinism; length change;
   and that option flags are accepted with explicit default values.

**Path handling finding**: several CDP programs (e.g. `modify brassage`,
`frame shift`) fail on long paths or paths with spaces. The pipeline and the
importer therefore run CDP *inside* the job directory with short relative file
names. This also matters in Live, whose temp folder is `…/Ableton Extensions/…`.

Results per process are in `docs/IMPORT_REPORT.md`.
