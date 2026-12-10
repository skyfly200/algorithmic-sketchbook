// Hydra Live: hydra-synth running inside the sketch runtime.
// Hydra renders to our canvas; the runtime's params and inputs are exposed to the
// patch as plain globals (p1..p4, pulse, low, mid, high) and as Hydra's `a.fft`.
import Hydra from 'hydra-synth'
import { createRuntime } from '../_lib/runtime.js'

const rt = createRuntime()
const canvas = document.getElementById('canvas')

const params = rt.params({
  p1: { value: 0.5, min: 0, max: 1, step: 0.01, label: 'p1' },
  p2: { value: 0.5, min: 0, max: 1, step: 0.01, label: 'p2' },
  p3: { value: 0.5, min: 0, max: 1, step: 0.01, label: 'p3' },
  p4: { value: 0.5, min: 0, max: 1, step: 0.01, label: 'p4' },
  speed: { value: 1, min: 0, max: 4, step: 0.05, label: 'Time speed' },
})
// Pointer swings p2/p3 both ways around the centre; audio pushes p1 up from its base.
rt.mapInput('mouse.x', 'p2', 1, { center: true })
rt.mapInput('mouse.y', 'p3', 1, { center: true })
rt.mapInput('audio.pulse', 'p1', 0.4)

const DEFAULT_CODE = `// p1..p4 are the sketch sliders (0..1). pulse/low/mid/high are audio.
osc(() => 10 + p1 * 40, 0.1, () => 1 + p2 * 2)
  .kaleid(() => 2 + Math.floor(p3 * 8))
  .rotate(() => time * 0.1 + p4 * 6.28)
  .modulate(noise(3, 0.1), () => 0.05 + pulse * 0.3)
  .out()
`
const KEY = 'hydra-live.code'
const ed = document.getElementById('ed')
const box = document.getElementById('code')
const err = document.getElementById('err')
box.value = localStorage.getItem(KEY) || DEFAULT_CODE

// Live values for the patch: a stub for Hydra's audio object (we use the runtime's
// detector, so Hydra never opens the mic itself) and plain globals.
const fft = [0, 0, 0, 0]
const live = { p1: 0, p2: 0, p3: 0, p4: 0, pulse: 0, low: 0, mid: 0, high: 0 }
for (const k of Object.keys(live)) Object.defineProperty(window, k, { get: () => live[k], configurable: true })

const hydra = new Hydra({ canvas, detectAudio: false, makeGlobal: true, autoLoop: false })
hydra.synth.a = { fft, setBins() {}, setCutoff() {}, setSmooth() {}, setScale() {}, show() {}, hide() {} }

function run() {
  try {
    hydra.eval(box.value)
    err.textContent = ''
    localStorage.setItem(KEY, box.value)
  } catch (e) {
    err.textContent = String(e && e.message || e)
  }
}

box.addEventListener('keydown', (e) => {
  e.stopPropagation() // typing must not trigger sketch / viewer shortcuts
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run() }
  if (e.key === 'Tab') { e.preventDefault(); document.execCommand('insertText', false, '  ') }
})
window.addEventListener('keydown', (e) => {
  if (e.target === box) return
  if (e.key === 'e' || e.key === 'E') { e.preventDefault(); ed.classList.toggle('open'); if (ed.classList.contains('open')) box.focus() }
})

function resize() {
  hydra.setResolution(Math.round(innerWidth * rt.pixelRatio), Math.round(innerHeight * rt.pixelRatio))
}
window.addEventListener('resize', resize)
resize()
run()

let last = performance.now()
function frame(now) {
  rt.tick(now)
  const dt = Math.min(100, now - last)
  last = now
  live.p1 = params.p1; live.p2 = params.p2; live.p3 = params.p3; live.p4 = params.p4
  const s = rt.beat.state
  live.pulse = s.pulse; live.low = s.low ?? 0; live.mid = s.mid ?? 0; live.high = s.high ?? 0
  fft[0] = live.low; fft[1] = live.mid; fft[2] = live.high; fft[3] = s.volume ?? s.level ?? 0
  hydra.synth.speed = params.speed
  hydra.tick(dt)
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)
