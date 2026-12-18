<script setup>
import { midiPresetSources } from '../../sketches/_lib/midiPresets.js'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useSketchStore } from '../stores/sketches'
import { useViewerStore, QUALITY_OPTIONS } from '../stores/viewer'
import { useSceneStore } from '../stores/scenes'
import { useSettingsStore } from '../stores/settings'
import { inputParams } from '../lib/inputParams'

// Single source of truth for mapping sources (audio/mouse/tilt/midi/leap/artnet).
import { INPUT_SOURCES } from '../../sketches/_lib/runtime.js'
import { recordFps } from '../registry/localPerf'
import { isLog, toPos, fromPos, tidy } from '../../sketches/_lib/paramScale.js'

const props = defineProps({
  slug: { type: String, required: true },
})

let fpsReadings = 0 // skip warm-up readings before trusting the frame rate

const route = useRoute()
const store = useSketchStore()
const viewer = useViewerStore()
const scenes = useSceneStore()
const settings = useSettingsStore()
const sketch = computed(() => store.bySlug(props.slug))

// Runtime sketches understand the viewer's display params; a standalone imported
// app has its own UI, so its URL is left untouched. Changing a setting changes
// the src, which reloads the frame.
const seed = ref(null)
const frameSrc = computed(() => {
  if (sketch.value?.standalone) return sketch.value?.url
  let s = sketch.value.url + viewer.sketchParams + inputParams(settings)
  if (seed.value != null) s += (s.includes('?') ? '&' : '?') + 'seed=' + seed.value
  return s
})
// Randomize = a fresh generative variation. Reseeding alone only changes
// sketches that derive structure from rt.rng, so most (param-driven) effects
// looked unchanged. Now it also shuffles the sketch's own params: bump the
// seed (reloads the frame) and apply randomized param values once it re-readies.
let pendingRandom = false
function randomize() {
  seed.value = Math.floor(Math.random() * 1e9).toString(36)
  pendingRandom = true
}
function randomizeParams() {
  const sch = controls.value?.schema
  if (!sch) return
  for (const [name, spec] of Object.entries(sch)) {
    if (spec.type === 'bool') setParam(name, Math.random() < 0.5)
    else if (spec.type === 'color')
      setParam(name, '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0'))
    else if (spec.type === 'select' && Array.isArray(spec.options) && spec.options.length)
      setParam(name, spec.options[Math.floor(Math.random() * spec.options.length)])
    else if (typeof spec.min === 'number') {
      setParam(name, tidy(fromPos(Math.random(), spec), spec))
    }
  }
}

const frame = ref(null)
const reloadKey = ref(0)
// Boot cover: opaque while a sketch (re)loads, faded out on sketch:ready (or a
// short fallback for standalone pages that don't announce). Any src/reload
// change re-covers, hiding the black reboot flash.
const booting = ref(true)
let bootFallback = 0
watch([frameSrc, reloadKey], () => { booting.value = true })
function bootDone() { booting.value = false; clearTimeout(bootFallback) }
function onFrameLoad() { clearTimeout(bootFallback); bootFallback = setTimeout(() => { booting.value = false }, 900) }
const showControls = ref(false)

// Populated when the sketch announces its params over postMessage.
const controls = ref(null) // { schema, values, mappings }
const audio = ref({ gain: 1, sens: 0.5, reactive: true }) // audio-input settings (mirrors runtime)
const hasAudioDefaults = ref(false) // does the sketch ship any built-in audio reactivity?
const openPanels = ref(['params']) // which controls sections are expanded
let pendingScene = null

const savedScenes = computed(() => scenes.forSlug(props.slug))
const sceneName = ref('')

function post(msg) {
  frame.value?.contentWindow?.postMessage(msg, '*')
}

function onMessage(e) {
  if (e.source !== frame.value?.contentWindow) return
  // Record the real frame rate on this device so the gallery gauge grades the
  // sketch by how it actually runs here. Skip the first couple of readings
  // (boot/warm-up) and only while playing at a real quality.
  if (e.data?.type === 'sketch:fps') {
    fpsReadings++
    if (fpsReadings > 2 && !paused.value) recordFps(props.slug, e.data.fps)
    return
  }
  if (e.data?.type === 'sketch:learned') { onLearned(e.data.source); return }
  if (e.data?.type !== 'sketch:ready') return
  bootDone() // sketch initialised → fade the boot cover
  controls.value = {
    schema: e.data.schema ?? {},
    values: { ...e.data.values },
    mappings: [...(e.data.mappings ?? [])],
  }
  if (e.data.audio) audio.value = { gain: e.data.audio.gain ?? 1, sens: e.data.audio.sens ?? 0.5, reactive: e.data.audio.reactive ?? true }
  const isAudio = (m) => m.source?.startsWith('audio.') || m.source?.startsWith('beat.')
  hasAudioDefaults.value = (e.data.defaultMappings ?? []).some(isAudio)
  if (pendingScene) {
    const scene = pendingScene
    pendingScene = null
    applyScene(scene)
  } else if (pendingRandom) {
    pendingRandom = false
    randomizeParams()
  }
}

function setParam(name, value) {
  controls.value.values[name] = value
  post({ type: 'sketch:set-param', name, value })
}
// Bipolar params (min < 0 < max, e.g. -1..1) read as "centred on zero": show a
// centre tick, snap to 0 within a small dead-zone, and let a double-click on the
// track reset to 0.
function isBipolar(spec) { return typeof spec.min === 'number' && spec.min < 0 && spec.max > 0 }
function setParamSnapped(name, spec, value) {
  if (isLog(spec)) return setParam(name, tidy(fromPos(value, spec), spec)) // slider reports a 0..1 position
  if (isBipolar(spec) && Math.abs(value) < (spec.max - spec.min) * 0.05) value = 0
  setParam(name, value)
}

function syncMappings() {
  post({ type: 'sketch:set-mappings', mappings: controls.value.mappings })
}

function syncAudio() {
  post({ type: 'sketch:set-audio', gain: audio.value.gain, sens: audio.value.sens, reactive: audio.value.reactive })
}
// whether any mapping (or the sketch's own onBeat) uses audio — gate the panel
const usesAudio = computed(() =>
  (controls.value?.mappings ?? []).some((m) => m.source?.startsWith('audio.') || m.source?.startsWith('beat.')),
)
// show the audio section whenever the sketch can react to audio at all, so the
// built-in-reactivity toggle stays reachable even after it strips the mappings
const audioCapable = computed(() => usesAudio.value || hasAudioDefaults.value)

function addMapping() {
  const firstNumeric = Object.entries(controls.value.schema).find(
    ([, s]) => typeof s.min === 'number',
  )
  if (!firstNumeric) return
  controls.value.mappings.push({ source: 'audio.pulse', param: firstNumeric[0], amount: 0.5, smooth: 0.6 })
  syncMappings()
}

function removeMapping(i) {
  if (learningIndex.value === i) cancelLearn()
  controls.value.mappings.splice(i, 1)
  syncMappings()
}

// OSC / MIDI learn: put a mapping row into "listening" mode; the sketch runtime
// watches its live controllers and posts back the first one that moves, which we
// drop into this row's source. Click again (or wait) to cancel.
const learningIndex = ref(-1)
let learnTimer = 0
function learnMapping(i) {
  if (learningIndex.value === i) { cancelLearn(); return }
  learningIndex.value = i
  post({ type: 'sketch:learn' })
  clearTimeout(learnTimer)
  learnTimer = setTimeout(cancelLearn, 12000)
}
function cancelLearn() {
  if (learningIndex.value < 0) return
  learningIndex.value = -1
  clearTimeout(learnTimer)
  post({ type: 'sketch:learn-cancel' })
}
function onLearned(source) {
  const i = learningIndex.value
  learningIndex.value = -1
  clearTimeout(learnTimer)
  if (i < 0 || !controls.value?.mappings[i]) return
  controls.value.mappings[i].source = source
  syncMappings()
}
// Add a fresh mapping already in learn mode — the fast path: click, then wiggle
// a phone/OSC control (or a MIDI knob) to bind it.
function addLearnMapping() {
  const firstNumeric = Object.entries(controls.value.schema).find(([, s]) => typeof s.min === 'number')
  if (!firstNumeric) return
  controls.value.mappings.push({ source: 'remote.x', param: firstNumeric[0], amount: 1, smooth: 0.5 })
  syncMappings()
  learnMapping(controls.value.mappings.length - 1)
}

// Input sources offered in the mapping editor: MIDI stays hidden until it's
// set up in Settings, then appears as a single entry (channel chosen globally).
const sourceOptions = computed(() => {
  const base = INPUT_SOURCES.filter((s) => !s.startsWith('midi.'))
  return settings.midiEnabled ? [...base, 'midi.cc1', 'midi.note', 'midi.velocity', ...midiPresetSources(settings.midiPreset)] : base
})
const numericParams = computed(() =>
  Object.keys(controls.value?.schema ?? {}).filter(
    (k) => typeof controls.value.schema[k].min === 'number',
  ),
)

function saveScene() {
  if (!controls.value) return
  scenes.save({
    slug: props.slug,
    name: sceneName.value.trim() || `Scene ${savedScenes.value.length + 1}`,
    viewer: { showFps: viewer.showFps, quality: viewer.quality },
    values: { ...controls.value.values },
    mappings: controls.value.mappings.map((m) => ({ ...m })),
    audio: { ...audio.value },
  })
  sceneName.value = ''
}

function applyScene(scene) {
  // Display settings first — if they differ, the iframe reloads and the rest
  // of the scene is re-applied when the sketch announces itself again.
  const willReload =
    scene.viewer.showFps !== viewer.showFps || scene.viewer.quality !== viewer.quality
  if (willReload || !controls.value) pendingScene = scene
  viewer.update({ ...scene.viewer })
  if (scene.audio) audio.value = { gain: scene.audio.gain ?? 1, sens: scene.audio.sens ?? 0.5 }
  if (controls.value) {
    controls.value.values = { ...controls.value.values, ...scene.values }
    controls.value.mappings = scene.mappings.map((m) => ({ ...m }))
    post({ type: 'sketch:apply-scene', values: scene.values, mappings: scene.mappings, audio: scene.audio })
  }
}

// Toggle rather than enter-only: mobile has no Esc key, so an enter-only
// button strands the user in fullscreen with no way back.
const isFullscreen = ref(false)
function fsElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null
}
function fullscreen() {
  if (fsElement()) (document.exitFullscreen || document.webkitExitFullscreen)?.call(document)
  else (frame.value?.requestFullscreen || frame.value?.webkitRequestFullscreen)?.call(frame.value)
}
function onFsChange() {
  isFullscreen.value = !!fsElement()
}

// Space toggles rendering — the runtime freezes its rAF loop on pause.
const paused = ref(false)
function onKey(e) {
  if (e.target.matches('input, textarea, select, [contenteditable]')) return
  if (e.metaKey || e.ctrlKey || e.altKey) return // leave browser/OS combos alone
  const k = e.key.toLowerCase()
  if (e.code === 'Space') { // pause / resume rendering
    e.preventDefault(); paused.value = !paused.value; post({ type: 'sketch:pause', paused: paused.value }); return
  }
  if (k === 'r') { e.preventDefault(); randomize(); return }                 // reseed + shuffle params
  if (k === 'c') { e.preventDefault(); showControls.value = !showControls.value; return } // controls panel
  if (k === 'f') { e.preventDefault(); fullscreen(); return }                // fullscreen
  if (k === 'b') { e.preventDefault(); post({ type: 'sketch:beat', energy: 1 }); return } // manual beat
  if (k >= '1' && k <= '9') {                                                // recall a saved scene
    const s = savedScenes.value[+k - 1]
    if (s) { e.preventDefault(); applyScene(s) }
  }
}

onMounted(() => {
  window.addEventListener('message', onMessage)
  window.addEventListener('keydown', onKey)
  document.addEventListener('fullscreenchange', onFsChange)
  document.addEventListener('webkitfullscreenchange', onFsChange)
  const fromQuery = route.query.scene && scenes.byId(route.query.scene)
  if (fromQuery) {
    pendingScene = fromQuery
    viewer.update({ ...fromQuery.viewer })
    showControls.value = true
  }
})
onUnmounted(() => {
  window.removeEventListener('message', onMessage)
  window.removeEventListener('keydown', onKey)
  document.removeEventListener('fullscreenchange', onFsChange)
  document.removeEventListener('webkitfullscreenchange', onFsChange)
})
</script>

<template>
  <v-container v-if="sketch" fluid class="pa-4 sketch-page">
    <div class="d-flex align-center flex-wrap ga-2 mb-3">
      <v-btn icon="mdi-arrow-left" variant="text" :to="{ name: 'gallery' }" />
      <div class="mr-auto">
        <h1 class="text-h6">{{ sketch.title }}</h1>
        <span class="text-caption text-medium-emphasis">
          {{ sketch.created }}
          <template v-for="tag in [...sketch.tech, ...sketch.tags]" :key="tag">
            · {{ tag }}
          </template>
        </span>
      </div>

      <v-btn
        prepend-icon="mdi-code-tags"
        variant="tonal"
        size="small"
        :href="`https://github.com/skyfly200/algorithmic-sketchbook/tree/main/sketches/${sketch.slug}`"
        target="_blank"
        rel="noopener"
      >
        Source
      </v-btn>
      <v-btn
        v-if="sketch.repo"
        prepend-icon="mdi-github"
        variant="tonal"
        size="small"
        :href="sketch.repo"
        target="_blank"
        rel="noopener"
      >
        Repo
      </v-btn>
      <v-btn
        v-if="sketch.url"
        prepend-icon="mdi-open-in-new"
        variant="tonal"
        size="small"
        :href="sketch.url"
        target="_blank"
        rel="noopener"
      >
        Open
      </v-btn>

      <template v-if="sketch.embed && sketch.url">
        <template v-if="!sketch.standalone">
          <v-btn
            icon="mdi-speedometer"
            variant="text"
            size="small"
            :color="viewer.showFps ? 'primary' : undefined"
            :title="viewer.showFps ? 'Hide FPS counter' : 'Show FPS counter'"
            @click="viewer.update({ showFps: !viewer.showFps })"
          />
          <v-menu>
            <template #activator="{ props: menuProps }">
              <v-btn
                v-bind="menuProps"
                icon="mdi-quality-high"
                variant="text"
                size="small"
                :color="viewer.quality !== 'native' ? 'primary' : undefined"
                title="Graphics quality (lower = smoother)"
              />
            </template>
            <v-list density="compact">
              <v-list-subheader>Graphics quality</v-list-subheader>
              <v-list-item
                v-for="opt in QUALITY_OPTIONS"
                :key="opt.value"
                :title="opt.title"
                :subtitle="opt.subtitle || undefined"
                :active="viewer.quality === opt.value"
                @click="viewer.update({ quality: opt.value })"
              />
            </v-list>
          </v-menu>
          <v-btn
            v-if="controls || savedScenes.length"
            icon="mdi-tune-variant"
            variant="text"
            size="small"
            :color="showControls ? 'primary' : undefined"
            title="Controls & scenes"
            @click="showControls = !showControls"
          />
        </template>
        <v-btn
          icon="mdi-dice-5-outline"
          variant="text"
          size="small"
          title="Randomize — new generative variation"
          @click="randomize"
        />
        <v-btn icon="mdi-refresh" variant="text" size="small" title="Reload the sketch" @click="reloadKey++" />
        <v-btn
          icon="mdi-projector-screen-outline"
          variant="text"
          size="small"
          title="Display mode — fullscreen, switch between effects"
          :to="{ name: 'present-slug', params: { slug: sketch.slug } }"
        />
        <v-btn :icon="isFullscreen ? 'mdi-fullscreen-exit' : 'mdi-fullscreen'" variant="text" size="small" :title="isFullscreen ? 'Exit fullscreen' : 'Fullscreen'" @click="fullscreen" />
      </template>
    </div>

    <p v-if="sketch.description" class="text-body-2 text-medium-emphasis mb-3">
      {{ sketch.description }}
    </p>

    <div class="viewer-body d-flex ga-3 flex-grow-1" style="min-height: 0">
      <div v-if="sketch.embed && sketch.url" class="frame-wrap">
        <iframe
          ref="frame"
          :key="reloadKey"
          :src="frameSrc"
          class="sketch-frame"
          allow="fullscreen; microphone; camera; midi; accelerometer; gyroscope; xr-spatial-tracking"
          @load="onFrameLoad"
        />
        <!-- Boot cover: hides the black flash while a sketch (re)loads. Shows the
             card poster if we have one, else a soft gradient + spinner; fades out
             the moment the sketch announces it's ready. -->
        <div class="boot-cover" :class="{ show: booting }">
          <v-img v-if="sketch.thumbnail" :src="sketch.thumbnail" cover class="boot-poster" />
          <v-progress-circular indeterminate color="primary" size="36" />
        </div>
        <div v-if="paused" class="paused-badge" title="Press Space to resume">
          <v-icon icon="mdi-pause" size="16" /> paused · Space to resume
        </div>
      </div>
      <v-empty-state
        v-else
        icon="mdi-open-in-new"
        title="This project can't be embedded"
        :text="`Use the buttons above to open ${sketch.title} in its own tab.`"
      />

      <v-card v-if="showControls" class="controls-panel pa-2" variant="outlined">
        <v-expansion-panels v-model="openPanels" multiple variant="accordion">
          <!-- Parameters -->
          <v-expansion-panel v-if="controls && Object.keys(controls.schema).length" value="params">
            <v-expansion-panel-title class="text-subtitle-2">Parameters</v-expansion-panel-title>
            <v-expansion-panel-text>
              <div v-for="(spec, name) in controls.schema" :key="name" class="param">
                <v-switch
                  v-if="spec.type === 'bool'"
                  :model-value="controls.values[name]"
                  :label="spec.label ?? name"
                  density="compact"
                  hide-details
                  color="primary"
                  @update:model-value="(v) => setParam(name, v)"
                />
                <v-btn
                  v-else-if="spec.type === 'action'"
                  variant="tonal"
                  size="small"
                  block
                  @click="post({ type: 'sketch:action', name })"
                >{{ spec.label ?? name }}</v-btn>
                <template v-else-if="spec.type === 'select'">
                  <span class="param-label">{{ spec.label ?? name }}</span>
                  <v-select
                    :model-value="controls.values[name]"
                    :items="spec.options"
                    density="compact"
                    hide-details
                    @update:model-value="(v) => setParam(name, v)"
                  />
                </template>
                <template v-else-if="spec.type === 'color'">
                  <span class="param-label">{{ spec.label ?? name }}</span>
                  <input
                    type="color"
                    class="param-color"
                    :value="controls.values[name]"
                    @input="(e) => setParam(name, e.target.value)"
                  />
                </template>
                <template v-else>
                  <span class="param-label">{{ spec.label ?? name }}</span>
                  <v-slider
                    :model-value="isLog(spec) ? toPos(controls.values[name], spec) : controls.values[name]"
                    :min="isLog(spec) ? 0 : spec.min"
                    :max="isLog(spec) ? 1 : spec.max"
                    :step="isLog(spec) ? 0.001 : (spec.step ?? 0.01)"
                    density="compact"
                    hide-details
                    thumb-label
                    :ticks="isBipolar(spec) ? { 0: '' } : undefined"
                    :show-ticks="isBipolar(spec) ? 'always' : false"
                    :title="isBipolar(spec) ? 'double-click to recentre at 0' : undefined"
                    @update:model-value="(v) => setParamSnapped(name, spec, v)"
                    @dblclick="isBipolar(spec) && setParam(name, 0)"
                  >
                    <template v-if="isLog(spec)" #thumb-label>{{ tidy(controls.values[name], spec) }}</template>
                  </v-slider>
                </template>
              </div>
            </v-expansion-panel-text>
          </v-expansion-panel>

          <!-- Input mappings (its own section) -->
          <v-expansion-panel v-if="controls && Object.keys(controls.schema).length" value="mappings">
            <v-expansion-panel-title class="text-subtitle-2">
              Input mappings
              <v-spacer />
              <v-btn
                icon="mdi-school-outline"
                size="x-small"
                variant="tonal"
                color="primary"
                title="Learn: add a mapping, then move a phone / OSC / MIDI control to bind it"
                class="mr-2"
                @click.stop="addLearnMapping"
              />
              <v-btn
                icon="mdi-plus"
                size="x-small"
                variant="tonal"
                title="Add mapping"
                class="mr-2"
                @click.stop="addMapping"
              />
            </v-expansion-panel-title>
            <v-expansion-panel-text>
              <p class="text-caption text-medium-emphasis mb-2">
                Route beat, mouse, tilt, or time inputs into parameters. With no
                mappings a parameter just holds its slider value.
              </p>
              <p v-if="learningIndex >= 0" class="text-caption text-primary mb-2">
                <v-icon icon="mdi-radar" size="14" class="mr-1" />Listening — move a control on your phone (Pad tab), an OSC app, or a MIDI knob to bind it.
              </p>
              <p v-if="!controls.mappings.length" class="text-caption text-disabled mb-1">
                No mappings yet — add one to drive a parameter from an input.
              </p>
              <v-card
                v-for="(m, i) in controls.mappings"
                :key="i"
                variant="tonal"
                class="pa-2 mb-2"
              >
                <div class="d-flex ga-2 align-center">
                  <v-btn
                    :icon="learningIndex === i ? 'mdi-radar' : 'mdi-school-outline'"
                    size="x-small"
                    variant="text"
                    :color="learningIndex === i ? 'primary' : undefined"
                    :title="learningIndex === i ? 'Listening… move a phone / OSC / MIDI control' : 'Learn this source: click, then move a control'"
                    @click="learnMapping(i)"
                  />
                  <v-select
                    v-model="m.source"
                    :items="sourceOptions"
                    density="compact"
                    hide-details
                    @update:model-value="syncMappings"
                  />
                  <v-icon icon="mdi-arrow-right" size="small" />
                  <v-select
                    v-model="m.param"
                    :items="numericParams"
                    density="compact"
                    hide-details
                    @update:model-value="syncMappings"
                  />
                  <v-btn
                    icon="mdi-close"
                    size="x-small"
                    variant="text"
                    @click="removeMapping(i)"
                  />
                </div>
                <v-slider
                  v-model="m.amount"
                  :min="-1"
                  :max="1"
                  :step="0.05"
                  density="compact"
                  hide-details
                  thumb-label
                  label="amount"
                  @update:model-value="syncMappings"
                />
                <v-slider
                  :model-value="m.smooth ?? 0"
                  :min="0"
                  :max="0.98"
                  :step="0.02"
                  density="compact"
                  hide-details
                  thumb-label
                  label="smooth"
                  @update:model-value="(v) => { m.smooth = v; syncMappings() }"
                />
                <v-slider
                  :model-value="m.curve ?? 0"
                  :min="-1"
                  :max="1"
                  :step="0.05"
                  density="compact"
                  hide-details
                  thumb-label
                  label="curve"
                  title="Response shape: right eases out (more sensitive to quiet input), left eases in (only strong input registers)"
                  @update:model-value="(v) => { m.curve = v; syncMappings() }"
                />
                <v-slider
                  :model-value="m.gate ?? 0"
                  :min="0"
                  :max="0.9"
                  :step="0.02"
                  density="compact"
                  hide-details
                  thumb-label
                  label="gate"
                  title="Ignore input below this level, then rescale above it — cuts the noise floor"
                  @update:model-value="(v) => { m.gate = v; syncMappings() }"
                />
                <v-switch
                  :model-value="!!m.center"
                  density="compact"
                  hide-details
                  color="primary"
                  label="centred (±)"
                  title="Swing the param both ways around its value: the input's midpoint is no change, low pulls it down, high pushes it up — e.g. pointer look / steer"
                  @update:model-value="(v) => { if (v) m.center = true; else delete m.center; syncMappings() }"
                />
              </v-card>

              <!-- Audio input (shown when the sketch can react to audio) -->
              <div v-if="audioCapable" class="audio-sens mt-3 pt-2">
                <div class="text-caption text-medium-emphasis mb-1">Audio input</div>
                <v-switch
                  :model-value="audio.reactive"
                  label="Built-in audio reactivity"
                  density="compact"
                  hide-details
                  color="primary"
                  title="Off silences the sketch's built-in audio response entirely — its default mappings, its onBeat, and any direct beat/level reads — so you can wire your own input routings"
                  @update:model-value="(v) => { audio.reactive = v; syncAudio() }"
                />
                <v-slider
                  v-if="audio.reactive && usesAudio"
                  :model-value="audio.sens"
                  :min="0"
                  :max="1"
                  :step="0.02"
                  density="compact"
                  hide-details
                  thumb-label
                  label="sensitivity"
                  title="How readily beats trip and how much quiet audio counts"
                  @update:model-value="(v) => { audio.sens = v; syncAudio() }"
                />
                <v-slider
                  v-if="audio.reactive && usesAudio"
                  :model-value="audio.gain"
                  :min="0.3"
                  :max="4"
                  :step="0.1"
                  density="compact"
                  hide-details
                  thumb-label
                  label="gain"
                  title="Boost the audio bands (level/low/mid/high/volume) feeding the mappings"
                  @update:model-value="(v) => { audio.gain = v; syncAudio() }"
                />
              </div>
            </v-expansion-panel-text>
          </v-expansion-panel>

          <!-- Scenes -->
          <v-expansion-panel value="scenes">
            <v-expansion-panel-title class="text-subtitle-2">Scenes</v-expansion-panel-title>
            <v-expansion-panel-text>
              <div v-if="controls" class="d-flex ga-2 align-center mb-2">
                <v-text-field
                  v-model="sceneName"
                  placeholder="Scene name"
                  density="compact"
                  hide-details
                  @keyup.enter="saveScene"
                />
                <v-btn size="small" color="primary" variant="tonal" @click="saveScene">Save</v-btn>
              </div>
              <p class="text-caption text-medium-emphasis mb-2">
                A scene snapshots parameter values, input mappings, and display
                settings.
              </p>
              <v-list density="compact" class="bg-transparent">
                <v-list-item
                  v-for="scene in savedScenes"
                  :key="scene.id"
                  :title="scene.name"
                  :subtitle="scene.created"
                  class="px-1"
                  @click="applyScene(scene)"
                >
                  <template #append>
                    <v-btn
                      icon="mdi-delete-outline"
                      size="x-small"
                      variant="text"
                      @click.stop="scenes.remove(scene.id)"
                    />
                  </template>
                </v-list-item>
                <v-list-item
                  v-if="!savedScenes.length"
                  title="No saved scenes"
                  class="px-1 text-disabled"
                />
              </v-list>
            </v-expansion-panel-text>
          </v-expansion-panel>
        </v-expansion-panels>

        <p
          v-if="controls && !Object.keys(controls.schema).length"
          class="text-caption text-medium-emphasis pa-2"
        >
          This sketch doesn't expose parameters (see rt.params in
          sketches/_lib/runtime.js).
        </p>
      </v-card>
    </div>
  </v-container>

  <v-container v-else class="pa-6">
    <v-empty-state
      icon="mdi-help-circle-outline"
      title="Sketch not found"
      :text="`No sketch is registered under the slug “${slug}”.`"
    >
      <template #actions>
        <v-btn :to="{ name: 'gallery' }" color="primary">Back to gallery</v-btn>
      </template>
    </v-empty-state>
  </v-container>
</template>

<style scoped>
.sketch-page {
  display: flex;
  flex-direction: column;
  height: calc(100vh - 64px);
}
.frame-wrap {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
}
.sketch-frame {
  flex: 1;
  width: 100%;
  min-height: 0;
  border: 1px solid rgba(255, 255, 255, 0.12);
  border-radius: 8px;
  background: #000;
}
.boot-cover {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  border-radius: 8px;
  overflow: hidden;
  background: radial-gradient(circle at 50% 40%, #1a1f2b, #0a0b0f);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.28s ease;
}
.boot-cover.show { opacity: 1; }
.boot-poster { position: absolute; inset: 0; filter: brightness(0.5) saturate(0.85); }
.paused-badge {
  position: absolute;
  top: 10px;
  left: 10px;
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 999px;
  font: 12px var(--bw-font-ui, system-ui, sans-serif);
  color: #ffd9a0;
  background: rgba(20, 16, 10, 0.82);
  border: 1px solid rgba(255, 200, 130, 0.4);
  pointer-events: none;
}
.controls-panel {
  width: 320px;
  flex-shrink: 0;
  overflow-y: auto;
}
/* On phones, stack the controls below the sketch and let them run full-width
   with a capped height, instead of squeezing a 320px column beside the frame. */
@media (max-width: 720px) {
  .viewer-body { flex-direction: column; }
  .controls-panel { width: 100%; max-height: 45vh; }
}
.param {
  margin-bottom: 10px;
}
.param-label {
  display: block;
  font-size: 11px;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  color: rgba(255, 255, 255, 0.6);
  margin-bottom: 2px;
}
.param-color {
  width: 100%;
  height: 30px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.2);
  border-radius: 6px;
  background: transparent;
  cursor: pointer;
}
/* tighten the accordion so more controls fit */
.controls-panel :deep(.v-expansion-panel-text__wrapper) {
  padding: 8px 12px 12px;
}
.audio-sens {
  border-top: 1px solid rgba(255, 255, 255, 0.12);
}
</style>
