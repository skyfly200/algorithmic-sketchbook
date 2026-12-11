# Bright Waves — architecture roadmap

Where the project has got to and where it is heading: a unified input system, a
node-based compositor, and a growing library of effects and filters. This page
was rewritten after most of the original plan shipped; the original phases are
kept below with their status so the reasoning is not lost.

Working notes from recent performance work live next to the code:
[`roadmap.md`](../roadmap.md) (what was done, next steps) and
[`bugs.md`](../bugs.md) (open issues, things still to verify).

## Status at a glance

| Area | State |
| --- | --- |
| Input → parameter bus | **Shipped.** Audio/beat, pointer, time, MIDI (with learn), Leap, Art-Net, phone/OSC remote |
| Node compositor | **Shipped as Patch.** Visual node editor, two decks with a crossfader, cost model + device tiers, show cues, Output/popout |
| Simpler stacking | **Shipped:** Mixer (layers + blend modes), Autopilot (self-driving mixes) |
| Sketch registry | **Shipped.** 178 folders auto-discovered; 59 are *filters* that process a source |
| GPU filter path | **Shipped, still growing.** `glfilter.js` / `glpipe.js`; most per-pixel filters are fragment shaders |
| Single-context renderer | **Not done** — every effect/filter is still its own iframe (see §2) |
| Output mapping for projectors | **Partial** — Polygon + Mask + Portal nodes cover manual mapping; no edge-blend / keystone yet |

---

## 1. Unified input system — shipped

One place produces named, normalised (0..1) **signals**, so any sketch param can
be driven by any input without the sketch knowing the source.

- `sketches/_lib/runtime.js` — `rt.params()`, `rt.mapInput()`, the mapping editor,
  scenes, and "learn" (map the next control you move).
- `sketches/_lib/inputs.js` — providers: **MIDI** (Web MIDI), **Leap**, **Art-Net**
  and the **remote** relay (phone control surface + OSC). `bridge/` holds the small
  local bridges browsers need for UDP; `npm run bridge:package` packages them with a
  Node runtime and the built app as a per-OS download with an installer.
- `sketches/_lib/beat.js` — audio analysis and beat detection.

Left to do: more providers as needed (direct OSC without the relay), and exposing
the same signals to `glfilter`/`glpipe` shaders as uniforms without JS glue.

---

## 2. Node-based compositor — shipped as Patch, with a known ceiling

Patch is the TouchDesigner-style editor: nodes for effects, filters, media,
text, sprites, masks, blends, control inputs, a geometry/camera pair (three.js)
and geodata, wired into an **Output**. On top of that:

- **Two decks** (`src/composables/useDecks.js`) with a master crossfader; node ids
  are unique across decks.
- **Cost model and tiers** (`src/lib/patch/budget.js`, documented in the in-app
  *Performance model* page): limits come from the graph's complexity, not from
  timing one machine.
- **Show cues** with pre-warmed standby frames; an NL designer; Autopilot.
- **Per-node scheduling** (`src/lib/patch/scheduler.js`): culls nodes that can't
  reach the Output, idles them at a few fps, and steps low-priority nodes down
  when the display rate can't be held.

### The ceiling

The original plan called for a **single-context renderer**: sketches as modules
that draw into one shared WebGL context, composited by the graph, because
per-frame cross-iframe texture transfer is costly. That has *not* been built.
Today each effect/filter is an iframe and a filter is fed its input as an
`ImageBitmap` each frame. The mitigations so far — skipping unchanged frames,
throttling, culling, baking and GPU ports — reduce the cost but don't remove the
structure. The remaining options, in increasing effort:

1. A shared **filter-chain** path: consecutive shader filters in Patch run as one
   GL pipeline (`glpipe`-style) instead of one iframe + transfer each.
2. A node-module interface (`createNode({ params, inputs, render(target, textures,
   signals, t) })`) for shader sketches, so a graph of them shares a context.
3. Full single-context compositing, with Canvas2D sketches as texture sources.

### Output and projection

The compositor's Output goes fullscreen through display mode or a pop-out window.
Still open: dedicated output mapping (edge-blend, keystone) and a spanning /
multi-display option.

---

## 3. Effects and filters

### Filters
The filter set (`src/registry/filters.js`) now covers blur (Gaussian, downsample,
pyramid, bokeh), edge detection, Kuwahara, emboss, sharpen, tilt-shift, gradient
map, solarize, duotone, invert, vignette, crystallize, mosaic, pixelate, displace,
ripple, pinch, spherize, polar coordinates, glowing edges, plus the older
camera-lens, CRT, VHS, halftone, painterly, pointillism and others. Three demo
scenes (landscape, test chart, night city) make them easy to judge — press **D**.

Ideas not built yet: median and oil-paint, difference-of-Gaussians, lens blur with
highlight boost, more colour-grading tools (LUT loading, split-toning).

### Effect backlog from the original plan

| Idea | Status |
| --- | --- |
| Interference rings | done (`interference-rings`) |
| Diffraction-grating "fireworks glasses" | done (`diffraction-grating-3d`) |
| Thin-film / soap-bubble iridescence | done (`soap-film`, `opalescence`, `blowing-bubbles`) |
| Caustics through glass / water | done (`caustic-water`, `caustics-art`) |
| Boiling water / Leidenfrost bubbles | done (`rolling-boil`, `foam-cells`) |
| Droplets on a surface (hydrophobicity) | done (`hydrophobic`, `droplet-bounce`) |
| Ice structures | partial (`frost-grow`); bubbles/lensing/subsurface not done |
| Fractals (escape-time, orbit traps, deep zoom) | done (`fractal-explorer`, `mandelbulb`, `self-similar-fractals`, `voronoi-fractal`) |

New effects should declare params and use `rt.mapInput` so they are immediately
mappable, scene-saveable and projectable. See `CLAUDE.md` for the authoring
conventions, including how to keep per-pixel filters on the GPU.

### To explore: text-based sketch tagging for Autopilot

Autopilot picks sketches from hand-written tags. Tags miss mood and energy, so picks feel random.
[Laya](https://github.com/NandhaKishorM/laya) is a text-only classifier. It answers typed
questions (choice, 1-N score, yes/no probability) over text in one forward pass.

- **Idea:** Run each sketch's `title`, `description` and `tags` through questions such as
  "mood: calm / aggressive / glitchy" and "energy, 1 to 5". Store the answers in `sketch.json`.
  Autopilot then picks the next sketch by mood or energy.
- **Constraint:** The app is static. A 300-400M parameter model cannot ship in the bundle.
  Run it offline in a build-time script only.
- **Option:** A prompt-driven Autopilot ("something underwater and slow") could score every
  sketch against the prompt text.
- **Not a fit:** Beat detection (use `rt.onBeat`) and performance scheduling
  (`scheduler.js`, `budget.js`). Both are deterministic and need no model.
- **First step:** Compare Laya with a small embedding model or a one-off LLM call over the
  manifests. Pick whichever is cheapest to run and review by hand.

---

## Suggested order from here

1. **Measure on real hardware.** Run `npm run bench` and `npm run perf` on a
   machine with a real GPU; the current grades came from headless runs.
2. **Shared filter chain in Patch** (section 2, option 1): shipped for 38 stateless
   single-pass filters, with chain-aware scheduling and cost. Next: benchmark it and extend it to
   filters that keep history or baked textures.
3. Bring the **scheduler to Mixer and Autopilot**, and let Patch's cost model use
   real throttled rates instead of assuming full rate.
4. **Output mapping** (edge-blend / keystone) for projectors.
5. More filters and effects from the lists above.
6. **Explore** build-time mood and energy tagging for Autopilot (see above).

## Hand-test pass: PRs 57-62 (2026-12-11)

Docs-only pass. Nothing was fixed; findings are logged here and the UX ideas are catalogued below, not implemented.

### What was and was not tried

- **Environment:** headless Chromium (Playwright) on **software GL (swiftshader)**, 1280x720, built `dist/` served with `vite preview`. No real GPU, no real MIDI hardware, no touch device, no microphone or camera. Frame rates and visual cost were **not** measured.
- PRs 57-60 (wood-swimmer, scalloped-iceberg, thin-film-interference, kilauea-night-lava) are **still open, not merged**. They were tested in a scratch checkout of `main` with the four branches merged in (clean merges, nothing committed). PRs 61 (Korg MIDI preset) and 62 (Hydra Live) are on `main`.
- `npm run build` passes on `main`. `npm test`: 730 pass on `main`, 738 pass with 57-60 merged in.

### Log

| # | Check | Result |
|---|---|---|
| 1 | All five sketches (wood-swimmer, thin-film-interference, kilauea-night-lava, scalloped-iceberg, hydra-live) open in the viewer, draw a non-blank canvas, no page or console errors after 6 s | **Pass** |
| 2 | thin-film `mouse.y` -> `angle` default mapping (centred): pointer at top / middle / bottom gave theta 79 / 40 / 1 deg | **Pass** (moves both ways, middle = base 40) |
| 3 | thin-film click and drag (new drop, stir) | **Pass** (no errors; not compared against a reference by eye beyond a screenshot) |
| 4 | wood-swimmer drag up/down and wheel up/down change the slice counter in opposite directions | **Pass**, with a caveat: autoplay keeps advancing, so deltas include the auto rate. Pressing Space did not pause it (Play is a param, not a key). |
| 5 | kilauea-night-lava tap/drag gash, `R` restart | **Pass** for no errors and a plausible picture. Whether the gash "wells up and re-cools" as described was not judged over time. |
| 6 | scalloped-iceberg loads; moving the pointer across the screen shifts the camera | **Pass** (slight shift visible; no errors) |
| 7 | Hydra Live: `E` opens the editor, typing + Ctrl+Enter runs the new patch, `p1`/`p2` read in code, a syntax error shows "Unexpected end of input" and keeps the last good patch | **Pass** |
| 8 | Korg preset with a **stubbed** Web MIDI input and `?midipreset=korg-nanokontrol-studio`: `midi.fader1` (CC0) -> `angle` centred mapping at CC 0 / 64 / 127 gave theta 0 / 40 / 80 | **Pass** (both directions across the full range, 0.5 = centre) |
| 9 | Same stub, `midi.knob1` (CC16) -> `thickness` (log slider) at CC 0 / 127 gave 67 / 1239 nm | **Pass** (swings across the range; the range is log, so the extremes read as the slider ends) |
| 10 | Settings: "Set up MIDI" with a stub shows the channel and "Controller preset" pickers and "None (raw CC numbers)" | **Pass** |
| 11 | Korg CC numbers (faders 0-7, knobs 16-23, etc.) match a real nanoKONTROL Studio | **Not tried.** Needs the hardware. `midiPresets.js` already says it is an assumption. |
| 12 | Web MIDI permission prompt, hot-plug (`onstatechange`) and real controller latency | **Not tried** (stub only) |
| 13 | Hydra Live in Patch / Mixer, with mic audio (`pulse/low/mid/high`), and its scenes round-trip | **Not tried** |
| 14 | Changing the MIDI preset in Settings while a sketch is open (it is passed as a URL param, so the frame may need a reload) | **Not tried** |
| 15 | Real-GPU performance and visual fidelity for all of 57-60, and Hydra Live frame cost | **Not tried** (software GL only) |
| 16 | The remaining mouse-mapped sketches' defaults against the 0.5-centre rule were not re-audited; `tests/mapping.test.js` covers every default mapping and passes | Covered by tests only |

No failures were found. Nothing above counts as verified on real GPU or hardware.

### UX / UI improvement catalog (not implemented)

Observations from screenshots and keyboard/pointer runs; each is a suggestion, not a bug.

**Viewer / all sketches**
- The description paragraph sits above the canvas and is long on several of these sketches (kilauea, thin-film), shrinking the picture to roughly 440-500 px tall on a 720 px window. Collapse it behind a "details" toggle or move it into the info drawer.
- Pointer-driven default mappings (thin-film `mouse.y` -> angle) change the picture just by moving the mouse, with no hint that it is mapped. Show a small "mouse.y -> Light angle" chip, or list active default mappings next to the sliders.

**Hydra Live**
- The editor has no panel background, so code is hard to read over a bright patch. Add a semi-opaque backing and a font-size control.
- Run is only Ctrl/Cmd+Enter and the editor only `E`; add a visible Run button and an "E" hint chip, especially for touch and for projector use.
- The error line is tiny and low contrast. Make it a clear banner and mark the failing line.
- No example/snippet picker; a small dropdown of starter patches (using `p1..p4`, `pulse`) would help.

**WoodSwimmer**
- Space does not pause; Play is only a slider-panel toggle. Add the Space shortcut and an on-canvas hint for "drag / scroll to slice".
- Show the slice direction (forward/back) in the readout.

**Kilauea Night Lava**
- The temperature legend title ("surface temperature") sits very close to the 1200 C tick label at small sizes; check spacing.
- Tap/drag gash and `R` restart are undiscoverable except from the description; add a one-line hint that fades.

**Thin-film interference**
- The readout block is dense (d, theta, n, OPD, order, wavelength). Offer a compact mode, and an option to hide the Newton's-colours bar.

**MIDI (Settings)**
- The preset picker appears only after "Set up MIDI". Explain what a preset does ("lets you map `midi.fader1` instead of `midi.cc0`") under the label, and show the alias names the active preset adds.
- Show the connected device name and last CC received, so a user can confirm a controller works before mapping.
- Add a "re-send default scene" help link for the Korg layout assumption in `midiPresets.js`.
- Offer more presets and a "custom CC table" import; only the nanoKONTROL Studio exists.

**Scalloped iceberg**
- The pointer shifts the camera only slightly; consider a clearer orbit/zoom control, or state what the mouse does in a small hint.
