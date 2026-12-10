/**
 * Shared runtime for embedded sketches.
 *
 * The gallery viewer passes display settings via query params
 * (?fps=1&quality=low|medium|high|native); this module reads them and gives
 * every sketch the same capabilities:
 *
 *   const rt = createRuntime()
 *   rt.pixelRatio   // canvas pixels per CSS pixel — use instead of devicePixelRatio
 *   rt.detail       // 0..1 workload factor — scale particle counts etc. with it
 *   rt.tick(now)    // call once per frame: FPS meter, beat detector, modulation
 *
 * BEAT DETECTION
 *   rt.onBeat(cb)     // fires on detected beats; mounts a mic toggle button
 *   rt.beat.state     // { active, level, pulse } — pulse decays 1 → 0 per beat
 *   rt.beat.trigger() // fire a beat manually
 *
 * PARAMS & INPUT MAPPINGS (what scenes save)
 *   const params = rt.params({
 *     speed: { value: 1.4, min: 0.3, max: 4, step: 0.1, label: 'Speed' },
 *     mirror: { value: false, type: 'bool', label: 'Mirror' },
 *   })
 *   params.speed                          // read the live (modulated) value
 *   rt.mapInput('audio.pulse', 'speed', 0.35) // default input→param mapping
 *   rt.phase('spin', params.speed)        // ∫ speed dt — use instead of t * speed
 *
 * Never animate with `t * params.x` when x can be modulated: every change of x
 * then jumps the phase by t × Δx, which after a few minutes is many cycles, so
 * the motion strobes with the music. rt.phase(key, rate) integrates rate over
 * the frame time measured by rt.tick (once per key per frame) instead.
 *
 * Declaring params connects the sketch to the viewer over postMessage: the
 * viewer renders sliders, edits mappings, and saves/applies scenes
 * (param values + input mappings + display settings). Input sources:
 * audio.pulse/level/low/mid/high/volume, mouse.x/y, tilt.x/y + shake
 * (accelerometer/gyro), time.sin — each 0..1; a mapping's amount (-1..1) adds
 * source × amount × (max − min) to the param's base value. A centred mapping
 * ({ center: true }) uses (source − 0.5) instead, so e.g. the pointer swings a
 * param both ways around a mid base: rt.mapInput('mouse.x', 'lookX', 1,
 * { center: true }). Legacy 'beat.*'
 * source names (older saved scenes) still resolve.
 *
 * Two host messages: `sketch:ready` (params announced — early) and
 * `sketch:loaded` (first frames rendered, so shaders/GPU state are warm). A
 * sketch that loads assets asynchronously can delay the latter with
 * rt.holdLoad(promise).
 *
 * Everything is opt-in — sketches that ignore all of this still work.
 */
import { createBeatDetector } from './beat.js'
import { shapeSource, applyMapping } from './mapping.js'
import { midiAliasCC } from './midiPresets.js'
import { createMidiInput, createLeapInput, createArtnetInput, createRemoteInput } from './inputs.js'

// GPU power hint. When the app asks for it (?gpu=high, driven by the global
// "High performance GPU" setting), inject powerPreference:'high-performance'
// into every WebGL context this page creates so the browser prefers the
// dedicated graphics card over the integrated one. Patching getContext once
// here — at module load, before any sketch draws — covers raw WebGL sketches
// AND three.js (which calls getContext internally) without editing each sketch.
// The preference is only honoured at context-creation time, so it takes effect
// when the sketch (re)loads.
;(function applyGpuPreference() {
  try {
    const pref = new URLSearchParams(location.search).get('gpu')
    if (pref !== 'high' && pref !== 'low') return
    const power = pref === 'high' ? 'high-performance' : 'low-power'
    const proto = HTMLCanvasElement.prototype
    const orig = proto.getContext
    proto.getContext = function (type, attrs) {
      if (typeof type === 'string' && type.indexOf('webgl') !== -1) {
        attrs = Object.assign({}, attrs, { powerPreference: power })
      }
      return orig.call(this, type, attrs)
    }
  } catch { /* non-browser / locked-down env: leave getContext untouched */ }
})()

export const INPUT_SOURCES = [
  'audio.pulse', // 1 on each detected beat, decays to 0
  'audio.level', // bass energy (alias of audio.low)
  'audio.low', // bass band
  'audio.mid', // mids — vocals / snares
  'audio.high', // highs — hats / cymbals
  'audio.volume', // broadband loudness
  'audio.centroid', // spectral brightness (bassy 0 … airy 1)
  'audio.flux', // spectral change — transients/onsets spike it
  'mouse.x',
  'mouse.y',
  'touch.x', // touchscreen finger position (first touch)
  'touch.y',
  'touch.down', // 1 while a finger is on the screen
  'tilt.x', // device tilt left–right (accelerometer/gyro)
  'tilt.y', // device tilt front–back
  'shake', // device shake intensity (accelerometer), decays
  'time.sin', // slow 10 s oscillation
  // Free-running low-frequency oscillators (4 s period, 0..1) — pick a
  // waveform to drive a param cyclically. Shape with an Input node's
  // scale/offset in Patch, or a mapping's amount elsewhere.
  'osc.sine',
  'osc.triangle',
  'osc.saw',
  'osc.square',
  'osc.random', // stepped sample-and-hold — a new random level each cycle
  'midi.cc1', // MIDI control change (any midi.ccN resolves)
  'midi.cc2',
  'midi.cc3',
  'midi.cc4',
  'midi.note', // 1 while any key is held
  'midi.velocity', // last note-on velocity
  'leap.x', // Leap Motion palm position (0..1)
  'leap.y',
  'leap.z',
  'leap.pinch', // pinch strength 0..1
  'leap.grab', // grab (fist) strength 0..1
  'artnet.ch1', // DMX channels via `npm run artnet-bridge` (any artnet.chN)
  'artnet.ch2',
  'artnet.ch3',
  'artnet.ch4',
  'remote.x', // phone / OSC control surface via `npm run remote` (any remote.* resolves)
  'remote.y',
  'remote.p1',
  'remote.p2',
  'remote.p3',
  'remote.p4',
  'remote.p5',
  'remote.p6',
  'remote.a', // buttons (0/1)
  'remote.b',
  'remote.c',
  'remote.tiltx', // phone orientation
  'remote.tilty',
]

const QUALITY = {
  low: { pixelRatio: 0.5, detail: 0.4 },
  medium: { pixelRatio: 0.75, detail: 0.7 },
  high: { pixelRatio: 1, detail: 1 },
  // capped at 2: a 3x phone screen has 9x the pixels of 1x, which most sketches
  // (full-screen shaders especially) pay for linearly, for little visible gain
  native: { pixelRatio: Math.min(window.devicePixelRatio || 1, 2), detail: 1 },
}

function mountFpsMeter() {
  const el = document.createElement('div')
  el.id = 'fps-meter'
  el.style.cssText = `
    position: fixed; top: 10px; left: 10px; z-index: 1000;
    padding: 3px 8px; border-radius: 6px;
    font: 12px/1.4 ui-monospace, monospace; color: #8f8;
    background: rgba(0, 0, 0, 0.55); pointer-events: none;`
  el.textContent = '-- FPS'
  document.body.appendChild(el)

  let frames = 0
  let windowStart = performance.now()
  return (now) => {
    frames++
    if (now - windowStart >= 500) {
      el.textContent = `${Math.round((frames * 1000) / (now - windowStart))} FPS`
      frames = 0
      windowStart = now
    }
  }
}

// Turn a getUserMedia failure into a short, actionable message.
function micErrorMessage(err) {
  switch (err?.name) {
    case 'InsecureContextError':
      return 'Mic needs HTTPS (or localhost)'
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Mic permission blocked — allow it and retry'
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'No microphone found'
    case 'NotReadableError':
      return 'Mic is in use by another app'
    default:
      return `Mic unavailable (${err?.name || 'error'})`
  }
}

function showToast(message) {
  let toast = document.getElementById('rt-toast')
  if (!toast) {
    toast = document.createElement('div')
    toast.id = 'rt-toast'
    toast.style.cssText = `
      position: fixed; bottom: 62px; right: 12px; z-index: 1001; max-width: 240px;
      padding: 8px 12px; border-radius: 8px; font: 13px/1.35 system-ui, sans-serif;
      color: #fff; background: rgba(20, 20, 28, 0.92);
      border: 1px solid rgba(255, 255, 255, 0.18); transition: opacity 0.3s; opacity: 0;`
    document.body.appendChild(toast)
  }
  toast.textContent = message
  requestAnimationFrame(() => (toast.style.opacity = 1))
  clearTimeout(showToast._t)
  showToast._t = setTimeout(() => (toast.style.opacity = 0), 4000)
}

function mountMicButton(beat) {
  if (document.getElementById('mic-toggle')) return
  const btn = document.createElement('button')
  btn.id = 'mic-toggle'
  btn.textContent = '🎤'
  btn.title = 'Enable microphone beat detection'
  btn.style.cssText = `
    position: fixed; bottom: 12px; right: 12px; z-index: 1000;
    width: 42px; height: 42px; border-radius: 50%;
    font-size: 18px; cursor: pointer; opacity: 0.45;
    color: #fff; background: rgba(0, 0, 0, 0.55);
    border: 1px solid rgba(255, 255, 255, 0.3);`
  btn.addEventListener('click', async () => {
    if (beat.state.active) {
      beat.stop()
      btn.style.opacity = 0.45
      btn.textContent = '🎤'
      btn.title = 'Enable microphone beat detection'
      return
    }
    try {
      await beat.start()
      btn.style.opacity = 1
      btn.textContent = '🎧'
      btn.title = 'Listening — click to stop'
    } catch (err) {
      // Stay retryable: keep the mic icon, explain why, let the user try again.
      btn.textContent = '🎤'
      const msg = micErrorMessage(err)
      btn.title = msg + ' (click to retry)'
      showToast(msg)
    }
  })
  document.body.appendChild(btn)
}

// Permission button for device motion (iOS). onGrant returns true on success.
function mountMotionButton(onGrant) {
  if (document.getElementById('motion-toggle')) return
  const btn = document.createElement('button')
  btn.id = 'motion-toggle'
  btn.textContent = '📱'
  btn.title = 'Enable motion / tilt input'
  btn.style.cssText = `
    position: fixed; bottom: 12px; right: 62px; z-index: 1000;
    width: 42px; height: 42px; border-radius: 50%;
    font-size: 18px; cursor: pointer; opacity: 0.45;
    color: #fff; background: rgba(0, 0, 0, 0.55);
    border: 1px solid rgba(255, 255, 255, 0.3);`
  btn.addEventListener('click', async () => {
    const ok = await onGrant()
    if (ok) {
      btn.style.opacity = 1
      btn.title = 'Motion enabled'
    } else {
      showToast('Motion permission denied')
    }
  })
  document.body.appendChild(btn)
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

export function createRuntime() {
  const urlParams = new URLSearchParams(location.search)
  const quality = QUALITY[urlParams.get('quality')] ?? QUALITY.native
  // Preview mode (gallery thumbnail iframes): no overlay chrome, no mic button.
  const preview = urlParams.get('preview') === '1'
  const fpsTick = !preview && urlParams.get('fps') === '1' ? mountFpsMeter() : null
  // Always report a measured frame rate to the parent window (the viewer) so it
  // can grade each sketch's performance on THIS device, rather than relying on
  // a score measured elsewhere. Cheap: a counter + one postMessage per second.
  let fpsFrames = 0, fpsWinStart = 0
  function reportFps(now) {
    if (!fpsWinStart) fpsWinStart = now
    fpsFrames++
    if (now - fpsWinStart >= 1000) {
      const fps = Math.round((fpsFrames * 1000) / (now - fpsWinStart))
      try { window.parent?.postMessage({ type: 'sketch:fps', fps }, '*') } catch {}
      fpsFrames = 0
      fpsWinStart = now
    }
  }

  // Seeded RNG (mulberry32): a sketch that derives its look from rt.rng() gets
  // a fresh variation per ?seed= (the viewer's 🎲 button re-seeds), while the
  // same seed always reproduces — so a look can be saved/shared.
  const seedParam = urlParams.get('seed')
  const seed = (seedParam ? parseInt(seedParam, 36) : (Math.random() * 4294967296) >>> 0) >>> 0
  let _s = seed
  function rng() {
    _s = (_s + 0x6d2b79f5) | 0
    let t = Math.imul(_s ^ (_s >>> 15), 1 | _s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  // Universal pause: freeze the sketch by holding its requestAnimationFrame
  // callbacks until resumed (works for any sketch without per-sketch code —
  // the viewer's Space key and compositors post `sketch:pause`).
  let paused = false
  const heldRaf = []
  const nativeRaf = window.requestAnimationFrame.bind(window)
  // Frame-rate cap (`sketch:throttle`): a compositor that knows this sketch is
  // background / low priority asks it to render at N fps instead of the display
  // rate. Each animation-loop callback keeps its own last-run time, seeded with
  // a random phase, so several throttled sketches take turns instead of all
  // waking on the same vsync.
  let minInterval = 0 // ms between frames; 0 = every frame
  const lastRun = new WeakMap()
  // Manual clock (?clock=manual, used by Patch to bake a node to a looping clip): animation frames
  // run only when the host sends `sketch:step { now, id }`, with that timestamp, and `sketch:stepped`
  // goes back afterwards. performance.now() / Date.now() follow the same clock so a sketch that
  // measures its own dt sees steady frames however fast the host steps.
  // Tell the host (Patch shows it as a problem on the node) when the sketch throws, at most a few times.
  let errorsSent = 0
  const reportError = (m) => {
    if (errorsSent++ >= 3) return
    try { window.parent?.postMessage({ type: 'sketch:error', message: String(m ?? 'error').slice(0, 240) }, '*') } catch { /* no parent */ }
  }
  window.addEventListener('error', (e) => reportError(e.message))
  window.addEventListener('unhandledrejection', (e) => reportError(e.reason?.message ?? e.reason))
  const manualClock = urlParams.get('clock') === 'manual'
  let manualQueue = []
  if (manualClock) {
    let mnow = 0
    performance.now = () => mnow
    Date.now = () => 1.7e12 + mnow
    window.addEventListener('message', (e) => {
      const m = e.data
      if (!m || m.type !== 'sketch:step') return
      mnow = Number(m.now) || 0
      const q = manualQueue
      manualQueue = []
      for (const cb of q) { try { cb(mnow) } catch (err) { console.error(err) } }
      window.parent?.postMessage({ type: 'sketch:stepped', id: m.id }, '*')
    })
  }
  window.requestAnimationFrame = (cb) => {
    if (manualClock) { manualQueue.push(cb); return manualQueue.length }
    if (paused) {
      heldRaf.push(cb)
      return heldRaf.length
    }
    if (!minInterval) return nativeRaf(cb)
    const gate = (now) => {
      if (!minInterval) return cb(now)
      let last = lastRun.get(cb)
      if (last === undefined) last = now - Math.random() * minInterval
      if (now - last >= minInterval - 2) {
        lastRun.set(cb, now)
        return cb(now)
      }
      lastRun.set(cb, last)
      nativeRaf(gate)
    }
    return nativeRaf(gate)
  }
  function setPaused(p) {
    if (p === paused) return
    paused = p
    if (!paused) {
      const held = heldRaf.splice(0)
      for (const cb of held) nativeRaf(cb)
    }
  }

  const beat = createBeatDetector()
  // Audio input sensitivity: `audioGain` scales the continuous audio bands
  // (louder = fuller drive), `audioSens` (0..1) loosens the beat detector.
  let audioGain = 1
  let audioSens = 0.5
  // Master switch for the sketch's *built-in* audio reactivity: when off, the
  // sketch's own default audio mappings and onBeat handlers are suppressed, so
  // you can wire your own input routings without the baked ones fighting.
  let audioReactive = true
  // External inputs, started lazily the first time a mapping uses them.
  const midi = createMidiInput()
  const leap = createLeapInput()
  const artnet = createArtnetInput()
  const remote = createRemoteInput()

  // --- param engine ------------------------------------------------------
  const schema = {}
  const base = {} // values as set by the sketch / viewer / scene
  const effective = {} // base + input modulation, what sketches read
  const actions = {} // { name: callback } for `type:'action'` param buttons
  let mappings = []
  const defaultMappings = [] // the sketch's own rt.mapInput() calls, for auto-map
  // Patch loads effect iframes with ?nomap=1 so they start with no reactivity
  // until the user opts in (Auto-map button); the defaults are still remembered.
  const noDefaultMap = urlParams.get('nomap') === '1'
  let announced = false
  // Arbitrary serializable sketch state (beyond scalar params) that rides along
  // with scenes/patches — e.g. a curves editor's control points. The sketch
  // registers a restore handler with rt.onState and pushes updates via
  // rt.setState; the host captures it from ready/`sketch:state` and hands it
  // back in `sketch:apply-scene`.
  let sceneState = null
  let onStateCb = null

  const mouse = { x: 0.5, y: 0.5 }
  window.addEventListener('pointermove', (e) => {
    mouse.x = e.clientX / window.innerWidth
    mouse.y = 1 - e.clientY / window.innerHeight
  })
  // Touch: the first finger's position + a held flag (distinct from mouse so a
  // touch surface can be mapped separately from a hovering cursor).
  const touch = { x: 0.5, y: 0.5, down: 0 }
  const setTouch = (e) => {
    const t = e.touches[0]
    if (!t) return
    touch.x = t.clientX / window.innerWidth
    touch.y = 1 - t.clientY / window.innerHeight
    touch.down = 1
  }
  window.addEventListener('touchstart', setTouch, { passive: true })
  window.addEventListener('touchmove', setTouch, { passive: true })
  window.addEventListener('touchend', (e) => {
    if (e.touches.length === 0) touch.down = 0
  })

  // Device motion (accelerometer + gyroscope): tilt.x/y are orientation, shake
  // is acceleration magnitude. Enabled lazily when a tilt/shake mapping is used
  // (iOS needs a permission gesture — handled by a mounted button).
  const motion = { x: 0.5, y: 0.5, shake: 0 }
  let motionStarted = false
  let motionOk = false // a real sensor event has arrived
  let motionFallback = false // no sensor → tilt.x/y follow the mouse instead
  function startMotion() {
    if (motionStarted) return
    motionStarted = true
    window.addEventListener('deviceorientation', (e) => {
      if (e.gamma == null && e.beta == null) return
      motionOk = true
      if (e.gamma != null) motion.x = clamp(0.5 + e.gamma / 90, 0, 1) // left–right
      if (e.beta != null) motion.y = clamp(0.5 + e.beta / 90, 0, 1) // front–back
    })
    window.addEventListener('devicemotion', (e) => {
      const a = e.acceleration || e.accelerationIncludingGravity
      if (a && (a.x != null || a.y != null || a.z != null)) {
        motionOk = true
        const mag = Math.hypot(a.x || 0, a.y || 0, a.z || 0)
        motion.shake = Math.max(motion.shake, Math.min(1, mag / 22))
      }
    })
    // Many machines (laptops/desktops) have no motion sensor, so the events
    // never fire and a tilt mapping looks broken. If nothing arrives shortly,
    // fall back to steering tilt.x/y with the mouse so the mapping is usable.
    setTimeout(() => {
      if (!motionOk && !preview) {
        motionFallback = true
        showToast('No motion sensor — tilt follows the mouse')
      }
    }, 1600)
  }
  function enableMotion() {
    const DOE = window.DeviceOrientationEvent
    const DME = window.DeviceMotionEvent
    // iOS 13+ gates the sensors behind a permission request from a user gesture.
    const needsPrompt =
      (DOE && typeof DOE.requestPermission === 'function') ||
      (DME && typeof DME.requestPermission === 'function')
    if (needsPrompt) {
      mountMotionButton(async () => {
        try {
          if (DOE && typeof DOE.requestPermission === 'function') await DOE.requestPermission()
          if (DME && typeof DME.requestPermission === 'function') await DME.requestPermission()
          startMotion()
          return true
        } catch {
          return false
        }
      })
    } else {
      startMotion()
    }
  }

  // Low-frequency oscillators for the osc.* input sources (0..1, 4 s period).
  const OSC_PERIOD = 4000
  let oscHoldIdx = -1
  let oscHoldVal = Math.random()
  function oscVal(kind, now) {
    const ph = (now % OSC_PERIOD) / OSC_PERIOD // 0..1
    switch (kind) {
      case 'sine': return 0.5 + 0.5 * Math.sin(ph * Math.PI * 2)
      case 'triangle': return 1 - Math.abs(2 * ph - 1)
      case 'saw': return ph
      case 'square': return ph < 0.5 ? 1 : 0
      case 'random': {
        const idx = Math.floor(now / OSC_PERIOD)
        if (idx !== oscHoldIdx) { oscHoldIdx = idx; oscHoldVal = Math.random() }
        return oscHoldVal
      }
    }
    return 0
  }
  let midiPreset = ''
  try { midiPreset = new URLSearchParams(location.search).get('midipreset') || '' } catch { /* ignore */ }
  function sourceValue(source, now) {
    // Legacy alias: 'beat.*' was renamed to 'audio.*'; old saved scenes and
    // mappings keep working.
    const s = source.startsWith('beat.') ? 'audio.' + source.slice(5) : source
    // Numbered families: any midi.ccN / artnet.chN resolves, not just the few
    // listed in INPUT_SOURCES.
    if (s.startsWith('midi.cc')) return midi.state.cc[parseInt(s.slice(7), 10)] ?? 0
    if (midiPreset && s.startsWith('midi.')) {
      const cc = midiAliasCC(midiPreset, s) // midi.fader3 etc. under the chosen controller preset
      if (cc !== undefined) return midi.state.cc[cc] ?? 0
    }
    if (s.startsWith('artnet.ch')) return artnet.state.ch[parseInt(s.slice(9), 10) - 1] ?? 0
    if (s.startsWith('remote.')) return remote.state[s.slice(7)] ?? 0 // phone / OSC (any key)
    const aud = (x) => Math.min(1, x * audioGain) // input sensitivity on the bands
    switch (s) {
      case 'audio.pulse': return beat.state.pulse
      case 'audio.level': return aud(beat.state.level)
      case 'audio.low': return aud(beat.state.low)
      case 'audio.mid': return aud(beat.state.mid)
      case 'audio.high': return aud(beat.state.high)
      case 'audio.volume': return aud(beat.state.volume)
      case 'audio.centroid': return beat.state.centroid // a ratio, not a level
      case 'audio.flux': return aud(beat.state.flux)
      case 'mouse.x': return mouse.x
      case 'mouse.y': return mouse.y
      case 'touch.x': return touch.x
      case 'touch.y': return touch.y
      case 'touch.down': return touch.down
      case 'tilt.x': return motionFallback ? mouse.x : motion.x
      case 'tilt.y': return motionFallback ? mouse.y : motion.y
      case 'shake': return motion.shake
      case 'time.sin': return 0.5 + 0.5 * Math.sin(now * 0.001 * Math.PI * 0.2) // 10 s period
      case 'osc.sine':
      case 'osc.triangle':
      case 'osc.saw':
      case 'osc.square':
      case 'osc.random': return oscVal(s.slice(4), now)
      case 'midi.note': return midi.state.note
      case 'midi.velocity': return midi.state.velocity
      case 'leap.x': return leap.state.x
      case 'leap.y': return leap.state.y
      case 'leap.z': return leap.state.z
      case 'leap.pinch': return leap.state.pinch
      case 'leap.grab': return leap.state.grab
      default: return 0
    }
  }

  // A sensible smoothing default for an auto-declared mapping, by source type.
  // Impulse-y sources (a beat pulse, an onset, a shake) should stay punchy;
  // continuous but noisy ones (raw audio bands, loudness) want real inertia so
  // the reaction glides instead of chattering. Already-smooth sources (an LFO)
  // need none.
  function defaultSmooth(source) {
    if (source === 'time.sin' || source.startsWith('osc.')) return 0 // keep the waveform crisp
    if (/^(audio\.pulse|audio\.flux|shake|touch\.down|midi\.note)$/.test(source)) return 0.3
    if (source.startsWith('audio.')) return 0.75 // level/low/mid/high/volume/centroid
    if (source.startsWith('midi.')) return 0.4
    return 0.5 // mouse/touch position, tilt, leap, artnet
  }

  // Per-mapping smoothed source values (keyed by source→param) so a mapping's
  // `smooth` (0..1, inertia) makes live input glide instead of jumping.
  const smoothed = new Map()
  function applyModulation(now) {
    for (const name in base) effective[name] = base[name]
    for (const m of mappings) {
      const def = schema[m.param]
      if (!def || typeof def.min !== 'number') continue
      // gate / curve response shaping, then smoothing, then the (optionally
      // centred) contribution — see ./mapping.js
      let v = shapeSource(sourceValue(m.source, now), m)
      const sm = m.smooth ?? 0
      if (sm > 0) {
        const key = m.source + '>' + m.param
        const prev = smoothed.get(key)
        v = prev == null ? v : prev * sm + v * (1 - sm)
        smoothed.set(key, v)
      }
      effective[m.param] = applyMapping(effective[m.param], v, m, def)
    }
  }

  function setMappings(next) {
    mappings = (next ?? []).filter((m) => m && m.source && m.param)
    if (preview) return
    if (mappings.some((m) => m.source.startsWith('audio.') || m.source.startsWith('beat.')))
      mountMicButton(beat)
    if (mappings.some((m) => m.source.startsWith('tilt.') || m.source === 'shake')) enableMotion()
    // External inputs connect lazily, only when something maps them.
    if (mappings.some((m) => m.source.startsWith('midi.'))) midi.start()
    if (mappings.some((m) => m.source.startsWith('leap.'))) leap.start()
    if (mappings.some((m) => m.source.startsWith('artnet.'))) artnet.start()
    if (mappings.some((m) => m.source.startsWith('remote.'))) remote.start()
  }

  function readyMsg() {
    return {
      type: 'sketch:ready', schema, values: { ...base },
      mappings: [...mappings], defaultMappings: [...defaultMappings],
      audio: { gain: audioGain, sens: audioSens, reactive: audioReactive },
      state: sceneState,
    }
  }
  const isAudioSrc = (s) => s.startsWith('audio.') || s.startsWith('beat.')
  // Toggle the built-in reactivity: off drops the sketch's *default* audio
  // mappings (leaving any you added), on restores the missing ones. onBeat is
  // gated separately so the sketch's own beat handlers go quiet too.
  function setAudioReactive(on) {
    if (on === audioReactive) return
    audioReactive = on
    if (!on) {
      setMappings(mappings.filter((m) => !(isAudioSrc(m.source) && defaultMappings.some((d) => d.source === m.source && d.param === m.param))))
    } else {
      const missing = defaultMappings.filter((d) => isAudioSrc(d.source) && !mappings.some((m) => m.source === d.source && m.param === d.param))
      setMappings([...mappings, ...missing])
    }
  }
  function applyAudio(msg) {
    if (typeof msg.gain === 'number') audioGain = Math.max(0, Math.min(6, msg.gain))
    if (typeof msg.reactive === 'boolean') setAudioReactive(msg.reactive)
    if (typeof msg.sens === 'number') {
      audioSens = Math.max(0, Math.min(1, msg.sens))
      // higher sensitivity → lower threshold & noise floor, so beats trip easily
      beat.configure({ threshold: 1.6 - audioSens * 0.54, minEnergy: 0.2 - audioSens * 0.18 })
    }
  }
  // --- phone / OSC remote bridge ---------------------------------------------
  // The standalone viewer publishes its param schema to the local relay so the
  // phone controller auto-follows the current sketch, and applies the values it
  // sends back. Gated to the standalone viewer (Patch's preview iframes never
  // publish) and to the local relay origin (never the deployed https site).
  // See scripts/remote-server.mjs.
  function isLanHttp() {
    if (location.protocol !== 'http:') return false
    const h = location.hostname
    return h === 'localhost' || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)
  }
  const remoteOn = !preview && urlParams.get('remote') !== '0' && (urlParams.get('remote') === '1' || isLanHttp())
  function remoteSchemaMsg() {
    const list = Object.entries(schema).map(([name, sp]) => ({
      name, label: sp.label ?? name, type: sp.type ?? 'range',
      min: sp.min ?? 0, max: sp.max ?? 1, step: sp.step ?? 0.01, options: sp.options ?? null,
      value: base[name] ?? sp.value ?? 0,
    }))
    return { type: 'schema', title: document.title || 'Sketch', params: list }
  }
  let remoteInit = false
  function initRemote() {
    if (remoteInit || !remoteOn) return
    remoteInit = true
    remote.start()
    remote.onMessage((m) => {
      if (m.type === 'set-param' && m.name in base) {
        base[m.name] = m.value
        applyModulation(performance.now())
        remote.send({ type: 'param', name: m.name, value: m.value }) // sync other phones
      } else if (m.type === 'hello') {
        remote.send(remoteSchemaMsg())
      }
    })
    remote.send(remoteSchemaMsg())
  }

  // OSC / MIDI "learn": snapshot the live controllers, then report the first one
  // that moves past a threshold so the host can bind it to a param. Catches both
  // remote.* (phone / OSC) and midi.ccN.
  let learning = false, learnBase = null
  function controllerValues() {
    const out = {}
    for (const k in remote.state) out['remote.' + k] = remote.state[k]
    for (const k in midi.state.cc) out['midi.cc' + k] = midi.state.cc[k]
    return out
  }
  function startLearn() { remote.start(); midi.start(); learnBase = controllerValues(); learning = true }
  function scanLearn() {
    if (!learning) return
    const cur = controllerValues()
    let best = null, bestD = 0.12 // ignore idle jitter; a real move clears this
    for (const k in cur) { const d = Math.abs(cur[k] - (learnBase[k] ?? 0)); if (d > bestD) { bestD = d; best = k } }
    if (best) { learning = false; window.parent?.postMessage({ type: 'sketch:learned', source: best }, '*') }
  }

  // `sketch:loaded` — sent once the sketch has *rendered* its first frames (and
  // released any rt.holdLoad() promises). `sketch:ready` fires much earlier, at
  // rt.params() time, before shaders compile or assets upload; a host that wants
  // to know the GPU state is warm (Patch's cue standby) waits for this instead.
  const LOADED_FRAMES = 3
  let tickCount = 0, loadHolds = 0, loadedSent = false
  // rt.phase(): per-key accumulators advanced by the last rt.tick's frame time
  let tickNow = 0, tickDt = 0
  const phases = new Map()
  function checkLoaded() {
    if (loadedSent || loadHolds > 0 || tickCount < LOADED_FRAMES) return
    loadedSent = true
    // let the last frame actually present before we report (rAF never fires in a
    // hidden tab, so a short timer backs it up)
    let done = false
    const send = () => { if (done) return; done = true; window.parent?.postMessage({ type: 'sketch:loaded' }, '*') }
    requestAnimationFrame(send)
    setTimeout(send, 120)
  }

  function announce() {
    if (announced) return
    announced = true
    queueMicrotask(() => { window.parent?.postMessage(readyMsg(), '*'); initRemote() })
  }

  window.addEventListener('message', (e) => {
    const msg = e.data
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'sketch:set-param' && msg.name in base) {
      base[msg.name] = msg.value
      applyModulation(performance.now())
    } else if (msg.type === 'sketch:set-mappings') {
      setMappings(msg.mappings)
    } else if (msg.type === 'sketch:set-audio') {
      applyAudio(msg)
    } else if (msg.type === 'sketch:apply-scene') {
      for (const [k, v] of Object.entries(msg.values ?? {})) if (k in base) base[k] = v
      setMappings(msg.mappings)
      if (msg.audio) applyAudio(msg.audio)
      if (msg.state !== undefined) { sceneState = msg.state; onStateCb?.(msg.state) }
      applyModulation(performance.now())
    } else if (msg.type === 'sketch:set-state') {
      // host pushes serializable state (e.g. Patch's curve editor) into the sketch
      sceneState = msg.state; onStateCb?.(msg.state)
    } else if (msg.type === 'sketch:beat') {
      // A host (Patch) wired an Input node to this effect's beat trigger — fire
      // a manual beat so beat-driven sketches pulse from any input source.
      beat.trigger(typeof msg.energy === 'number' ? msg.energy : 1)
    } else if (msg.type === 'input:beat' && msg.state) {
      // A parent compositor (Mixer/Patch) runs its own mic and feeds beat
      // state into embedded layers, which run in preview mode without their
      // own mic button. Pulse stays locally-driven via trigger()+decay.
      Object.assign(beat.state, msg.state)
      if (msg.beat) beat.trigger(msg.energy ?? 1)
    } else if (msg.type === 'sketch:announce') {
      // A host that missed the one-shot sketch:ready (it can race the host's
      // iframe bookkeeping) asks us to say it again with the current state.
      window.parent?.postMessage(readyMsg(), '*')
      if (loadedSent) window.parent?.postMessage({ type: 'sketch:loaded' }, '*')
    } else if (msg.type === 'sketch:action') {
      actions[msg.name]?.()
    } else if (msg.type === 'sketch:pause') {
      setPaused(!!msg.paused)
    } else if (msg.type === 'sketch:throttle') {
      // fps <= 0 or >= the display rate removes the cap
      const f = Number(msg.fps)
      minInterval = f > 0 && f < 58 ? 1000 / f : 0
    } else if (msg.type === 'sketch:learn') {
      startLearn()
    } else if (msg.type === 'sketch:learn-cancel') {
      learning = false
    } else if (msg.type === 'sketch:auto-map') {
      // apply the sketch's own default input mappings on demand
      setMappings([...defaultMappings])
      window.parent?.postMessage(
        { type: 'sketch:ready', schema, values: { ...base }, mappings: [...mappings], defaultMappings: [...defaultMappings] },
        '*',
      )
    }
  })

  // When built-in audio reactivity is switched off, the sketch-facing beat view
  // reports neutral values, so effects that read rt.beat.state.* directly in
  // their loop go calm too — not just their default mappings and onBeat. The
  // raw beat.state is untouched, so any input mapping the user wires (read via
  // sourceValue) keeps receiving live audio.
  const neutralBeat = { active: false, level: 0, pulse: 0, low: 0, mid: 0, high: 0, volume: 0, centroid: 0.5, flux: 0 }
  const beatView = new Proxy(beat, {
    get(target, key) {
      if (key === 'state') return audioReactive ? target.state : neutralBeat
      if (key === 'onBeat') return (cb) => target.onBeat((e) => { if (audioReactive) cb(e) })
      if (key === 'getSpectrum') return () => (audioReactive ? target.getSpectrum() : null)
      const v = target[key]
      return typeof v === 'function' ? v.bind(target) : v
    },
  })

  return {
    pixelRatio: quality.pixelRatio,
    detail: quality.detail,
    beat: beatView,

    // Seeded randomness for generative variation (see note above).
    seed,
    rng,
    random: (min = 0, max = 1) => min + (max - min) * rng(),
    pick: (arr) => arr[Math.floor(rng() * arr.length)],

    onBeat(cb) {
      if (!preview) mountMicButton(beat)
      // gated by the built-in-reactivity switch, so turning it off quiets the
      // sketch's own beat response too (not just its default mappings)
      beat.onBeat((e) => { if (audioReactive) cb(e) })
    },

    // Opt in to accelerometer/gyro without a mapping (prompts on iOS).
    enableMotion() {
      if (!preview) enableMotion()
    },
    motion,
    // Art-Net DMX input: { ch (0..1 per channel), at (time of the last frame) }
    artnet: artnet.state,
    // the live input mappings (defaults + the user's) and the unmodulated values
    get mappings() { return mappings },
    get values() { return { ...base } },

    params(def) {
      const view = {}
      for (const [name, spec] of Object.entries(def)) {
        schema[name] = spec
        if (spec.type === 'action') continue // a button, not a stored value
        base[name] = spec.value
        effective[name] = spec.value
        Object.defineProperty(view, name, { get: () => effective[name], enumerable: true })
      }
      announce()
      return view
    },

    // Let a sketch update its own param values (e.g. a "species" preset select
    // that loads defaults into the rest of the controls) and re-sync the host
    // controls panel so the sliders/pickers reflect the new values.
    setParams(obj) {
      for (const [k, v] of Object.entries(obj)) {
        if (k in base) { base[k] = v; effective[k] = v }
      }
      applyModulation(performance.now())
      if (announced) window.parent?.postMessage(readyMsg(), '*')
    },

    // Register a handler for a `type:'action'` param — the controls panel shows
    // it as a button that fires this callback (e.g. "Load model…").
    onAction(name, cb) { actions[name] = cb },

    // Arbitrary serializable state that saves/restores with scenes & patches,
    // beyond the scalar params — e.g. a curve editor's control points.
    // rt.setState(obj) publishes it to the host; rt.onState(cb) restores it.
    setState(obj) {
      sceneState = obj
      if (announced) { try { window.parent?.postMessage({ type: 'sketch:state', state: obj }, '*') } catch {} }
    },
    onState(cb) { onStateCb = cb; if (sceneState != null) cb(sceneState) },
    get state() { return sceneState },

    // rt.mapInput(source, param, amount, smooth)  — or pass options as the 4th
    // argument: rt.mapInput('mouse.x', 'lookX', 1, { center: true, smooth: 0.2 })
    // (center: the source's midpoint is no change — see ./mapping.js).
    mapInput(source, param, amount = 0.5, opts) {
      const o = opts !== null && typeof opts === 'object' ? opts : { smooth: opts }
      // Default mappings used to run with no inertia (smooth 0), so the param
      // snapped to the raw input every frame — visibly jumpy, especially in
      // Autopilot where every layer reacts to the shared mic at once. Give
      // each a source-appropriate smoothing unless the caller overrides it.
      const m = { source, param, amount, smooth: o.smooth ?? defaultSmooth(source) }
      if (o.center) m.center = true
      defaultMappings.push(m)
      if (!noDefaultMap) setMappings([...mappings, { ...m }])
    },

    // Delay `sketch:loaded` until a promise settles — for sketches that fetch
    // models/textures or compile shaders asynchronously (e.g. three's
    // renderer.compileAsync). Call before the first frame.
    holdLoad(promise) {
      loadHolds++
      Promise.resolve(promise).catch(() => {}).finally(() => { loadHolds--; checkLoaded() })
    },

    // Integrated phase: adds rate × (seconds since the previous tick) to the
    // key's accumulator, at most once per tick, and returns it.
    phase(key, rate) {
      let p = phases.get(key)
      if (!p) { p = { v: 0, tick: -1 }; phases.set(key, p) }
      if (p.tick !== tickCount) { p.tick = tickCount; p.v += rate * tickDt }
      return p.v
    },

    tick(now = performance.now()) {
      // frame time for rt.phase(), capped so a backgrounded tab doesn't leap
      tickDt = tickNow ? Math.min(0.25, Math.max(0, (now - tickNow) / 1000)) : 0
      tickNow = now
      tickCount++
      checkLoaded()
      fpsTick?.(now)
      reportFps(now)
      beat.update(now)
      motion.shake *= 0.9 // shake decays like beat.pulse
      scanLearn()
      applyModulation(now)
    },
  }
}
