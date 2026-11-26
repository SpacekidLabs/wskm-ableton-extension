# Manual Ableton Live integration tests

A test is marked PASS only after it has
been performed in a compatible Live installation (Live Suite beta with
Extensions, ≥ 12.4.5). Record Live version, OS, CDP version and date.

Setup: Live 13 beta (or 12.x beta) → Settings → Extensions → install the
`.ablx`. Use a **scratch Set**. Keep `ExtensionHost.txt` (Live's log folder)
for failures.

| ID | Test | Expected | Result |
|---|---|---|---|
| P-1 | Install `CDP-Capability-Probe-0.1.0.ablx`; right-click an arrangement audio clip → *CDP Probe: test this clip* | Report dialog; `probe-report.json` written. Send the JSON back. | **PASS** 2026-11-26, Live 13.0b26, macOS arm64, CDP 8.0.0 (probe v1; its `createAudioClip` ✘ was a probe bug, fixed in v2 — re-run to record clip length) |
| P-2 | Same with **two** clips selected | Report shows how many handles the command receives | NOT RUN |
| P-3 | Probe on a clip in an **unsaved** Set | `importIntoProject` result recorded | **PASS** (P-1 ran in an unsaved Set: file went to the "Temp Project" Samples/Imported) |
| M1-1 | Install `CDP-Audio-Processor-0.2.0.ablx`; right-click a clip → *CDP Process…* | Dialog opens; original waveform drawn; CDP version shown | **FAIL** 2026-11-26 (render ✔ 62 s 24-bit, then dialog showed Live's "offline" page: `URL is not defined` in the host). Fixed in the next build — re-run. |
| M1-2 | Tape Transpose +7 → Preview | Progress, processed waveform, audio plays (float WAV in web view) | NOT RUN |
| M1-3 | Apply with *New track* | New track named "<track> · CDP"; unwarped clip at the original start; original untouched | NOT RUN |
| M1-4 | Equivalence: export the new clip's file; run the same `modify speed 2 … 7` on the probe's rendered WAV from a terminal; compare with `hashWavData` | Identical audio data | NOT RUN |
| PL-1 | Replace, output shorter than clip | Original removed, new clip at same start, neighbours untouched | NOT RUN |
| PL-2 | Replace, output longer and a clip follows closely | Apply disabled with overlap message naming that clip | NOT RUN |
| PL-3 | After original | New clip starts at the original's end | NOT RUN |
| PL-4 | Export only | File appears in project `Samples/…`; arrangement unchanged | NOT RUN |
| OFF-1 | Clip with non-zero start offset (trimmed start) | Rendered/processed audio corresponds to the audible part | NOT RUN |
| OFF-2 | Looped clip longer than its loop | Whole looped length rendered | NOT RUN |
| WARP-1 | Warped clip at a tempo different from its original | Result sounds like the warped playback; placed length matches | NOT RUN |
| WARP-2 | Clip with clip gain, transpose and fades | Reflected in the render | NOT RUN |
| VAR-1 | Spectral stretch ×4 (variable length) on *New track* | Full length placed, nothing truncated | NOT RUN |
| CH-1 | Mono clip; stereo clip; Wavecycle Multiply on stereo | Channel count preserved | NOT RUN |
| SEL-1 | Time selection on an audio track → *CDP Process Selection…* | Processes the selected range | NOT RUN |
| UNDO-1 | After Apply (Replace), press Undo once | Original clip back and new clip gone in **one** step (record if it takes two) | NOT RUN |
| UNDO-2 | After Apply (New track), Undo | Track + clip removed (record steps) | NOT RUN |
| CAN-1 | Start a long spectral stretch, Cancel in the dialog | Job stops; no CDP process left (`ps`); no files left in the extension temp `jobs/` | NOT RUN |
| ERR-1 | Set an invalid CDP path in `settings.json` (`cdpPath`) and move CDP away | Clear "CDP was not found" message listing locations tried | NOT RUN |
| ERR-2 | Close the dialog without applying | Set unchanged; temp files removed | NOT RUN |
| SAVE-1 | Apply, save Set, quit Live, reopen | No missing media; clip plays | NOT RUN |
| SAVE-2 | *Collect All and Save* then move the project folder | Opens without missing media | NOT RUN |
| UNI-1 | Project folder and clip names with spaces/Unicode | Works end to end | NOT RUN |
| WIN-1 | Repeat M1-1..M1-3 on Windows | Works (paths, `.exe`, `\\?\` prefix handling) | NOT RUN |
