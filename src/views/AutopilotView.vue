<script setup>
/**
 * Autopilot — a hands-free tour that *evolves* a mix instead of dealing whole
 * new scenes: a persistent stack of 1–3 blend-composited effect layers
 * (often capped by a filter fed the live composite below) is mutated one
 * move at a time — replace a layer, add one, drop one, swap the filter,
 * restyle a blend. Every incoming sketch warms up invisibly until it has
 * announced itself and rendered frames, then crossfades in while only its
 * counterpart fades out — the rest of the network never stops.
 *
 * Routing is perf-aware: each sketch's measured performance score
 * (src/registry/perf.json, `npm run perf`) becomes a cost, the stack keeps
 * its total under a budget, and the FPS watchdog degrades gracefully —
 * first thinning the most expensive layer, then swapping in cheap sketches —
 * rather than cutting to a new scene.
 */
import { ref, reactive, computed, onMounted, onBeforeUnmount } from 'vue'
import { useRouter } from 'vue-router'
import { useSketchStore } from '../stores/sketches'
import { useSettingsStore } from '../stores/settings'
import TourOverlay from '../components/TourOverlay.vue'
import { createBeatDetector } from '../../sketches/_lib/beat.js'
import { INPUT_SOURCES } from '../../sketches/_lib/runtime.js'
import perfScores from '../registry/perf.json'
import { traitsOf } from '../registry/traits'
import { FILTER_SLUGS } from '../registry/filters'
import { handOffToPatch } from '../lib/mixToPatch'
import { StackThrottle } from '../lib/stackScheduler.js'
import { mediaLibrary, mediaById, sharedCameraOn, sharedCameraStream, startSharedCamera, stopSharedCamera } from '../stores/media'
import { isLog, toPos, fromPos, tidy } from '../../sketches/_lib/paramScale.js'

const router = useRouter()
const store = useSketchStore()
const settings = useSettingsStore()
const BLENDS = [
  'screen', 'lighten', 'overlay', 'soft-light', 'hard-light',
  'color-dodge', 'difference', 'exclusion', 'hue', 'color', 'luminosity',
]
// The full set of eligible effects; the picker below narrows to those the
// user has ticked on (an empty enabled-set means "all").
const allEffects = computed(() =>
  store.sketches.filter(
    (s) => s.embed && !s.standalone && !FILTER_SLUGS.includes(s.slug) && s.slug !== 'bright-waves-logo',
  ),
)
// The pool Autopilot picks from is the app-wide effect selection (shared with
// the Randomize feature), configurable here or on the Settings page.
const effectPool = computed(() => settings.filterToPool(allEffects.value))
const filterPool = computed(() =>
  store.sketches.filter((s) => s.embed && !s.standalone && FILTER_SLUGS.includes(s.slug)),
)

// --- settings (persisted) ---------------------------------------------------
const SET_KEY = 'sketchbook-autopilot'
const savedSet = (() => {
  if (!settings.persistEditors) return {}
  try {
    return JSON.parse(localStorage.getItem(SET_KEY)) ?? {}
  } catch {
    return {}
  }
})()
const dwell = ref(savedSet.dwell ?? 25) // seconds between routing moves
// Dwell stops: fine (5 s) steps down low, growing to coarse (30 s) steps up
// high — a log-ish spread so you can dial anything from a snappy 5 s to a
// languid 6-minute hold. The slider rides an index into this so the spacing is
// even on screen while the seconds ramp up.
const DWELL_STOPS = [5, 10, 15, 20, 25, 30, 40, 50, 60, 75, 90, 110, 130, 150, 180, 210, 240, 270, 300, 330, 360]
const dwellIdx = computed({
  get() {
    let best = 0, bd = Infinity
    DWELL_STOPS.forEach((s, i) => { const d = Math.abs(s - dwell.value); if (d < bd) { bd = d; best = i } })
    return best
  },
  set(i) { dwell.value = DWELL_STOPS[Math.max(0, Math.min(DWELL_STOPS.length - 1, Math.round(i)))] },
})
const lowSkip = ref(savedSet.lowSkip ?? true)
const fpsFloor = ref(savedSet.fpsFloor ?? 15)
const perfBudget = ref(savedSet.perfBudget ?? 12)
const resolution = ref(savedSet.resolution ?? 'high') // low | medium | high | native
const showNotes = ref(savedSet.showNotes ?? true) // the change title-card in the corner
const evolveOptions = ref(savedSet.evolveOptions ?? true) // auto-drift each layer's own params
// Live sources: fold the shared camera (only while it's on) and the media
// library into the show as filter feeds, and switch on each sketch's own
// audio mappings while the mic is live. Each is gated on the source being
// actually available, so nothing changes until you turn a source on.
const useCamera = ref(savedSet.useCamera ?? true)
const useMedia = ref(savedSet.useMedia ?? true)
const useAudioMap = ref(savedSet.useAudioMap ?? true)
// Which layer/node types the router is allowed to reach for. Effects are the
// base and always on; filters, live camera, media clips and text captions can
// each be switched off so the show only uses the node types you want.
const useFilters = ref(savedSet.useFilters ?? true)
const useText = ref(savedSet.useText ?? false)
const useGeo = ref(savedSet.useGeo ?? false) // 3D geometry overlay
const usePolygon = ref(savedSet.usePolygon ?? false) // a coloured polygon shape node
const useMask = ref(savedSet.useMask ?? false) // clip the whole mix to a polygon
const usePortal = ref(savedSet.usePortal ?? false) // picture-in-picture / kaleidoscope
// Smooth changes: route every committed change through a final blend step — a
// frozen snapshot of the outgoing composite laid over the top and cross-faded
// out — so even hard swaps (feed switch, restyle, a whole new branch) dissolve
// instead of cutting. Like a crossfade on the master out.
const smoothChanges = ref(savedSet.smoothChanges ?? true)
// How the show evolves over time. Each mode shapes which effects get strung
// together, how many layers stack, and the cadence of change — see the helpers
// further down. "Evolve" is the original one-move-at-a-time behaviour.
const evolveMode = ref(savedSet.evolveMode ?? 'Evolve')
const EVOLVE_MODES = ['Evolve', 'Curated', 'Energy arc', 'Calm ambient', 'Beat-synced', 'Chaos']
const MODE_BLURB = {
  'Evolve': 'One move at a time — the original steady, ever-changing drift.',
  'Curated': 'Strings together effects that share an element for a coherent look.',
  'Energy arc': 'Builds energy to a peak (busier, more energetic) then releases to calm.',
  'Calm ambient': 'Few layers, gentle calm effects, slow changes.',
  'Beat-synced': 'Changes land on the music — needs the mic on to sync.',
  'Chaos': 'Fast, dense, high-churn — throws everything at the wall.',
}
const playing = ref(true)
// The rendered view stays clean: every control lives inside one panel opened
// from a single, unobtrusive corner button — nothing else overlays the visuals.
const panelOpen = ref(false)
// Collapsible drawer sections (persisted so the drawer opens how you left it).
const sections = reactive(savedSet.sections ?? { mix: true, settings: true, effects: false, layers: true })
function toggleSection(k) { sections[k] = !sections[k]; persistSettings() }
function persistSettings() {
  if (!settings.persistEditors) return
  localStorage.setItem(SET_KEY, JSON.stringify({
    dwell: dwell.value, lowSkip: lowSkip.value, fpsFloor: fpsFloor.value, perfBudget: perfBudget.value,
    resolution: resolution.value, evolveMode: evolveMode.value, showNotes: showNotes.value,
    evolveOptions: evolveOptions.value, sections: { ...sections },
    useCamera: useCamera.value, useMedia: useMedia.value, useAudioMap: useAudioMap.value,
    useFilters: useFilters.value, useText: useText.value,
    useGeo: useGeo.value, usePolygon: usePolygon.value, useMask: useMask.value, usePortal: usePortal.value,
    smoothChanges: smoothChanges.value,
  }))
}
function toggleEffect(slug) {
  settings.toggleEffect(slug, allEffects.value.map((s) => s.slug))
  // If you just unchecked an effect that's currently on screen, don't yank it —
  // queue it to be swapped out on the next move and never routed back in.
  if (!settings.isEffectEnabled(slug)) {
    delete paramCache[slug] // removed from rotation → forget its cached options
    if (liveLayers().some((l) => l.slug === slug)) { swapOutQueue.add(slug); say(`${titleOf(slug)} will swap out next`) }
  } else {
    swapOutQueue.delete(slug) // re-checked → allow it back
  }
}

// Forget per-slug state (cached options, learned interest, stale disabled-set
// entries) for effects that no longer exist — a sketch that was removed or
// renamed shouldn't leave its options persisting in Autopilot / Settings.
function pruneStaleOptions() {
  const valid = new Set(store.sketches.map((s) => s.slug))
  for (const slug of Object.keys(paramCache)) if (!valid.has(slug)) delete paramCache[slug]
  let changed = false
  for (const slug of Object.keys(interest)) if (!valid.has(slug)) { delete interest[slug]; changed = true }
  if (changed && settings.persistEditors) localStorage.setItem(INTEREST_KEY, JSON.stringify(interest))
  settings.pruneEffectOff(valid)
}

// --- perf-aware routing ------------------------------------------------------
// A sketch's cost is roughly "what fraction of a frame it eats": a perf
// score of 100 costs 1 unit, 50 costs 2, 12 costs 8… The stack's total cost
// stays under the budget, so one heavy sketch runs alone while cheap ones
// stack three deep.
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)]
const chance = (p) => Math.random() < p
function cost(slug) {
  const s = perfScores[slug]
  if (!s) return 4
  return Math.min(12, Math.max(1, Math.round(100 / Math.max(s, 8))))
}

// --- the living stack --------------------------------------------------------
// Layer: { id, slug, kind, blend, opacity, seed, state, replaces }
//   state: 'warming' (mounted, invisible, booting) → 'live' → 'dying'
const stack = reactive([])
let nextId = 1
const recent = [] // recently retired slugs — avoid immediate repeats
const readyWins = new WeakSet()

// Slugs the user unchecked while they were live: they're never swapped IN, and
// the router swaps them OUT at the next opportunity rather than leaving them up.
const swapOutQueue = reactive(new Set())
// A user-planned next move: pick a live layer to swap and (optionally) preview
// the incoming sketch's name before it actually happens.
const plannedNext = ref(null) // { targetId, slug } | null
// Cache each sketch's tweaked params/mappings by slug so back/forward and full
// rerolls restore the options you set instead of resetting to defaults.
const paramCache = {}
// A short grace window after start / any (re)build during which the FPS
// watchdog holds off — effects are still loading and would be culled unfairly.
let settleUntil = 0

// --- learned interest --------------------------------------------------------
// Autopilot learns what you like from what you keep vs. skip: a layer you let
// play accrues weight, one you skip past quickly loses it, and the router then
// favours the higher-weighted sketches. Persisted, so the taste carries over.
const INTEREST_KEY = 'sketchbook-autopilot-interest'
const interest = (() => {
  if (!settings.persistEditors) return {}
  try {
    return JSON.parse(localStorage.getItem(INTEREST_KEY)) ?? {}
  } catch {
    return {}
  }
})()
let interestSaveTimer = 0
function weightOf(slug) {
  return interest[slug] ?? 1
}
function noteEngagement(slug, liveMs) {
  const d = Math.max(1, dwell.value) * 1000
  let w = weightOf(slug)
  if (liveMs < d * 0.5) w *= 0.9 // gone before it settled in → less wanted
  else if (liveMs > d * 1.4) w *= 1.08 // left running → more wanted
  else return
  interest[slug] = Math.min(4, Math.max(0.2, +w.toFixed(3)))
  clearTimeout(interestSaveTimer)
  if (!settings.persistEditors) return
  interestSaveTimer = setTimeout(() => localStorage.setItem(INTEREST_KEY, JSON.stringify(interest)), 500)
}
// Weighted random pick, biased by learned interest.
function weightedPick(arr) {
  if (!arr.length) return undefined
  let total = 0
  for (const s of arr) total += weightOf(s.slug)
  let r = Math.random() * total
  for (const s of arr) {
    r -= weightOf(s.slug)
    if (r <= 0) return s
  }
  return arr[arr.length - 1]
}
const frames = new Map() // layer id -> iframe element
const note = ref('')
let noteTimer = 0
function say(text) {
  if (!showNotes.value) return
  note.value = text
  clearTimeout(noteTimer)
  noteTimer = setTimeout(() => (note.value = ''), 3400)
}

function liveLayers() {
  return stack.filter((l) => l.state !== 'dying')
}
function stackCost() {
  return liveLayers().reduce((a, l) => a + cost(l.slug), 0)
}
function effectsOf(list = liveLayers()) {
  return list.filter((l) => l.kind === 'effect')
}
function filterOf() {
  return liveLayers().find((l) => l.kind === 'filter')
}

function srcFor(layer) {
  const s = store.bySlug(layer.slug)
  return s ? `${s.url}?preview=1&capture=1&quality=${resolution.value}&seed=${layer.seed}` : ''
}
function titleOf(slug) {
  return store.bySlug(slug)?.title ?? slug
}

// --- save the current mix as a Patch routing -------------------------------
// Turn the live stack into a node graph in the same format Patch loads:
// effect sources chained through Blend nodes, an optional Filter fed the
// composite, then Output. It lands in the shared saved-routings store so it
// shows up in Patch and the Library.
function buildMixGraph() {
  const layers = liveLayers()
  const effs = layers.filter((l) => l.kind === 'effect')
  const filt = layers.find((l) => l.kind === 'filter')
  if (!effs.length) return null
  const nodes = []
  const edges = []
  let id = 1
  const mk = (type, params, x, y) => { const n = { id: id++, type, x, y, params }; nodes.push(n); return n }
  // effect source nodes down the left
  const effNodes = effs.map((l, i) => mk('effect', { slug: l.slug }, 40, 60 + i * 150))
  // fold them together with blends: base, then blend each next on top
  let composite = effNodes[0]
  for (let i = 1; i < effNodes.length; i++) {
    const b = mk('blend', { mode: effs[i].blend === 'normal' ? 'source-over' : effs[i].blend, mix: effs[i].opacity ?? 1 }, 250 + i * 40, 60 + i * 150)
    edges.push({ from: composite.id, to: b.id, port: 0 })
    edges.push({ from: effNodes[i].id, to: b.id, port: 1 })
    composite = b
  }
  let tail = composite
  if (filt) {
    const f = mk('filter', { slug: filt.slug }, 480, 120)
    edges.push({ from: composite.id, to: f.id, port: 0 })
    tail = f
  }
  const out = mk('output', {}, 700, 160)
  edges.push({ from: tail.id, to: out.id, port: 0 })
  const name = `Autopilot: ${effs.map((l) => titleOf(l.slug)).join(' + ')}`.slice(0, 60)
  return { nodes, edges, links: [], name }
}
function saveAsPatch() {
  const g = buildMixGraph()
  if (!g) return
  const SAVED_KEY = 'sketchbook-patch-saved'
  let saved = []
  try { saved = JSON.parse(localStorage.getItem(SAVED_KEY)) || [] } catch {}
  saved.push({ id: Date.now().toString(36), name: g.name, nodes: g.nodes, edges: g.edges, links: [] })
  localStorage.setItem(SAVED_KEY, JSON.stringify(saved))
  say('saved as a patch')
}
// Jump to the Patch view with the current mix loaded, ready to edit by hand.
function editInPatch() {
  const g = buildMixGraph()
  if (!g) return
  handOffToPatch(g)
  router.push({ name: 'patch' })
}

// --- evolution-mode intelligence -------------------------------------------
// A build/release phase in [0,1] that rises then falls, driving "Energy arc".
function arcPhase() { return 0.5 + 0.5 * Math.sin(performance.now() * 0.00008) }
// The dominant element among the current live effects (for coherent stringing).
function dominantElement() {
  const counts = {}
  for (const l of effectsOf()) { const e = traitsOf({ slug: l.slug, tags: [] }).element; if (e) counts[e] = (counts[e] || 0) + 1 }
  let best = null, n = 0
  for (const k in counts) if (counts[k] > n) { n = counts[k]; best = k }
  return best
}
// Score a candidate sketch for the current mode: higher = a better next pick.
// This is the "intelligence" that strings a compelling show together.
function modeScore(s) {
  const t = traitsOf({ slug: s.slug, tags: [] })
  const mode = evolveMode.value
  if (mode === 'Curated') {
    // favour effects that cohere with the mix's dominant element, and lean
    // toward calmer companions so the composite stays legible
    const dom = dominantElement()
    let sc = 1
    if (dom && t.element === dom) sc += 1.5
    if (t.energy === 'calm') sc += 0.4
    return sc
  }
  if (mode === 'Energy arc') {
    // on the build, want energetic; on the release, want calm
    const build = arcPhase()
    return t.energy === 'energetic' ? 0.3 + build * 1.6 : 0.3 + (1 - build) * 1.6
  }
  if (mode === 'Calm ambient') return t.energy === 'calm' ? 2 : 0.25
  if (mode === 'Beat-synced' || mode === 'Chaos') return t.energy === 'energetic' ? 1.6 : 0.6
  return 1 // Evolve: neutral
}
// Weighted pick that folds the mode score into the learned-interest weight.
function modePick(arr) {
  if (!arr.length) return undefined
  let total = 0
  const w = arr.map((s) => { const x = weightOf(s.slug) * modeScore(s); total += x; return x })
  let r = Math.random() * total
  for (let i = 0; i < arr.length; i++) { r -= w[i]; if (r <= 0) return arr[i] }
  return arr[arr.length - 1]
}
// Per-mode target ceiling on how many effect layers stack.
function maxLayersForMode() {
  const m = evolveMode.value
  if (m === 'Calm ambient') return 2
  if (m === 'Chaos') return 3
  if (m === 'Energy arc') return arcPhase() > 0.6 ? 3 : 2
  return 3
}
// Per-mode seconds between changes: Chaos churns fast, Calm lingers, the arc
// quickens toward its energy peak. Beat-synced ignores this (beats drive it).
function effectiveDwell() {
  const m = evolveMode.value, base = dwell.value
  if (m === 'Chaos') return Math.round(Math.max(4, base * 0.4))
  if (m === 'Calm ambient') return Math.round(base * 1.4)
  if (m === 'Energy arc') return Math.round(Math.max(5, base * (1.4 - arcPhase() * 0.9)))
  return base
}

function pickSketch(pool, budgetLeft) {
  const inStack = new Set(stack.map((l) => l.slug))
  // Never route back in a slug the user just unchecked while it was live.
  const usable = pool.filter((s) => !swapOutQueue.has(s.slug))
  const fresh = usable.filter((s) => !inStack.has(s.slug) && !recent.includes(s.slug))
  let cands = fresh.filter((s) => cost(s.slug) <= budgetLeft)
  if (!cands.length) {
    // nothing fresh fits — fall back to the cheapest few available
    cands = usable
      .filter((s) => !inStack.has(s.slug))
      .sort((a, b) => cost(a.slug) - cost(b.slug))
      .slice(0, 5)
  }
  // modePick folds the current evolution mode's intelligence into the weighting.
  return modePick(cands)
}

function makeLayer(slug, kind, blend, opacity, locked = false) {
  return {
    id: nextId++,
    slug,
    kind,
    blend,
    opacity,
    locked,
    seed: ((Math.random() * 4294967296) >>> 0).toString(36),
    state: 'warming',
    replaces: null,
    occluded: false, // hidden behind an opaque filter — culled from the screen composite
    feed: null, // filters only: 'camera' | 'media:<id>' — a live source in place of the composite
    bornAt: performance.now(),
  }
}

// Insertion is position-aware and never reorders mounted layers (moving an
// iframe in the DOM reloads it): a base replacement slides UNDER the stack
// (hidden until the old base fades out), a mid replacement mounts directly
// above its target, adds go just below the filter, filters go on top.
function insertLayer(l, at) {
  if (at != null) stack.splice(at, 0, l)
  else {
    const fi = stack.findIndex((x) => x.kind === 'filter')
    if (l.kind === 'filter' || fi < 0) stack.push(l)
    else stack.splice(fi, 0, l)
  }
  return l
}

function retire(layer, after = 1600) {
  if (!layer || layer.state === 'dying') return
  // Score how long it got to play before being retired — the core skip signal.
  if (layer.liveAt) noteEngagement(layer.slug, performance.now() - layer.liveAt)
  layer.state = 'dying'
  if (!recent.includes(layer.slug)) recent.push(layer.slug)
  while (recent.length > 8) recent.shift()
  setTimeout(() => {
    const i = stack.findIndex((x) => x.id === layer.id)
    if (i >= 0) stack.splice(i, 1)
    pruneControls()
  }, after)
}

// --- routing moves -----------------------------------------------------------
// A locked layer is never touched by the router (or the watchdog).
function unlocked(list) { return list.filter((l) => !l.locked) }

function opReplace(target, preferSlug) {
  if (!target || target.locked) return false
  const freed = cost(target.slug)
  const pool = target.kind === 'filter' ? filterPool.value : effectPool.value
  let s = preferSlug ? pool.find((x) => x.slug === preferSlug) : null
  if (!s) s = pickSketch(pool, perfBudget.value - stackCost() + freed)
  if (!s) return false
  const ti = stack.findIndex((x) => x.id === target.id)
  const isBase = target.kind === 'effect' && ti === stack.findIndex((x) => x.kind === 'effect')
  const l = makeLayer(s.slug, target.kind, isBase ? 'normal' : target.blend, target.opacity)
  if (target.kind === 'filter') l.feed = target.feed // keep any live-source feed across the swap
  l.replaces = target.id
  insertLayer(l, isBase ? ti : ti + 1) // base slides underneath, others mount on top
  say(`${titleOf(target.slug)} → ${titleOf(s.slug)}`)
  return true
}
function opAdd() {
  const s = pickSketch(effectPool.value, perfBudget.value - stackCost())
  if (!s) return false
  insertLayer(makeLayer(s.slug, 'effect', pick(BLENDS), +(0.55 + Math.random() * 0.45).toFixed(2)))
  say(`adding ${titleOf(s.slug)}`)
  return true
}
function opRemove() {
  const eff = unlocked(effectsOf())
  if (effectsOf().length < 2 || !eff.length) return false
  const victim = eff[eff.length - 1]
  retire(victim)
  say(`removing ${titleOf(victim.slug)}`)
  return true
}
function opAddFilter() {
  if (!useFilters.value) return false
  const s = pickSketch(filterPool.value, perfBudget.value - stackCost())
  if (!s) return false
  const l = makeLayer(s.slug, 'filter', 'normal', 1)
  // When a live source is on, sometimes feed this filter the camera/clip
  // instead of the effect composite — a filtered camera/clip in the show.
  if (chance(0.5)) l.feed = pickFeed()
  insertLayer(l)
  say(l.feed ? `filter ${titleOf(s.slug)} · ${feedLabel(l.feed)}` : `adding filter ${titleOf(s.slug)}`)
  return true
}

// --- text captions: a lightweight overlay node the router can flash up -------
const WORDS = ['DREAM', 'FLOW', 'PULSE', 'GLOW', 'WAVE', 'BLOOM', 'DRIFT', 'ECHO', 'LUMEN', 'AURORA', 'STATIC', 'ORBIT', 'NEON', 'PRISM', 'VOID', 'SIGNAL', 'RIPPLE', 'HAZE', 'SPARK', 'MIRAGE', 'RADIANT', 'SUBLIME']
const textLayer = reactive({ show: false, text: '', x: 50, y: 50, size: 8, hue: 0, blend: 'normal', rot: 0, weight: 800 })
function opText() {
  if (!useText.value) return false
  if (textLayer.show && Math.random() < 0.35) { textLayer.show = false; say('caption off'); return true }
  textLayer.text = pick(WORDS)
  textLayer.x = 10 + Math.random() * 80
  textLayer.y = 16 + Math.random() * 66
  textLayer.size = 5 + Math.random() * 12
  textLayer.hue = Math.floor(Math.random() * 360)
  textLayer.rot = (Math.random() * 2 - 1) * 8
  textLayer.blend = pick(['normal', 'plus-lighter', 'difference', 'overlay', 'exclusion'])
  textLayer.weight = pick([400, 700, 900])
  textLayer.show = true
  say(`caption: ${textLayer.text}`)
  return true
}

// --- geometry / polygon / mask / portal overlay nodes ------------------------
// Decoupled overlay nodes that composite over (or clip) the iframe mix without
// touching the feed/occlusion/capture paths. Canvas nodes redraw in loop().
const geoEl = ref(null), portalEl = ref(null)
const geoLayer = reactive({ show: false, shape: 'Icosahedron', hue: 200, blend: 'plus-lighter', opacity: 0.85, x: 0.5, y: 0.5, scale: 1, spin: 1 })
const polyLayer = reactive({ show: false, clip: 'none', hue: 320, blend: 'overlay', opacity: 0.6 })
const maskLayer = reactive({ show: false, clip: 'none' })
const portalLayer = reactive({ show: false, mode: 'pip', x: 0.5, y: 0.5, scale: 0.34 })
const portalBuf = document.createElement('canvas')

// generate a clip-path polygon (viewport %) for a named shape at a random turn
function polyClip(n, rad, rot, inner) {
  const pts = [], count = inner ? n * 2 : n
  for (let i = 0; i < count; i++) {
    const a = rot + (i / count) * Math.PI * 2
    const r = inner && i % 2 ? inner : rad
    pts.push([50 + Math.cos(a) * r, 50 + Math.sin(a) * r * 1.3]) // *1.3 ~ correct for wide viewports
  }
  return 'polygon(' + pts.map((p) => `${p[0].toFixed(1)}% ${p[1].toFixed(1)}%`).join(', ') + ')'
}
function genClip() {
  const rot = Math.random() * Math.PI
  return pick([
    () => polyClip(3, 52, rot), () => polyClip(4, 52, rot), () => polyClip(5, 52, rot),
    () => polyClip(6, 52, rot), () => polyClip(5, 54, rot, 24), () => polyClip(8, 52, rot),
  ])()
}

// 3D wireframe skeletons for the geometry node (cached per shape)
const _geoCache = new Map()
function geoWire(shape) {
  if (_geoCache.has(shape)) return _geoCache.get(shape)
  const V = [], E = []
  const byDist = (t2) => { for (let i = 0; i < V.length; i++) for (let j = i + 1; j < V.length; j++) { const dx = V[i][0] - V[j][0], dy = V[i][1] - V[j][1], dz = V[i][2] - V[j][2]; if (dx * dx + dy * dy + dz * dz < t2) E.push([i, j]) } }
  if (shape === 'Icosahedron') { const t = 1.618; for (const v of [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]]) { const L = Math.hypot(v[0], v[1], v[2]); V.push([v[0] / L, v[1] / L, v[2] / L]) } byDist(1.2) }
  else if (shape === 'Octahedron') { V.push([1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]); byDist(2.2) }
  else if (shape === 'Tetra') { for (const v of [[1, 1, 1], [1, -1, -1], [-1, 1, -1], [-1, -1, 1]]) V.push([v[0] * 0.72, v[1] * 0.72, v[2] * 0.72]); for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) E.push([i, j]) }
  else if (shape === 'Torus') { const nu = 14, nv = 7, Rr = 0.72, tr = 0.3, g = []; for (let i = 0; i < nu; i++) { const u = (i / nu) * 6.2832, row = []; for (let j = 0; j < nv; j++) { const v = (j / nv) * 6.2832, cr = Rr + tr * Math.cos(v); row.push(V.length); V.push([cr * Math.cos(u), tr * Math.sin(v), cr * Math.sin(u)]) } g.push(row) } for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) { E.push([g[i][j], g[(i + 1) % nu][j]]); E.push([g[i][j], g[i][(j + 1) % nv]]) } }
  else if (shape === 'Knot') { const n = 64, idx = []; for (let i = 0; i < n; i++) { const a = (i / n) * 6.2832, r = 0.6 + 0.26 * Math.cos(3 * a); idx.push(V.length); V.push([r * Math.cos(2 * a), 0.3 * Math.sin(3 * a), r * Math.sin(2 * a)]) } for (let i = 0; i < n; i++) E.push([idx[i], idx[(i + 1) % n]]) }
  else { V.push([-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]); E.push([0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]) }
  const w = { V, E }; _geoCache.set(shape, w); return w
}
function fitCanvas(el) {
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const w = Math.floor(window.innerWidth * dpr), h = Math.floor(window.innerHeight * dpr)
  if (el.width !== w) el.width = w
  if (el.height !== h) el.height = h
  return [w, h]
}
function drawGeoOverlay(now) {
  const el = geoEl.value; if (!el) return
  if (!(useGeo.value && geoLayer.show)) { if (el._dirty) { el.getContext('2d').clearRect(0, 0, el.width, el.height); el._dirty = false } return }
  const [W, H] = fitCanvas(el); el._dirty = true
  const g = el.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, W, H)
  const { V, E } = geoWire(geoLayer.shape)
  const a = now * 0.0004 * geoLayer.spin, b = a * 0.6
  const cx = W * geoLayer.x, cy = H * geoLayer.y, R = Math.min(W, H) * 0.24 * geoLayer.scale
  const proj = V.map(([x, y, z]) => { let X = x * Math.cos(a) - z * Math.sin(a), Z = x * Math.sin(a) + z * Math.cos(a); let Y = y * Math.cos(b) - Z * Math.sin(b); Z = y * Math.sin(b) + Z * Math.cos(b); const s = 2.8 / (Z + 3.6); return [cx + X * R * s, cy + Y * R * s] })
  g.globalCompositeOperation = 'lighter'
  g.strokeStyle = `hsla(${geoLayer.hue},85%,66%,0.9)`; g.lineWidth = Math.max(1.5, Math.min(W, H) * 0.0032); g.lineJoin = 'round'
  g.beginPath(); for (const [i, j] of E) { g.moveTo(proj[i][0], proj[i][1]); g.lineTo(proj[j][0], proj[j][1]) } g.stroke()
  g.fillStyle = `hsla(${(geoLayer.hue + 40) % 360},90%,74%,0.85)`
  for (const p of proj) { g.beginPath(); g.arc(p[0], p[1], Math.max(1.5, Math.min(W, H) * 0.004), 0, 6.2832); g.fill() }
}
function drawPortalOverlay() {
  const el = portalEl.value; if (!el) return
  if (!(usePortal.value && portalLayer.show)) { if (el._dirty) { el.getContext('2d').clearRect(0, 0, el.width, el.height); el._dirty = false } return }
  const [W, H] = fitCanvas(el); el._dirty = true
  const bw = Math.min(640, W), bh = Math.max(1, Math.round((bw * H) / W))
  if (portalBuf.width !== bw) portalBuf.width = bw
  if (portalBuf.height !== bh) portalBuf.height = bh
  const drew = paintComposite(portalBuf.getContext('2d'), bw, bh)
  const g = el.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, W, H)
  if (!drew) return
  if (portalLayer.mode === 'pip') {
    const w = W * portalLayer.scale, h = H * portalLayer.scale, x = W * portalLayer.x - w / 2, y = H * portalLayer.y - h / 2
    g.drawImage(portalBuf, x, y, w, h)
    g.strokeStyle = 'rgba(255,255,255,0.55)'; g.lineWidth = Math.max(2, Math.min(W, H) * 0.004); g.strokeRect(x, y, w, h)
  } else if (portalLayer.mode === 'mirror') {
    g.drawImage(portalBuf, 0, 0, bw / 2, bh, 0, 0, W / 2, H)
    g.save(); g.translate(W, 0); g.scale(-1, 1); g.drawImage(portalBuf, 0, 0, bw / 2, bh, 0, 0, W / 2, H); g.restore()
  } else { // tunnel: nested scaled copies
    for (let i = 0; i < 5; i++) { const s = 1 - i * 0.18; const w = W * s, h = H * s; g.drawImage(portalBuf, (W - w) / 2, (H - h) / 2, w, h) }
  }
}

function opGeo() {
  if (!useGeo.value) return false
  if (geoLayer.show && Math.random() < 0.3) { geoLayer.show = false; say('geometry off'); return true }
  geoLayer.shape = pick(['Cube', 'Icosahedron', 'Octahedron', 'Tetra', 'Torus', 'Knot'])
  geoLayer.hue = Math.floor(Math.random() * 360)
  geoLayer.blend = pick(['plus-lighter', 'screen', 'normal', 'overlay'])
  geoLayer.opacity = +(0.55 + Math.random() * 0.45).toFixed(2)
  geoLayer.x = 0.3 + Math.random() * 0.4; geoLayer.y = 0.3 + Math.random() * 0.4
  geoLayer.scale = 0.6 + Math.random() * 0.9; geoLayer.spin = (Math.random() * 2 - 1) * 2.2
  geoLayer.show = true
  say(`geometry: ${geoLayer.shape}`)
  return true
}
function opPolygon() {
  if (!usePolygon.value) return false
  if (polyLayer.show && Math.random() < 0.3) { polyLayer.show = false; say('polygon off'); return true }
  polyLayer.clip = genClip()
  polyLayer.hue = Math.floor(Math.random() * 360)
  polyLayer.blend = pick(['overlay', 'screen', 'plus-lighter', 'difference', 'soft-light'])
  polyLayer.opacity = +(0.35 + Math.random() * 0.4).toFixed(2)
  polyLayer.show = true
  say('polygon shape')
  return true
}
function opMask() {
  if (!useMask.value) return false
  if (maskLayer.show && Math.random() < 0.3) { maskLayer.show = false; maskLayer.clip = 'none'; say('mask off'); return true }
  maskLayer.clip = genClip()
  maskLayer.show = true
  say('mask on')
  return true
}
function opPortal() {
  if (!usePortal.value) return false
  if (portalLayer.show && Math.random() < 0.3) { portalLayer.show = false; say('portal off'); return true }
  portalLayer.mode = pick(['pip', 'mirror', 'tunnel'])
  portalLayer.x = 0.5 + (Math.random() * 2 - 1) * 0.25; portalLayer.y = 0.5 + (Math.random() * 2 - 1) * 0.25
  portalLayer.scale = 0.26 + Math.random() * 0.22
  portalLayer.show = true
  say(`portal: ${portalLayer.mode}`)
  return true
}
// clip-path style for the polygon shape node (a coloured shape) and the whole-mix mask
const polyStyle = computed(() => ({
  clipPath: polyLayer.clip,
  background: `radial-gradient(circle at 40% 35%, hsl(${polyLayer.hue},90%,66%), hsl(${(polyLayer.hue + 40) % 360},85%,42%))`,
  mixBlendMode: polyLayer.blend === 'add' ? 'plus-lighter' : polyLayer.blend,
  opacity: polyLayer.opacity,
}))
const sceneClip = computed(() => (useMask.value && maskLayer.show ? maskLayer.clip : 'none'))
// Switch a filter's source: cycle its feed among the live sources (camera /
// media) and the composite-below, so the show flips between a filtered scene
// and a filtered camera/clip on its own.
function opSwitchFeed() {
  const f = filterOf()
  if (!f || f.locked) return false
  const avail = availableFeeds()
  if (!avail.length) return false
  const options = [null, ...avail].filter((o) => o !== f.feed)
  if (!options.length) return false
  f.feed = pick(options)
  say(f.feed ? `feed → ${feedLabel(f.feed)}` : `feed → scene`)
  return true
}
function opDropFilter() {
  const f = filterOf()
  if (!f || f.locked) return false
  retire(f)
  say(`removing filter ${titleOf(f.slug)}`)
  return true
}
function opRestyle() {
  const eff = effectsOf()
  const nonBase = unlocked(eff.slice(1))
  if (!nonBase.length) return false
  const l = pick(nonBase)
  l.blend = pick(BLENDS.filter((b) => b !== l.blend))
  l.opacity = +(0.55 + Math.random() * 0.45).toFixed(2)
  say(`restyle: ${titleOf(l.slug)} · ${l.blend}`)
  return true
}

function warmingCount() {
  return stack.filter((l) => l.state === 'warming').length
}

// A live layer whose slug the user unchecked — swap these out first.
function queuedOut() {
  return liveLayers().find((l) => !l.locked && swapOutQueue.has(l.slug))
}

// One routing move: honour a user-planned swap and any unchecked layers first,
// otherwise a weighted pick among whatever is currently possible.
function mutate() {
  if (warmingCount()) return // let the network settle first
  const pre = smoothChanges.value && captureComposite() // freeze the outgoing look first
  let did = false

  // 1) A layer the user picked to swap next.
  if (plannedNext.value) {
    const target = stack.find((l) => l.id === plannedNext.value.targetId && l.state === 'live')
    if (target && !target.locked) did = opReplace(target, plannedNext.value.slug)
    plannedNext.value = null
  }
  // 2) An unchecked live layer — replace it (or drop if it's a spare effect).
  if (!did) {
    const q = queuedOut()
    if (q) {
      const spareEffect = q.kind === 'effect' && effectsOf().length > 1
      did = spareEffect ? (retire(q), say(`removing ${titleOf(q.slug)}`), true) : opReplace(q)
      if (did) swapOutQueue.delete(q.slug)
    }
  }
  // 3) Otherwise a weighted random move over unlocked targets.
  if (!did) {
    const eff = effectsOf()
    const uEff = unlocked(eff)
    const filter = filterOf()
    const budgetLeft = perfBudget.value - stackCost()
    const moves = []
    if (uEff.length) moves.push([() => opReplace(pick(uEff)), 5])
    if (eff.length < maxLayersForMode() && budgetLeft >= 2) moves.push([opAdd, evolveMode.value === 'Chaos' ? 3.5 : 2.2])
    if (unlocked(eff).length && eff.length > 1) moves.push([opRemove, 1.4])
    if (filter) {
      if (!filter.locked) moves.push([() => opReplace(filter), 2])
      if (!filter.locked) moves.push([opDropFilter, 0.8])
      // when a live source is on, favour swapping the filter's feed (camera /
      // clip ↔ scene) — it's a striking, cheap change
      if (!filter.locked && availableFeeds().length) moves.push([opSwitchFeed, 2.4])
    } else if (useFilters.value && budgetLeft >= 1) {
      moves.push([opAddFilter, 2])
    }
    if (useText.value) moves.push([opText, 1.2])
    if (useGeo.value) moves.push([opGeo, 1.1])
    if (usePolygon.value) moves.push([opPolygon, 1])
    if (useMask.value) moves.push([opMask, 0.9])
    if (usePortal.value) moves.push([opPortal, 1])
    if (unlocked(eff.slice(1)).length) moves.push([opRestyle, 1.6])
    // occasionally swap the whole unlocked branch at once (bigger scene change)
    if (liveLayers().filter((l) => !l.locked).length >= 2) moves.push([opSwapBranch, evolveMode.value === 'Chaos' ? 1.8 : 0.9])
    let total = moves.reduce((a, [, w]) => a + w, 0)
    let r = Math.random() * total
    for (const [fn, w] of moves) {
      r -= w
      if (r <= 0) { if (!fn()) continue; did = true; break }
    }
  }
  redo.length = 0 // a fresh move starts a new branch — old redo is void
  snapshot()
  dwellLeft = effectiveDwell(); dwellTotal.value = dwellLeft
  if (did && pre) triggerDissolve() // cross-fade the frozen frame out over the change
}

// Full reroll: tear the whole mix down (respecting locks) and deal a fresh one.
function reroll() {
  const pre = smoothChanges.value && captureComposite()
  for (const l of [...stack]) if (!l.locked) retire(l, 1600)
  const keptCost = liveLayers().filter((l) => l.locked).reduce((a, l) => a + cost(l.slug), 0)
  const hasBase = liveLayers().some((l) => l.kind === 'effect' && l.locked)
  if (!hasBase) {
    const base = pickSketch(effectPool.value, perfBudget.value - keptCost)
    if (base) insertLayer(makeLayer(base.slug, 'effect', 'normal', 1))
  }
  if (chance(0.8)) opAdd()
  if (!liveLayers().some((l) => l.kind === 'filter') && chance(0.5)) opAddFilter()
  settleUntil = performance.now() + 4000
  plannedNext.value = null
  snapshot()
  dwellLeft = effectiveDwell(); dwellTotal.value = dwellLeft
  say('rerolled')
  if (pre) triggerDissolve()
}

// Replace a whole branch: retire every unlocked layer (effects + the filter it
// caps) at once and grow a fresh sub-mix in their place — a bigger, more
// dramatic change than nudging one layer, but still keeping any locked layers.
// Common branch "blocks" Autopilot builds a fresh sub-mix from — structural
// templates of how many effect layers stack and whether a filter caps them.
const BRANCH_BLOCKS = [
  { name: 'single', effects: 1, filter: false },
  { name: 'blended pair', effects: 2, filter: false },
  { name: 'filtered effect', effects: 1, filter: true },
  { name: 'filtered pair', effects: 2, filter: true },
  { name: 'trio', effects: 3, filter: false },
  { name: 'filtered trio', effects: 3, filter: true },
]
function opSwapBranch() {
  const un = liveLayers().filter((l) => !l.locked)
  if (un.length < 2) return false
  for (const l of un) retire(l)
  const lockedEffect = liveLayers().some((l) => l.kind === 'effect' && l.locked)
  const lockedFilter = liveLayers().some((l) => l.kind === 'filter')
  // pick a routing block that fits the layer ceiling + perf budget
  const maxE = maxLayersForMode()
  const blocks = BRANCH_BLOCKS.filter((b) => b.effects <= maxE)
  const blk = pick(blocks) ?? BRANCH_BLOCKS[0]
  // grow the effects (unless a locked base already anchors the mix)
  const startE = lockedEffect ? 1 : 0
  for (let i = startE; i < blk.effects; i++) {
    const budgetLeft = perfBudget.value - stackCost()
    if (budgetLeft < 1) break
    if (i === 0 && !lockedEffect) {
      const base = pickSketch(effectPool.value, budgetLeft)
      if (base) insertLayer(makeLayer(base.slug, 'effect', 'normal', 1))
    } else if (!opAdd()) break
  }
  if (blk.filter && !lockedFilter) opAddFilter()
  settleUntil = performance.now() + 4000
  say(`new branch · ${blk.name}`)
  return true
}

// Plan the next swap for a specific layer, and preview the incoming sketch by
// name so you can see the change before it lands.
function planSwap(layer) {
  if (!layer || layer.locked) return
  const pool = layer.kind === 'filter' ? filterPool.value : effectPool.value
  const s = pickSketch(pool, perfBudget.value) // a representative candidate
  plannedNext.value = { targetId: layer.id, slug: s?.slug ?? null }
  if (s) say(`next: ${titleOf(layer.slug)} → ${titleOf(s.slug)}`)
}
function toggleLock(layer) {
  layer.locked = !layer.locked
  if (layer.locked && plannedNext.value?.targetId === layer.id) plannedNext.value = null
}
const plannedTitle = computed(() => {
  if (!plannedNext.value) return null
  const t = stack.find((l) => l.id === plannedNext.value.targetId)
  return t ? `${titleOf(t.slug)} → ${plannedNext.value.slug ? titleOf(plannedNext.value.slug) : '…'}` : null
})

// --- history (back/forward: a hard rebuild, user-initiated) -----------------
const history = []
const redo = []
// The *logical* stack: what the mix will be once the in-flight move settles.
// A move inserts a warming layer and only retires the one it replaces later,
// so at snapshot time both are present — capture the resolved set instead
// (warming layers in, the layers they're replacing out) or history bloats
// with phantom duplicates and back() rebuilds the wrong mix.
function logicalLayers() {
  const replaced = new Set(stack.filter((l) => l.replaces != null).map((l) => l.replaces))
  return stack.filter((l) => l.state !== 'dying' && !replaced.has(l.id))
}
function snapshot() {
  history.push(logicalLayers().map((l) => ({ slug: l.slug, kind: l.kind, blend: l.blend, opacity: l.opacity, locked: l.locked, feed: l.feed })))
  if (history.length > 30) history.shift()
}
function rebuildTo(descriptors) {
  const pre = smoothChanges.value && captureComposite()
  for (const l of [...stack]) retire(l, 1700)
  for (const d of descriptors) {
    const l = makeLayer(d.slug, d.kind, d.blend, d.opacity, d.locked)
    if (d.feed) l.feed = d.feed
    insertLayer(l)
  }
  settleUntil = performance.now() + 4000
  dwellLeft = effectiveDwell(); dwellTotal.value = dwellLeft
  if (pre) triggerDissolve()
}
function back() {
  if (history.length < 2) return
  redo.push(history.pop()) // stash the state we're leaving so forward can return
  rebuildTo(history[history.length - 1])
  say('back')
}
// Forward: replay a state we backed out of; if there's none, make a new move.
function forward() {
  if (redo.length) {
    const next = redo.pop()
    history.push(next)
    rebuildTo(next)
    say('forward')
  } else {
    mutate()
  }
}

// --- warm-up lifecycle -------------------------------------------------------
// A warming layer goes live once its sketch has announced itself and had a
// moment to render (or after a hard timeout); only then does its counterpart
// begin to fade, so the crossfade never shows a booting black frame.
function settleWarming(now) {
  for (const l of stack) {
    if (l.state !== 'warming') continue
    const el = frames.get(l.id)
    const ready = el?.contentWindow && readyWins.has(el.contentWindow)
    const age = now - l.bornAt
    if ((ready && age > 1400) || age > 6000) {
      l.state = 'live'
      l.liveAt = now // when it started actually showing — for engagement scoring
      autoMapLayer(l) // if the mic is live, make this newcomer audio-reactive too
      if (l.replaces != null) {
        retire(stack.find((x) => x.id === l.replaces))
        l.replaces = null
      }
      // Guarantee the panel gets this layer's controls: if its one-shot
      // sketch:ready raced our bookkeeping (no entry yet), ask it to re-announce.
      const win = el?.contentWindow
      if (win && !layerControls.some((c) => c.win === win)) {
        try { win.postMessage({ type: 'sketch:announce' }, '*') } catch {}
      }
    }
  }
}

// --- FPS watchdog: degrade gracefully, don't cut ----------------------------
const fps = ref(60)
let lowStreak = 0
let frameCount = 0
let winStart = 0
function watchdog() {
  if (fps.value < fpsFloor.value) lowStreak++
  else lowStreak = 0
  // Hold off while effects are still loading (start / reroll / rebuild) — they
  // spike the frame time before they settle and would be culled unfairly.
  if (!lowSkip.value || warmingCount() || performance.now() < settleUntil) return
  const eff = effectsOf()
  const filter = filterOf()
  if (lowStreak >= 3 && (eff.length > 1 || filter)) {
    // thin the mix: drop whichever non-base layer costs the most
    const cands = [...eff.slice(1), ...(filter ? [filter] : [])]
    const worst = cands.sort((a, b) => cost(b.slug) - cost(a.slug))[0]
    retire(worst)
    say(`low fps — thinning ${titleOf(worst.slug)}`)
    lowStreak = 0
  } else if (lowStreak >= 5 && eff.length === 1) {
    // one layer and still struggling: route to something cheap
    const cheap = effectPool.value
      .filter((s) => s.slug !== eff[0].slug && cost(s.slug) <= 2)
    const s = cheap.length ? pick(cheap) : null
    if (s) {
      const l = makeLayer(s.slug, 'effect', 'normal', 1)
      l.replaces = eff[0].id
      insertLayer(l, stack.findIndex((x) => x.id === eff[0].id))
      say(`low fps — routing to ${titleOf(s.slug)}`)
    }
    lowStreak = 0
  }
}

// --- shared mic + beat broadcast -------------------------------------------
const beat = createBeatDetector()
const micOn = ref(false)
let pendingBeat = false
let beatCount = 0
beat.onBeat(() => {
  pendingBeat = true
  // Beat-synced mode advances the show on musical phrases (~every 8 beats)
  // instead of a fixed clock, so changes land on the music.
  if (evolveMode.value === 'Beat-synced' && playing.value && !warmingCount() && ++beatCount >= 8) {
    beatCount = 0
    mutate()
  }
})
// With the mic live, switch on each sketch's own default (audio-reactive)
// mappings via sketch:auto-map, so the whole show reacts to sound hands-free.
function autoMapLayer(l) {
  if (!useAudioMap.value || !micOn.value) return
  const win = frames.get(l.id)?.contentWindow
  if (win) try { win.postMessage({ type: 'sketch:auto-map' }, '*') } catch {}
}
function autoMapAll() {
  for (const l of stack) autoMapLayer(l)
}
async function toggleMic() {
  if (micOn.value) {
    beat.stop()
    micOn.value = false
    return
  }
  try {
    await beat.start()
    micOn.value = true
    autoMapAll() // make what's already on screen audio-reactive
  } catch {
    /* no mic */
  }
}
function onAudioMapToggle() {
  persistSettings()
  if (useAudioMap.value) autoMapAll()
}
// Turn the shared camera on/off right from Autopilot (it's otherwise only
// shared from Patch/Mixer). Once it's on and "Feed the shared camera" is
// ticked, the router starts feeding it through filters. camOn tracks the
// shared state locally since sharedCameraOn() isn't itself reactive.
const camOn = ref(sharedCameraOn())
const camBusy = ref(false)
async function toggleCamera() {
  if (camBusy.value) return
  if (camOn.value || sharedCameraOn()) {
    stopSharedCamera()
    camOn.value = false
    return
  }
  camBusy.value = true
  try {
    await startSharedCamera()
    camOn.value = true
    if (!useCamera.value) { useCamera.value = true; persistSettings() } // make sure it actually gets used
  } catch {
    camOn.value = false
  } finally {
    camBusy.value = false
  }
}
// A one-line status of the live sources Autopilot can pull in right now. The
// camera is only used if it's already shared (from Patch/Mixer) — Autopilot
// never opens it itself; media comes from the shared library; audio needs the
// mic (M). mediaLibrary + micOn are reactive so this refreshes as they change.
const liveSourceHint = computed(() => {
  const bits = []
  bits.push(sharedCameraOn() ? 'camera live' : 'camera off')
  bits.push(`${mediaLibrary.length} in library`)
  bits.push(micOn.value ? 'mic on' : 'mic off')
  return bits.join(' · ')
})

// --- filter feed: composite the layers below into a filter's source --------
// The feed is sized to the *viewport's* aspect ratio, not a fixed 16:9. If it
// were fixed, cover-fitting the scene into it (here) and then cover-fitting it
// back to full screen (in the filter's source.js) would crop twice — visibly
// zooming the output, badly so on non-16:9 / portrait screens. Matching the
// aspect makes both fits identity, so a filtered mix lines up with the scene.
const feed = new OffscreenCanvas(640, 360)
const feedCtx = feed.getContext('2d')
function sizeFeed() {
  const w = window.innerWidth || 640
  const h = window.innerHeight || 360
  const MAXD = 640 // bound the longest side so the per-frame composite stays cheap
  const fw = w >= h ? MAXD : Math.max(1, Math.round(MAXD * (w / h)))
  const fh = w >= h ? Math.max(1, Math.round(MAXD * (h / w))) : MAXD
  if (feed.width !== fw) feed.width = fw
  if (feed.height !== fh) feed.height = fh
}
function canvasBlend(b) {
  if (b === 'add') return 'lighter'
  if (b === 'normal') return 'source-over'
  return b
}
function coverDraw(ctx, cv, sw, sh, tw, th) {
  const scale = Math.max(tw / sw, th / sh)
  const w = sw * scale
  const h = sh * scale
  ctx.drawImage(cv, (tw - w) / 2, (th - h) / 2, w, h)
}

// --- live sources: the shared camera + the media library --------------------
// Autopilot can feed a filter from a live source instead of the effect
// composite below it: the shared camera (only while it's on) or any clip/image
// in the media library. We keep one hidden <video>/<img> per source, drawn into
// the same feed the filter already reads — so a filtered camera/clip drops
// straight into the show with no new compositor path.
const camVideo = (() => {
  const v = document.createElement('video')
  v.muted = true; v.autoplay = true; v.playsInline = true; v.setAttribute('playsinline', '')
  return v
})()
const mediaEls = new Map() // feed key 'media:<id>' -> HTMLVideoElement | HTMLImageElement
let camBound = false
function ensureCamera() {
  const stream = sharedCameraStream()
  if (!stream) { if (camBound) { camVideo.srcObject = null; camBound = false } return null }
  if (camVideo.srcObject !== stream) { camVideo.srcObject = stream; camBound = true; camVideo.play?.().catch(() => {}) }
  return camVideo.videoWidth ? camVideo : null
}
function ensureMediaEl(id) {
  const key = `media:${id}`
  let el = mediaEls.get(key)
  const item = mediaById(id)
  if (!item) { mediaEls.delete(key); return null }
  if (!el) {
    if (item.kind === 'video') {
      el = document.createElement('video')
      el.muted = true; el.loop = true; el.autoplay = true; el.playsInline = true; el.setAttribute('playsinline', '')
      el.src = item.url; el.play?.().catch(() => {})
    } else {
      el = new Image(); el.src = item.url
    }
    mediaEls.set(key, el)
  }
  const ready = item.kind === 'video' ? el.videoWidth > 0 : el.complete && el.naturalWidth > 0
  return ready ? el : null
}
// A drawable element for a feed key, or null if the source isn't ready/available.
function sourceEl(feed) {
  if (feed === 'camera') return useCamera.value ? ensureCamera() : null
  if (feed?.startsWith('media:')) return useMedia.value ? ensureMediaEl(+feed.slice(6)) : null
  return null
}
function elDims(el) {
  if (el instanceof HTMLVideoElement) return [el.videoWidth, el.videoHeight]
  return [el.naturalWidth, el.naturalHeight]
}
// The feed keys available to route right now (gated on each source being on).
function availableFeeds() {
  const out = []
  if (useCamera.value && sharedCameraOn()) out.push('camera')
  if (useMedia.value) for (const m of mediaLibrary) out.push(`media:${m.id}`)
  return out
}
// Pick a live-source feed for a filter (or null to feed it the composite below).
// Weighted so the camera, when live, leads; media clips share the rest.
function pickFeed() {
  const avail = availableFeeds()
  if (!avail.length) return null
  if (avail.includes('camera') && chance(0.55)) return 'camera'
  const media = avail.filter((f) => f !== 'camera')
  return media.length ? pick(media) : (avail.includes('camera') ? 'camera' : null)
}
function feedLabel(feed) {
  if (feed === 'camera') return 'camera'
  if (feed?.startsWith('media:')) return mediaById(+feed.slice(6))?.name ?? 'clip'
  return null
}

function feedFilters() {
  sizeFeed()
  for (let i = 0; i < stack.length; i++) {
    const L = stack[i]
    if (L.kind !== 'filter' || L.state === 'warming' && performance.now() - L.bornAt < 300) continue
    const el = frames.get(L.id)
    if (!el?.contentWindow) continue
    feedCtx.globalCompositeOperation = 'source-over'
    feedCtx.globalAlpha = 1
    feedCtx.fillStyle = '#000'
    feedCtx.fillRect(0, 0, feed.width, feed.height)
    let drew = false
    let first = true
    // A live source (camera / media clip) feeds the filter in place of the
    // composite below; falls back to the composite if it isn't ready yet.
    const live = L.feed ? sourceEl(L.feed) : null
    if (live) {
      const [sw, sh] = elDims(live)
      if (sw && sh) {
        feedCtx.globalAlpha = 1
        feedCtx.globalCompositeOperation = 'source-over'
        try { coverDraw(feedCtx, live, sw, sh, feed.width, feed.height); drew = true } catch {}
      }
    }
    if (!drew) for (let j = 0; j < i; j++) {
      const under = stack[j]
      if (under.kind !== 'effect' || under.state === 'warming') continue
      let cv = null
      try {
        cv = frames.get(under.id)?.contentDocument?.querySelector('canvas')
      } catch {
        cv = null
      }
      if (!cv || !cv.width) continue
      feedCtx.globalAlpha = under.opacity ?? 1
      feedCtx.globalCompositeOperation = first ? 'source-over' : canvasBlend(under.blend)
      coverDraw(feedCtx, cv, cv.width, cv.height, feed.width, feed.height)
      first = false
      drew = true
    }
    feedCtx.globalAlpha = 1
    feedCtx.globalCompositeOperation = 'source-over'
    if (drew) {
      const bmp = feed.transferToImageBitmap()
      el.contentWindow.postMessage({ type: 'mixer:frame', bitmap: bmp }, '*', [bmp])
    }
  }
}

// --- occlusion culling: don't paint layers masked out by an opaque filter ---
// A filter renders full-screen opaque output (blend 'normal', opacity 1) built
// from the composite feed, so once it has finished fading in, every layer below
// it is completely hidden on screen. Those layers still feed the filter through
// their canvas (read directly in feedFilters, regardless of CSS opacity), so we
// can drop their screen compositing with no visual change and no loss of feed —
// saving the browser from painting 1–3 hidden full-screen iframes every frame.
// Cleared the instant the filter starts dying, so they crossfade back as it goes.
function updateOcclusion() {
  // topmost *faded-in* opaque filter — everything under it is masked out
  let cut = -1
  for (let i = stack.length - 1; i >= 0; i--) {
    const l = stack[i]
    if (
      l.kind === 'filter' && l.state === 'live' &&
      l.blend === 'normal' && (l.opacity ?? 1) >= 0.99 &&
      l.liveAt && performance.now() - l.liveAt > 1500 // let its crossfade complete first
    ) { cut = i; break }
  }
  for (let i = 0; i < stack.length; i++) {
    const want = cut >= 0 && i < cut
    if (stack[i].occluded !== want) stack[i].occluded = want
  }
}

// --- frame-rate throttling -----------------------------------------------------
// Culling is not possible here: a layer under an opaque filter is hidden on screen
// but still feeds the filter. Under load the costliest layers far from the top
// step down in frame rate instead (and back up when there is headroom). Layers
// that are fading in or out, and locked ones, are protected so a crossfade never
// stutters. This runs ahead of the fps-floor thinning below, which removes layers.
const throttle = new StackThrottle()
function throttleLayers(now) {
  const items = stack.map((l, i) => ({
    key: l.id, el: frames.get(l.id), live: true, dist: stack.length - 1 - i,
    cost: cost(l.slug), protect: l.locked || l.state !== 'live', throttleable: true,
  }))
  throttle.update({ now, items, measuredFps: fps.value })
}

// --- smooth changes: a final blend step across the whole composite ----------
// The optional "final blend" that smooths every change: when a change commits
// we freeze the outgoing on-screen composite onto a top canvas and cross-fade
// it out, so even the hard swaps (feed switch, restyle, a whole new branch)
// dissolve instead of cutting — a crossfade on the master output. The snapshot
// is rebuilt from each live layer's canvas (skipping ones the occlusion pass
// culled, and laying a filter's own output over source-over since that's what
// actually shows), so it matches the screen at the instant of the change.
const dissolveEl = ref(null)
const dissolveShow = ref(false)
// Reconstruct the visible composite (what's on screen) into a 2D context at the
// given size: each live, non-occluded layer drawn with its blend/opacity, and a
// filter's own output laid over source-over since that already is the look.
// Shared by the smooth-changes snapshot and the pop-out mirror.
function paintComposite(c, W, H) {
  c.setTransform(1, 0, 0, 1, 0, 0)
  c.globalAlpha = 1
  c.globalCompositeOperation = 'source-over'
  c.clearRect(0, 0, W, H)
  let drew = false
  for (const L of stack) {
    if (L.state !== 'live' || L.occluded) continue
    let cv = null
    try { cv = frames.get(L.id)?.contentDocument?.querySelector('canvas') } catch { cv = null }
    if (!cv || !cv.width) continue
    c.globalAlpha = L.opacity ?? 1
    c.globalCompositeOperation = !drew || L.kind === 'filter' ? 'source-over' : canvasBlend(L.blend)
    try { coverDraw(c, cv, cv.width, cv.height, W, H); drew = true } catch {}
  }
  c.globalAlpha = 1
  c.globalCompositeOperation = 'source-over'
  return drew
}
function captureComposite() {
  const el = dissolveEl.value
  if (!el) return false
  const vw = window.innerWidth || 1280
  const vh = window.innerHeight || 720
  const W = Math.min(1280, vw)
  const H = Math.max(1, Math.round(W * (vh / vw)))
  if (el.width !== W) el.width = W
  if (el.height !== H) el.height = H
  return paintComposite(el.getContext('2d'), W, H)
}

// --- pop-out output: a separate window for a second display -----------------
// Mirror the composite into a popup you can drag onto a projector / second
// monitor (double-click for fullscreen) while the controls stay here. Same-
// origin about:blank, so we repaint into its canvas each frame — the iframe
// stack can't be moved to another window, but its reconstructed composite can.
const popupOpen = ref(false)
let popup = null
function togglePopup() {
  if (popup && !popup.closed) {
    popup.close()
    popup = null
    popupOpen.value = false
    return
  }
  popup = window.open('', 'autopilot-output', 'width=960,height=540')
  if (!popup) return // blocked
  const d = popup.document
  d.title = 'Autopilot Output'
  d.body.style.cssText = 'margin:0;background:#000;overflow:hidden;'
  const c = d.createElement('canvas')
  c.id = 'out'
  c.style.cssText = 'display:block;width:100vw;height:100vh;cursor:none;'
  d.body.appendChild(c)
  const hint = d.createElement('div')
  hint.textContent = 'drag me to the display · double-click for fullscreen'
  hint.style.cssText =
    'position:fixed;left:50%;bottom:14px;transform:translateX(-50%);color:rgba(255,255,255,0.5);font:13px system-ui;transition:opacity 1s;pointer-events:none;'
  d.body.appendChild(hint)
  setTimeout(() => (hint.style.opacity = 0), 6000)
  c.addEventListener('dblclick', () => {
    if (d.fullscreenElement) d.exitFullscreen()
    else c.requestFullscreen?.()
  })
  popup.addEventListener('beforeunload', () => {
    popup = null
    popupOpen.value = false
  })
  popupOpen.value = true
}
function blitPopup() {
  if (!popup || popup.closed) {
    if (popupOpen.value) { popupOpen.value = false; popup = null }
    return
  }
  const c = popup.document.getElementById('out')
  if (!c) return
  const dpr = Math.min(popup.devicePixelRatio || 1, 2)
  let pw = Math.round((popup.innerWidth || 960) * dpr)
  let ph = Math.round((popup.innerHeight || 540) * dpr)
  // cap the longest side so a big projector window stays cheap to repaint
  const MAX = 1920
  const long = Math.max(pw, ph)
  if (long > MAX) { const k = MAX / long; pw = Math.round(pw * k); ph = Math.round(ph * k) }
  if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph }
  paintComposite(c.getContext('2d'), pw, ph)
}
// Snap the frozen snapshot to fully opaque with no transition, then drop it to
// 0 on the next frames so the CSS transition dissolves it away over the change.
function triggerDissolve() {
  dissolveShow.value = true
  requestAnimationFrame(() => requestAnimationFrame(() => { dissolveShow.value = false }))
}

// --- per-layer params + mappings (same protocol as the viewer) -------------
const layerControls = reactive([]) // [{ id, win, title, schema, values, mappings, open }]
let controlSeq = 1
const INPUT_GROUPS = computed(() => {
  const groups = { audio: [], midi: [], mouse: [], touch: [], tilt: [], time: [], leap: [], artnet: [] }
  for (const s of INPUT_SOURCES) {
    const head = s.split('.')[0]
    const g = head === 'shake' ? 'tilt' : head
    ;(groups[g] ?? (groups[g] = [])).push(s)
  }
  return Object.entries(groups).filter(([, list]) => list.length)
})
function bindFrame(id, el) {
  if (el) frames.set(id, el)
  else frames.delete(id)
}
function titleForWindow(win) {
  for (const l of stack) {
    if (frames.get(l.id)?.contentWindow === win) return titleOf(l.slug)
  }
  return null
}
function pruneControls() {
  const wins = new Set([...frames.values()].map((el) => el.contentWindow))
  for (let i = layerControls.length - 1; i >= 0; i--) {
    if (!wins.has(layerControls[i].win)) layerControls.splice(i, 1)
  }
}
// which layer slug owns this window (for the param cache)
function slugForWindow(win) {
  for (const l of stack) if (frames.get(l.id)?.contentWindow === win) return l.slug
  return null
}
function onMessage(e) {
  if (e.data?.type !== 'sketch:ready') return
  readyWins.add(e.source)
  const title = titleForWindow(e.source)
  if (!title) {
    // sketch:ready fires at iframe boot and can race our ref bookkeeping —
    // if we can't resolve which layer this window belongs to yet, ask the
    // sketch to announce again shortly instead of dropping its controls.
    setTimeout(() => { try { e.source?.postMessage({ type: 'sketch:announce' }, '*') } catch {} }, 400)
    return
  }
  const slug = slugForWindow(e.source)
  const cached = slug ? paramCache[slug] : null
  const existing = layerControls.find((c) => c.win === e.source)
  const entry = {
    id: existing?.id ?? controlSeq++, // stable key so mid-edit re-renders don't reset inputs
    win: e.source,
    slug,
    title,
    schema: e.data.schema ?? {},
    values: { ...e.data.values, ...(cached?.values ?? {}) },
    mappings: (cached?.mappings ?? e.data.mappings ?? []).map((m) => ({ ...m })),
    open: existing?.open ?? layerControls.length === 0,
  }
  // Re-apply any options you'd set for this slug before (across back/forward
  // and rerolls) so the effect keeps its look instead of resetting.
  if (cached?.values) for (const [k, v] of Object.entries(cached.values)) e.source.postMessage({ type: 'sketch:set-param', name: k, value: v }, '*')
  if (cached?.mappings) e.source.postMessage({ type: 'sketch:set-mappings', mappings: cached.mappings }, '*')
  const i = layerControls.findIndex((c) => c.win === e.source)
  if (i >= 0) layerControls.splice(i, 1, entry)
  else layerControls.push(entry)
}
function cacheParams(c) {
  if (c.slug) paramCache[c.slug] = { values: { ...c.values }, mappings: c.mappings.map((m) => ({ ...m })) }
}
function setParam(c, name, value) {
  c.values[name] = value
  c.win.postMessage({ type: 'sketch:set-param', name, value }, '*')
  cacheParams(c)
}
function syncMappings(c) {
  c.win.postMessage({ type: 'sketch:set-mappings', mappings: c.mappings }, '*')
  cacheParams(c)
}
function addMapping(c) {
  const firstNumeric = Object.keys(c.schema).find((k) => typeof c.schema[k].min === 'number')
  if (!firstNumeric) return
  c.mappings.push({ source: 'audio.pulse', param: firstNumeric, amount: 0.5, smooth: 0.6 })
  syncMappings(c)
}
function removeMapping(c, i) {
  c.mappings.splice(i, 1)
  syncMappings(c)
}
function numericParams(c) {
  return Object.keys(c.schema).filter((k) => typeof c.schema[k].min === 'number')
}

// Autopilot slowly evolves each live layer's OWN options too, not just which
// sketches are on: once a second it eases one numeric param of one layer toward
// a fresh random target (a per-param goal it re-rolls on arrival), so the look
// keeps morphing even between routing moves. Cached via setParam so it persists.
function driftOptions() {
  const cands = layerControls.filter((c) => numericParams(c).length)
  if (!cands.length) return
  const c = pick(cands)
  const keys = numericParams(c)
  const name = pick(keys)
  const sp = c.schema[name]
  if (!c._drift) c._drift = {}
  // drift in slider position, so a log-taper param wanders evenly along its track
  const cur = toPos(+c.values[name], sp)
  let target = c._drift[name]
  if (target == null || Math.abs(target - cur) < 0.04) c._drift[name] = target = Math.random()
  const next = cur + (target - cur) * 0.16
  setParam(c, name, isLog(sp) ? tidy(fromPos(next, sp), sp) : +fromPos(next, sp).toFixed(4))
}

// --- main loop --------------------------------------------------------------
let raf = 0
let lastSecond = 0
let dwellLeft = 0
const dwellShown = ref(0)
// The actual length of the current dwell (effectiveDwell() varies by mode), so
// the countdown ring fills in step with the number it wraps.
const dwellTotal = ref(1)
// 0→1 fraction elapsed within the current dwell, for the countdown ring.
const dwellProgress = computed(() => {
  const d = Math.max(1, dwellTotal.value)
  return Math.min(1, Math.max(0, 1 - dwellShown.value / d))
})
function loop(now) {
  beat.update(now)
  const bs = beat.state
  const msg = {
    type: 'input:beat',
    state: {
      level: bs.level, low: bs.low, mid: bs.mid, high: bs.high, volume: bs.volume,
      centroid: bs.centroid, flux: bs.flux, interval: bs.interval, bpm: bs.bpm,
    },
    beat: pendingBeat,
    energy: 1,
  }
  pendingBeat = false
  for (const el of frames.values()) el.contentWindow?.postMessage(msg, '*')

  settleWarming(performance.now())
  feedFilters()
  updateOcclusion()
  drawGeoOverlay(now)
  drawPortalOverlay()
  if (popupOpen.value) blitPopup()

  frameCount++
  if (!winStart) winStart = now
  if (now - winStart >= 500) {
    fps.value = Math.round((frameCount * 1000) / (now - winStart))
    frameCount = 0
    winStart = now
  }
  throttleLayers(now)

  if (now - lastSecond >= 1000) {
    lastSecond = now
    if (playing.value) {
      dwellLeft--
      dwellShown.value = Math.max(0, dwellLeft)
      watchdog()
      if (evolveOptions.value && !warmingCount()) driftOptions()
      // Beat-synced drives itself off beats while the mic is live; fall back to
      // the dwell clock when there's no audio to sync to.
      const beatDriven = evolveMode.value === 'Beat-synced' && micOn.value
      if (dwellLeft <= 0 && !beatDriven) mutate()
    }
  }
  raf = requestAnimationFrame(loop)
}

// Toggle, not just enter — on mobile there's no Esc key, so a button that
// only calls requestFullscreen leaves no way out. Track state and swap the
// icon; support the WebKit-prefixed API (older iOS/Safari) too.
const isFullscreen = ref(false)
function fsElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null
}
function fullscreen() {
  const el = document.querySelector('.autopilot')
  if (fsElement()) {
    ;(document.exitFullscreen || document.webkitExitFullscreen)?.call(document)
  } else {
    ;(el?.requestFullscreen || el?.webkitRequestFullscreen)?.call(el)
  }
}
function onFsChange() {
  isFullscreen.value = !!fsElement()
}

// Keyboard shortcuts for transport, save and audio (ignored while typing in a
// field). Mirrors the shortcuts advertised on the last tutorial slide.
function onKey(e) {
  if (tourActive.value) return
  const tag = e.target?.tagName
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
  const k = e.key.toLowerCase()
  if (e.key === ' ') { e.preventDefault(); playing.value = !playing.value }
  else if (e.key === 'ArrowLeft') back()
  else if (e.key === 'ArrowRight') forward()
  else if (k === 'r') reroll()
  else if (k === 's') saveAsPatch()
  else if (k === 'm') toggleMic()
  else if (k === 'c') toggleCamera()
  else return
}

// --- guided tour -------------------------------------------------------------
const tourActive = ref(false)
const tourSteps = [
  { title: 'Autopilot', body: 'A hands-free show — it evolves an ever-changing mix of effects on its own. It’s already running behind this panel.' },
  { target: '[data-tour="ap-transport"]', title: 'Transport', body: 'Pause, step back to the previous mix, jump forward, save the current look as a Patch, or turn on the mic so the effects react to sound.', pad: 8 },
  { target: '[data-tour="ap-settings"]', title: 'Tune the tour', body: 'How often it changes, the performance budget, output resolution, and which effects are in rotation (shared with Settings).', pad: 8 },
  { title: 'Clean view', body: 'Close this panel (✕) for an unobstructed view — the corner button reopens it. Replay this tour anytime from the ? here.' },
]
function startTour() { panelOpen.value = true; setTimeout(() => (tourActive.value = true), 80) }
function finishTour(payload) { settings.markSeen('autopilot'); if (payload?.disableAll) settings.setTutorials(false) }

onMounted(() => {
  pruneStaleOptions() // clear options/interest left over from removed effects
  // opening mix: a base layer, usually a partner, maybe a filter — each
  // fades in as it becomes ready
  const base = pickSketch(effectPool.value, perfBudget.value)
  if (base) insertLayer(makeLayer(base.slug, 'effect', 'normal', 1))
  if (chance(0.8)) opAdd()
  if (chance(0.5)) opAddFilter()
  snapshot()
  dwellLeft = effectiveDwell(); dwellTotal.value = dwellLeft
  settleUntil = performance.now() + 5000 // let the opening mix finish loading
  window.addEventListener('message', onMessage)
  window.addEventListener('keydown', onKey)
  document.addEventListener('fullscreenchange', onFsChange)
  document.addEventListener('webkitfullscreenchange', onFsChange)
  raf = requestAnimationFrame(loop)
  if (settings.shouldAutoTour('autopilot')) setTimeout(startTour, 700)
})
onBeforeUnmount(() => {
  cancelAnimationFrame(raf)
  window.removeEventListener('message', onMessage)
  window.removeEventListener('keydown', onKey)
  document.removeEventListener('fullscreenchange', onFsChange)
  document.removeEventListener('webkitfullscreenchange', onFsChange)
  beat.stop()
  // release the hidden source elements (the camera stream itself is owned by
  // the media store and left running for other views)
  try { camVideo.pause?.(); camVideo.srcObject = null } catch {}
  for (const el of mediaEls.values()) { try { el.pause?.(); if (el instanceof HTMLVideoElement) el.src = '' } catch {} }
  mediaEls.clear()
  if (popup && !popup.closed) popup.close()
  popup = null
})
</script>

<template>
  <div class="autopilot">
    <!-- one persistent stack; layers crossfade individually as it evolves -->
    <div class="scene" :style="{ clipPath: sceneClip }">
      <iframe
        v-for="l in stack"
        :key="l.id"
        :ref="(el) => bindFrame(l.id, el)"
        class="layer"
        :class="{ hidden: l.state === 'warming' || l.state === 'dying' }"
        :style="{
          mixBlendMode: l.blend === 'add' ? 'plus-lighter' : l.blend,
          opacity: l.occluded ? 0 : l.state === 'live' ? l.opacity : 0,
        }"
        :src="srcFor(l)"
        allow="microphone; camera; midi; accelerometer; gyroscope"
      />
      <!-- geometry (3D wireframe) + portal (PiP / kaleidoscope) canvas nodes -->
      <canvas ref="geoEl" class="overlay-canvas geo-z" v-show="useGeo && geoLayer.show" :style="{ mixBlendMode: geoLayer.blend === 'add' ? 'plus-lighter' : geoLayer.blend, opacity: geoLayer.opacity }" />
      <canvas ref="portalEl" class="overlay-canvas portal-z" v-show="usePortal && portalLayer.show" />
      <!-- polygon shape node: a coloured polygon over the mix -->
      <div v-if="usePolygon && polyLayer.show" class="poly-overlay" :style="polyStyle" />
      <!-- text caption node: a decoupled overlay above the layer stack -->
      <div
        v-if="useText && textLayer.show"
        class="text-overlay"
        :style="{
          left: textLayer.x + '%', top: textLayer.y + '%',
          fontSize: textLayer.size + 'vw', fontWeight: textLayer.weight,
          color: `hsl(${textLayer.hue},92%,74%)`,
          mixBlendMode: textLayer.blend === 'add' ? 'plus-lighter' : textLayer.blend,
          transform: `translate(-50%,-50%) rotate(${textLayer.rot}deg)`,
        }"
      >{{ textLayer.text }}</div>
    </div>

    <!-- the final blend step: a frozen snapshot of the outgoing mix, cross-faded
         out over each change so nothing hard-cuts (opt-in via "Smooth changes") -->
    <canvas ref="dissolveEl" class="dissolve" :class="{ show: dissolveShow }" />

    <transition name="card-fade">
      <div v-if="note" class="change-card">
        <span class="change-label">now</span>
        <span class="change-text">{{ note }}</span>
      </div>
    </transition>

    <!-- the only thing over the render: one faint corner button that opens the
         panel; it brightens on hover and stays tappable on touch -->
    <v-btn
      v-if="!panelOpen"
      class="panel-toggle"
      icon="mdi-tune-vertical"
      variant="flat" size="small"
      title="Controls"
      @click="panelOpen = true"
    />

    <!-- consolidated options panel: transport + settings + per-layer params -->
    <transition name="ap-panel">
      <div v-if="panelOpen" class="panel" @pointerdown.stop @pointermove.stop>
        <div class="panel-head">
          <v-btn icon="mdi-arrow-left" variant="text" size="small" :to="{ name: 'gallery' }" title="Back to gallery" />
          <span class="panel-title">Autopilot</span>
          <span class="fps" :class="{ low: fps < fpsFloor }">{{ fps }} fps</span>
          <v-btn icon="mdi-help-circle-outline" variant="text" size="small" title="Replay the walkthrough" @click="startTour" />
          <v-btn :icon="isFullscreen ? 'mdi-fullscreen-exit' : 'mdi-fullscreen'" variant="text" size="small" :title="isFullscreen ? 'Exit full screen' : 'Full screen'" @click="fullscreen" />
          <v-btn icon="mdi-close" variant="text" size="small" title="Close controls" @click="panelOpen = false" />
        </div>

        <!-- transport -->
        <div class="panel-transport" data-tour="ap-transport">
          <v-btn icon="mdi-skip-previous" variant="text" size="small" title="Previous routing (←)" :disabled="history.length < 2" @click="back" />
          <v-btn :icon="playing ? 'mdi-pause' : 'mdi-play'" variant="text" size="small" :title="playing ? 'Pause (Space)' : 'Resume (Space)'" @click="playing = !playing" />
          <v-btn icon="mdi-skip-next" variant="text" size="small" :title="redo.length ? 'Forward (→)' : 'Next move now (→)'" @click="forward" />
          <!-- countdown with a circular progress ring around the number -->
          <span class="countdown-ring" :title="playing ? 'Time until the next change' : 'Paused'">
            <svg viewBox="0 0 36 36">
              <circle class="ring-bg" cx="18" cy="18" r="15.5" />
              <circle class="ring-fg" cx="18" cy="18" r="15.5"
                :stroke-dasharray="97.4"
                :stroke-dashoffset="97.4 * (1 - dwellProgress)" />
            </svg>
            <span class="ring-num">{{ playing ? dwellShown : '‖' }}</span>
          </span>
          <v-btn icon="mdi-dice-5-outline" variant="text" size="small" title="Full reroll (R)" @click="reroll" />
        </div>
        <div class="panel-transport">
          <v-btn
            :icon="micOn ? 'mdi-microphone' : 'mdi-microphone-off'"
            variant="text" size="small"
            :color="micOn ? 'primary' : undefined"
            title="Mic — audio reactivity (M)"
            @click="toggleMic"
          />
          <v-btn
            :icon="camOn ? 'mdi-camera' : 'mdi-camera-off'"
            variant="text" size="small"
            :color="camOn ? 'primary' : undefined"
            :loading="camBusy"
            title="Camera — feed the live camera through filters (C)"
            @click="toggleCamera"
          />
          <v-btn icon="mdi-content-save-outline" variant="text" size="small" title="Save the current mix as a Patch (S)" @click="saveAsPatch" />
          <v-btn icon="mdi-vector-polyline" variant="text" size="small" title="Edit the current mix in the Patch node editor" @click="editInPatch" />
          <v-btn
            icon="mdi-open-in-new"
            variant="text" size="small"
            :color="popupOpen ? 'primary' : undefined"
            title="Pop the render out to a new window — drag it to a second display"
            @click="togglePopup"
          />
        </div>

        <div class="panel-scroll" data-tour="ap-settings">
          <!-- ── Current mix ──────────────────────────────────────────────── -->
          <button class="drawer-head" @click="toggleSection('mix')">
            <span>Current mix</span><span>{{ sections.mix ? '▾' : '▸' }}</span>
          </button>
          <div v-show="sections.mix" class="drawer-body">
            <div v-if="plannedTitle" class="planned">next → {{ plannedTitle }}</div>
            <div class="mix-list">
              <div v-for="l in liveLayers()" :key="l.id" class="mix-item" :class="{ locked: l.locked, planned: plannedNext?.targetId === l.id }">
                <span class="mix-kind" :title="l.kind">{{ l.kind === 'filter' ? '⧉' : '◆' }}</span>
                <span class="mix-name">{{ titleOf(l.slug) }}</span>
                <span v-if="l.feed" class="mix-feed" :title="'feed: ' + feedLabel(l.feed)">◉ {{ feedLabel(l.feed) }}</span>
                <button class="mix-btn" :title="l.locked ? 'Unlock' : 'Lock — keep this layer'" @click="toggleLock(l)">{{ l.locked ? '🔒' : '🔓' }}</button>
                <button class="mix-btn" :disabled="l.locked" title="Swap this layer next (preview)" @click="planSwap(l)">⇄</button>
              </div>
              <div v-if="!liveLayers().length" class="waiting">building the mix…</div>
            </div>
          </div>

          <!-- ── Settings ─────────────────────────────────────────────────── -->
          <button class="drawer-head" @click="toggleSection('settings')">
            <span>Settings</span><span>{{ sections.settings ? '▾' : '▸' }}</span>
          </button>
          <div v-show="sections.settings" class="drawer-body">
            <div class="set-row">Evolution mode</div>
            <select class="mode-select" :value="evolveMode" @change="evolveMode = $event.target.value; persistSettings()">
              <option v-for="m in EVOLVE_MODES" :key="m" :value="m">{{ m }}</option>
            </select>
            <p class="set-sub mb-2">{{ MODE_BLURB[evolveMode] }}</p>
            <div class="set-row">Seconds between changes: {{ dwell }}s</div>
            <v-slider v-model="dwellIdx" density="compact" hide-details :min="0" :max="DWELL_STOPS.length - 1" :step="1" :ticks="true" @end="persistSettings" />
            <div class="set-row">Perf budget: {{ perfBudget }} (bigger = richer mixes)</div>
            <v-slider v-model="perfBudget" density="compact" hide-details :min="4" :max="24" :step="1" @end="persistSettings" />
            <div class="set-row">Resolution</div>
            <v-btn-toggle v-model="resolution" density="compact" mandatory divided class="mt-1 mb-4 res-toggle" @update:model-value="persistSettings">
              <v-btn value="low" size="x-small">Low</v-btn>
              <v-btn value="medium" size="x-small">Med</v-btn>
              <v-btn value="high" size="x-small">High</v-btn>
              <v-btn value="native" size="x-small">Native</v-btn>
            </v-btn-toggle>
            <v-checkbox v-model="evolveOptions" density="compact" hide-details label="Evolve each effect's options over time" @change="persistSettings" />
            <v-checkbox v-model="showNotes" density="compact" hide-details label="Show change title-card" @change="persistSettings" />
            <v-checkbox v-model="smoothChanges" density="compact" hide-details label="Smooth changes (blend between)" @change="persistSettings" />
            <v-checkbox v-model="lowSkip" density="compact" hide-details label="Auto-thin the mix on low FPS" @change="persistSettings" />
            <div v-if="lowSkip" class="set-row">FPS floor: {{ fpsFloor }}</div>
            <v-slider v-if="lowSkip" v-model="fpsFloor" density="compact" hide-details :min="10" :max="50" :step="1" @end="persistSettings" />
            <div class="panel-sub">Layer types</div>
            <p class="set-sub mb-1">Effects are always the base. Pick which other node types the mix may reach for.</p>
            <v-checkbox v-model="useFilters" density="compact" hide-details label="Filters (post-process the mix)" @change="persistSettings" />
            <v-checkbox v-model="useText" density="compact" hide-details label="Text captions" @change="persistSettings" />
            <v-checkbox v-model="useGeo" density="compact" hide-details label="Geometry (3D shapes)" @change="persistSettings" />
            <v-checkbox v-model="usePolygon" density="compact" hide-details label="Polygon shapes" @change="persistSettings" />
            <v-checkbox v-model="useMask" density="compact" hide-details label="Mask the mix to a polygon" @change="persistSettings" />
            <v-checkbox v-model="usePortal" density="compact" hide-details label="Portal (picture-in-picture / kaleidoscope)" @change="persistSettings" />
            <v-checkbox v-model="useCamera" density="compact" hide-details label="Camera (as a filter source)" @change="persistSettings" />
            <v-checkbox v-model="useMedia" density="compact" hide-details label="Media clips (as a filter source)" @change="persistSettings" />
            <v-checkbox v-model="useAudioMap" density="compact" hide-details label="Audio-map effects when the mic is on" @change="onAudioMapToggle" />
            <p class="set-sub mb-1">
              {{ liveSourceHint }}
            </p>
          </div>

          <!-- ── Effects in rotation ──────────────────────────────────────── -->
          <button class="drawer-head" @click="toggleSection('effects')">
            <span>Effects in rotation</span><span>{{ sections.effects ? '▾' : '▸' }}</span>
          </button>
          <div v-show="sections.effects" class="drawer-body">
            <div class="set-row d-flex justify-space-between align-center">
              <span class="set-sub">shared with Settings</span>
              <button class="mini-clear" @click="settings.enableAllEffects()">all</button>
            </div>
            <div class="eff-list">
              <label v-for="s in allEffects" :key="s.slug" class="eff-item">
                <input type="checkbox" :checked="settings.isEffectEnabled(s.slug)" @change="toggleEffect(s.slug)" />
                {{ s.title }}
              </label>
            </div>
          </div>

          <!-- ── Layer params & mappings ──────────────────────────────────── -->
          <button class="drawer-head" @click="toggleSection('layers')">
            <span>Layer params &amp; mappings</span><span>{{ sections.layers ? '▾' : '▸' }}</span>
          </button>
          <div v-show="sections.layers" class="drawer-body">
          <template v-if="layerControls.length">
            <div v-for="c in layerControls" :key="c.id" class="layer-sec">
              <button class="sec-head" @click="c.open = !c.open">
                <span>{{ c.title }}</span><span>{{ c.open ? '▾' : '▸' }}</span>
              </button>
              <div v-if="c.open" class="sec-body">
                <template v-for="(spec, name) in c.schema" :key="name">
                  <label v-if="spec.type === 'bool'" class="chk">
                    <input type="checkbox" :checked="c.values[name]" @change="setParam(c, name, $event.target.checked)" /> {{ spec.label ?? name }}
                  </label>
                  <button v-else-if="spec.type === 'action'" class="act-btn" @click="c.win.postMessage({ type: 'sketch:action', name }, '*')">{{ spec.label ?? name }}</button>
                  <label v-else-if="spec.type === 'select'">
                    {{ spec.label ?? name }}
                    <select :value="c.values[name]" @change="setParam(c, name, $event.target.value)">
                      <option v-for="o in spec.options" :key="o" :value="o">{{ o }}</option>
                    </select>
                  </label>
                  <label v-else>
                    {{ spec.label ?? name }}
                    <input v-if="isLog(spec)" type="range" min="0" max="1" step="0.001" :value="toPos(c.values[name], spec)" @input="setParam(c, name, tidy(fromPos(+$event.target.value, spec), spec))" />
                    <input v-else type="range" :min="spec.min" :max="spec.max" :step="spec.step ?? 0.01" :value="c.values[name]" @input="setParam(c, name, +$event.target.value)" />
                  </label>
                </template>
                <div class="map-head">
                  <span>Mappings</span>
                  <button class="mini" title="Add mapping" @click="addMapping(c)">+</button>
                </div>
                <div v-for="(m, mi) in c.mappings" :key="mi" class="map-row">
                  <select v-model="m.source" @change="syncMappings(c)">
                    <optgroup v-for="[g, list] in INPUT_GROUPS" :key="g" :label="g">
                      <option v-for="src in list" :key="src" :value="src">{{ src }}</option>
                    </optgroup>
                  </select>
                  <span>→</span>
                  <select v-model="m.param" @change="syncMappings(c)">
                    <option v-for="pn in numericParams(c)" :key="pn" :value="pn">{{ pn }}</option>
                  </select>
                  <input type="range" min="-1" max="1" step="0.05" v-model.number="m.amount" title="amount" @input="syncMappings(c)" />
                  <input type="range" min="0" max="0.98" step="0.02" :value="m.smooth ?? 0" title="smoothing" @input="m.smooth = +$event.target.value; syncMappings(c)" />
                  <button class="mini" title="Remove" @click="removeMapping(c, mi)">×</button>
                </div>
              </div>
            </div>
          </template>
          <div v-else class="waiting">waiting for the mix…</div>
          </div>
        </div>
      </div>
    </transition>

    <TourOverlay v-model="tourActive" :steps="tourSteps" @finish="finishTour" />
  </div>
</template>

<style scoped>
.autopilot { position: fixed; inset: 0; background: #05060a; z-index: 2000; overflow: hidden; }
.scene { position: absolute; inset: 0; isolation: isolate; background: #05060a; }
.layer {
  position: absolute; inset: 0; width: 100%; height: 100%; border: 0;
  transition: opacity 1.5s ease;
}
/* Geometry / portal canvas nodes + polygon shape node — overlays above the stack. */
.overlay-canvas { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.geo-z { z-index: 2; }
.portal-z { z-index: 3; }
.poly-overlay { position: absolute; inset: 0; z-index: 2; pointer-events: none; }
/* Text-caption node: a decoupled overlay above the layer stack. */
.text-overlay {
  position: absolute; z-index: 4; pointer-events: none; white-space: nowrap;
  font-family: 'Poppins', var(--bw-font-ui, system-ui, sans-serif); letter-spacing: 0.04em; line-height: 1;
  text-shadow: 0 2px 18px rgba(0, 0, 0, 0.55);
  animation: cap-in 0.8s ease;
}
@keyframes cap-in { from { opacity: 0; filter: blur(6px); } to { opacity: 1; filter: none; } }
/* The final blend step: a frozen frame of the outgoing mix, snapped opaque then
   cross-faded out so every change dissolves instead of cutting. */
.dissolve {
  position: absolute; inset: 0; width: 100%; height: 100%;
  z-index: 7; pointer-events: none;
  opacity: 0; transition: opacity 0.9s ease;
}
.dissolve.show { opacity: 1; transition: none; }
/* The change notice: a title card that slides in at the bottom-right. */
.change-card {
  position: absolute; right: 16px; bottom: 16px; z-index: 10; pointer-events: none;
  display: flex; flex-direction: column; gap: 1px; max-width: 46vw;
  padding: 8px 14px; border-radius: 10px;
  background: rgba(var(--bw-panel-rgb, 14, 16, 24), calc(0.82 * var(--bw-panel-alpha, 1))); border: 1px solid rgba(255, 190, 120, 0.28);
  border-left: 3px solid rgba(255, 190, 120, 0.9);
  backdrop-filter: blur(6px); box-shadow: 0 6px 24px rgba(0, 0, 0, 0.45);
}
.change-label {
  font: 600 9px var(--bw-font-ui, system-ui, sans-serif); letter-spacing: 0.12em; text-transform: uppercase;
  color: #b98a58;
}
.change-text {
  font: 500 15px var(--bw-font-ui, system-ui, sans-serif); color: #ffe6c8;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.card-fade-enter-active, .card-fade-leave-active { transition: opacity 0.4s ease, transform 0.4s ease; }
.card-fade-enter-from, .card-fade-leave-to { opacity: 0; transform: translateY(10px); }
/* The lone affordance over the render: a faint corner button that brightens
   on hover and stays tappable on touch. Everything else lives in the panel. */
.panel-toggle {
  position: absolute; top: 10px; right: 10px; z-index: 20;
  opacity: 0.3; transition: opacity 0.25s;
  background: rgba(var(--bw-panel-rgb, 16, 18, 26), calc(0.6 * var(--bw-panel-alpha, 1))) !important;
}
.panel-toggle:hover { opacity: 1; }
@media (hover: none) { .panel-toggle { opacity: 0.55; } }

/* Consolidated controls panel — a right-side sheet that holds the transport,
   settings and per-layer params, so nothing else clutters the visuals. */
.panel {
  position: absolute; top: 0; right: 0; bottom: 0; z-index: 21;
  width: min(320px, 92vw); display: flex; flex-direction: column;
  background: rgba(var(--bw-panel-rgb, 14, 16, 24), calc(0.94 * var(--bw-panel-alpha, 1))); border-left: 1px solid rgba(255, 255, 255, 0.12);
  backdrop-filter: blur(6px);
}
.panel-head {
  display: flex; align-items: center; gap: 4px; padding: 6px 8px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
.panel-title { font: 600 13px var(--bw-font-ui, system-ui, sans-serif); color: var(--bw-text-strong, #e8ecf5); margin-right: auto; }
.panel-transport {
  display: flex; align-items: center; gap: 2px; padding: 4px 8px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}
.panel-scroll { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 6px; }
/* Collapsible drawer sections. */
.drawer-head {
  display: flex; align-items: center; justify-content: space-between; width: 100%;
  padding: 7px 10px; margin-top: 2px; border: 0; cursor: pointer;
  background: rgba(255,255,255,0.06); border-radius: 8px;
  font: 700 11px var(--bw-font-ui, system-ui, sans-serif); color: var(--bw-text-strong, #e8ecf5); text-transform: uppercase; letter-spacing: 0.04em;
}
.drawer-head:hover { background: rgba(255,255,255,0.1); }
.drawer-body { display: flex; flex-direction: column; gap: 6px; padding: 6px 2px 4px; }
.panel-sub {
  margin-top: 10px; padding-top: 8px; border-top: 1px solid rgba(255, 255, 255, 0.08);
  font: 600 11px var(--bw-font-ui, system-ui, sans-serif); color: var(--bw-text-muted, #9aa4c0); text-transform: uppercase; letter-spacing: 0.04em;
}
.ap-panel-enter-active, .ap-panel-leave-active { transition: transform 0.28s ease, opacity 0.28s ease; }
.ap-panel-enter-from, .ap-panel-leave-to { transform: translateX(20px); opacity: 0; }

.fps { font: 12px var(--bw-font-mono, ui-monospace, monospace); color: #8f8; }
.fps.low { color: #f88; }
.countdown { font: 12px var(--bw-font-mono, ui-monospace, monospace); color: var(--bw-text-muted, #9aa4c0); min-width: 48px; text-align: right; margin-right: auto; }
/* Countdown with a circular progress ring drawn around the number. */
/* Grid-stack the ring and the number in one cell so both are perfectly centred,
   with room for up to three digits (the dwell can now reach 360 s). */
.countdown-ring { display: inline-grid; place-items: center; width: 36px; height: 36px; margin-right: auto; }
.countdown-ring svg { grid-area: 1 / 1; width: 36px; height: 36px; transform: rotate(-90deg); }
.countdown-ring .ring-bg { fill: none; stroke: rgba(255,255,255,0.12); stroke-width: 3; }
.countdown-ring .ring-fg { fill: none; stroke: var(--bw-accent, #7c8cff); stroke-width: 3; stroke-linecap: round; transition: stroke-dashoffset 0.9s linear; }
.ring-num { grid-area: 1 / 1; font: 600 10px/1 var(--bw-font-mono, ui-monospace, monospace); color: var(--bw-text, #cdd3e0); text-align: center; }
.planned { font: 11px var(--bw-font-ui, system-ui, sans-serif); color: #ffcf9a; background: rgba(60,42,20,0.5); border: 1px solid rgba(255,190,120,0.3); border-radius: 6px; padding: 3px 8px; }
.mix-list { display: flex; flex-direction: column; gap: 3px; margin-bottom: 4px; }
.mix-item { display: flex; align-items: center; gap: 6px; padding: 3px 6px; border-radius: 6px; background: rgba(255,255,255,0.04); border: 1px solid transparent; }
.mix-item.locked { border-color: rgba(var(--bw-accent-rgb, 124, 140, 255), 0.5); background: rgba(var(--bw-accent-rgb, 124, 140, 255), 0.1); }
.mix-item.planned { border-color: rgba(255,190,120,0.5); }
.mix-kind { color: var(--bw-accent, #7c8cff); font-size: 11px; width: 12px; text-align: center; }
.mix-name { flex: 1; font: 11px var(--bw-font-ui, system-ui, sans-serif); color: var(--bw-text, #dfe4f0); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mix-feed { flex: 0 0 auto; max-width: 40%; font: 9px var(--bw-font-ui, system-ui, sans-serif); color: #8fe6c8; background: rgba(60,180,140,0.14); border: 1px solid rgba(120,230,200,0.3); border-radius: 5px; padding: 0 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mix-btn { background: transparent; border: 0; cursor: pointer; font-size: 12px; line-height: 1; padding: 2px; opacity: 0.85; }
.mix-btn:hover { opacity: 1; }
.mix-btn:disabled { opacity: 0.3; cursor: default; }
.set-row { font: 12px var(--bw-font-ui, system-ui, sans-serif); color: var(--bw-text, #cdd3e0); margin-top: 4px; }
.eff-list { display: flex; flex-direction: column; gap: 2px; max-height: 200px; overflow-y: auto; margin-top: 4px; }
.panel .eff-item { display: flex; flex-direction: row; align-items: center; gap: 6px; font: 11px var(--bw-font-ui, system-ui, sans-serif); color: var(--bw-text, #cdd3e0); }
.mini-clear { font: 10px var(--bw-font-ui, system-ui); color: var(--bw-text-muted, #9aa4c0); background: transparent; border: 1px solid var(--bw-line-strong, #444); border-radius: 4px; padding: 1px 6px; cursor: pointer; }
.layer-sec { border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 8px; overflow: hidden; }
.sec-head {
  width: 100%; display: flex; justify-content: space-between; align-items: center;
  padding: 6px 10px; background: rgba(255, 255, 255, 0.06); border: 0; cursor: pointer;
  font: 600 12px var(--bw-font-ui, system-ui, sans-serif); color: var(--bw-text-strong, #e8ecf5);
}
.sec-body { padding: 8px 10px; display: flex; flex-direction: column; gap: 5px; }
.panel label { display: flex; flex-direction: column; gap: 2px; font: 11px var(--bw-font-ui, system-ui, sans-serif); color: var(--bw-text, #cdd3e0); }
.panel .chk { flex-direction: row; align-items: center; gap: 6px; }
.panel select { background: rgba(var(--bw-panel-rgb, 18, 20, 28), var(--bw-panel-alpha, 1)); color: var(--bw-text, #cdd3e0); border: 1px solid var(--bw-line-strong, #333); border-radius: 4px; font-size: 11px; }
.panel input[type=range] { width: 100%; }
.act-btn { font: 11px var(--bw-font-ui, system-ui, sans-serif); color: var(--bw-text, #cdd3e0); background: rgba(var(--bw-raise-rgb, 26, 29, 40), var(--bw-raise-alpha, 1)); border: 1px solid var(--bw-line-strong, #3a4056); border-radius: 6px; padding: 5px 8px; cursor: pointer; }
.act-btn:hover { border-color: var(--bw-accent, #7c8cff); }
/* Resolution toggle: stretch the four buttons to fill the panel so "Native"
   never spills past the edge. */
.mode-select { width: 100%; background: rgba(var(--bw-panel-rgb, 18, 20, 28), var(--bw-panel-alpha, 1)); color: var(--bw-text-strong, #e8ecf5); border: 1px solid var(--bw-line-strong, #3a4056); border-radius: 6px; font: 12px var(--bw-font-ui, system-ui, sans-serif); padding: 5px 8px; margin-top: 2px; }
.set-sub { font: 11px var(--bw-font-ui, system-ui, sans-serif); color: var(--bw-text-muted, #8a90a0); margin: 2px 0 0; }
.res-toggle { display: flex; width: 100%; height: 30px; }
.res-toggle :deep(.v-btn) { flex: 1 1 0; min-width: 0; padding: 0; letter-spacing: 0; }
.map-head { display: flex; align-items: center; justify-content: space-between; margin-top: 6px; font: 600 10px var(--bw-font-ui, system-ui); color: var(--bw-text-muted, #9aa4c0); text-transform: uppercase; }
.map-row { display: grid; grid-template-columns: 1fr auto 1fr auto; gap: 3px; align-items: center; font-size: 10px; color: var(--bw-text, #cdd3e0); }
.map-row input[type=range] { grid-column: 1 / -1; }
.mini { width: 18px; height: 18px; border-radius: 3px; background: rgba(var(--bw-panel-rgb, 18, 20, 28), var(--bw-panel-alpha, 1)); color: var(--bw-text, #cdd3e0); border: 1px solid var(--bw-line-strong, #333); cursor: pointer; font-size: 12px; line-height: 1; }
.waiting { font: 12px var(--bw-font-ui, system-ui, sans-serif); color: var(--bw-text-muted, #9aa4c0); }
</style>
