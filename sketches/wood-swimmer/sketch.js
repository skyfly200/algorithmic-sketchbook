// WoodSwimmer — a real 3D grain field. A cutting plane travels through a virtual
// block of wood one slice at a time (1/500" per slice); each frame is the exact
// cross-section of that 3D field. Rings wrap a pith that forks in two and merges
// back, knots (spherical branch stubs) swell in and vanish as the plane crosses
// them, and the figure morphs continuously between slices.
//
// Drag vertically or scroll to slice by hand; Play / Reverse / Step buttons.
import { createRuntime } from '../_lib/runtime.js'

const rt = createRuntime()
const SLICE_INCH = 1 / 500 // thickness of one slice
const SLICES_PER_UNIT = 140 // slices per world unit of depth (feature scale)

const PRESETS = {
  'Burl Oak': { density: 9, warp: 1.5, knots: 0.8, latewood: 0.55, fork: 0.7, spalt: 0, early: '#c9a066', late: '#8a5a2b', knot: '#3a2210' },
  'Black Walnut': { density: 14, warp: 0.8, knots: 0.35, latewood: 0.65, fork: 0.4, spalt: 0, early: '#6b4a34', late: '#2b1a10', knot: '#120a05' },
  Cherry: { density: 11, warp: 0.6, knots: 0.25, latewood: 0.4, fork: 0.35, spalt: 0, early: '#d98a5f', late: '#a24f2c', knot: '#4a1f10' },
  'Spalted Maple': { density: 12, warp: 0.9, knots: 0.3, latewood: 0.3, fork: 0.5, spalt: 0.85, early: '#ecdcb8', late: '#c9aa72', knot: '#5a3a1a' },
  'Olive Ash': { density: 8, warp: 1.1, knots: 0.55, latewood: 0.5, fork: 0.6, spalt: 0.15, early: '#cdbd7a', late: '#7a7a38', knot: '#2f2a10' },
}
const FIRST = 'Burl Oak'

const params = rt.params({
  species: { value: FIRST, type: 'select', options: Object.keys(PRESETS), label: 'Species (load preset)' },
  play: { value: true, type: 'bool', label: 'Play' },
  reverse: { value: false, type: 'bool', label: 'Reverse' },
  rate: { value: 24, min: 0.5, max: 400, step: 0.5, scale: 'log', label: 'Slice rate (slices/s)' },
  density: { value: 9, min: 2, max: 30, step: 0.5, label: 'Ring density' },
  warp: { value: 1.5, min: 0, max: 3, step: 0.05, label: 'Warp' },
  knots: { value: 0.8, min: 0, max: 1, step: 0.02, label: 'Knots' },
  latewood: { value: 0.55, min: 0, max: 1, step: 0.02, label: 'Latewood depth' },
  fork: { value: 0.7, min: 0, max: 1, step: 0.02, label: 'Pith fork' },
  spalt: { value: 0, min: 0, max: 1, step: 0.02, label: 'Spalting lines' },
  early: { value: '#c9a066', type: 'color', label: 'Earlywood' },
  late: { value: '#8a5a2b', type: 'color', label: 'Latewood' },
  knot: { value: '#3a2210', type: 'color', label: 'Knot' },
  stepBack: { type: 'action', label: '◀ Step back one slice' },
  stepFwd: { type: 'action', label: 'Step forward one slice ▶' },
  newBlock: { type: 'action', label: 'New block' },
})

// A species is a starting point: it loads values into the other controls.
let lastSpecies = params.species
function applySpecies() {
  const p = PRESETS[params.species]
  if (p) rt.setParams({ ...p })
}

let blockSeed = [rt.random(0, 100), rt.random(0, 100), rt.random(0, 100)]
let manual = rt.random(0, 400) // slice offset added by drag / wheel / step
function newBlock() {
  blockSeed = [Math.random() * 100, Math.random() * 100, Math.random() * 100]
  manual = Math.random() * 400 - auto
}
rt.onAction('newBlock', newBlock)
rt.onAction('stepFwd', () => { manual = Math.round(slice()) + 1 - dirPhase() })
rt.onAction('stepBack', () => { manual = Math.round(slice()) - 1 - dirPhase() })

let auto = 0 // integrated auto-slice (kept signed so Reverse runs backwards)
function dirPhase() { return auto }
function slice() { return auto + manual }

const canvas = document.getElementById('canvas')
const CAPTURE = new URLSearchParams(location.search).get('capture') === '1'
const PREVIEW = new URLSearchParams(location.search).get('preview') === '1'
const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: CAPTURE })

const VERT = `#version 300 es
in vec2 position;
void main() { gl_Position = vec4(position, 0.0, 1.0); }`

const FRAG = `#version 300 es
precision highp float;
uniform vec2 u_res;
uniform float u_z;        // depth of the cutting plane, world units
uniform vec3 u_seed;
uniform float u_density, u_warp, u_knots, u_late, u_fork, u_spalt;
uniform vec3 u_early, u_lateCol, u_knotCol;
out vec4 outColor;

float h13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
vec3 h33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
float vnoise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = mix(mix(h13(i), h13(i + vec3(1, 0, 0)), f.x), mix(h13(i + vec3(0, 1, 0)), h13(i + vec3(1, 1, 0)), f.x), f.y);
  float b = mix(mix(h13(i + vec3(0, 0, 1)), h13(i + vec3(1, 0, 1)), f.x), mix(h13(i + vec3(0, 1, 1)), h13(i + vec3(1, 1, 1)), f.x), f.y);
  return mix(a, b, f.z);
}
float fbm(vec3 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) { s += a * vnoise(p); p = p * 2.03 + 11.7; a *= 0.5; }
  return s;
}

void main() {
  float aspect = u_res.x / u_res.y;
  vec2 p = (gl_FragCoord.xy / u_res - 0.5) * vec2(aspect, 1.0) * 1.6;
  float z = u_z;
  vec3 S = u_seed;

  // Pith: wanders slowly with depth and forks in two, then merges back.
  vec2 c = u_warp * 0.22 * vec2(fbm(vec3(0.0, 0.0, z * 0.35) + S) - 0.5, fbm(vec3(5.0, 5.0, z * 0.35) + S) - 0.5);
  float fa = 6.2831 * fbm(vec3(9.0, 1.0, z * 0.2) + S);
  float forkAmt = u_fork * smoothstep(0.45, 0.62, fbm(vec3(3.0, 7.0, z * 0.28) + S * 1.3));
  vec2 sep = vec2(cos(fa), sin(fa)) * forkAmt * 0.38;

  // Domain warp (the "wander" of the grain), 3D so it morphs with the slice.
  vec3 wq = vec3(p * 1.3, z * 0.6) + S;
  vec2 wv = vec2(fbm(wq), fbm(wq + 17.3)) - 0.5;
  vec2 q = p - c + wv * u_warp * 0.35;

  // Distance to the two piths, smooth-min'd so rings wrap both, then one.
  float k = 0.16;
  float d1 = length(q - sep), d2 = length(q + sep);
  float r = -k * log(exp(-d1 / k) + exp(-d2 / k)) + k * 0.69;
  r *= 1.0 + 0.25 * (fbm(vec3(q * 0.8, z * 0.4) + S * 2.0) - 0.5);

  // Knots: spherical branch stubs placed along z. The plane's cross-section of
  // a sphere swells from a point, peaks, and vanishes as it passes through.
  float knotCore = 0.0, knotSwirl = 0.0;
  vec3 kr = vec3(0.0);
  float spacing = 0.55;
  float cell0 = floor(z / spacing);
  for (int n = -2; n <= 2; n++) {
    float cell = cell0 + float(n);
    vec3 hh = h33(vec3(cell, 3.7, 1.9) + S);
    if (hh.z > u_knots) continue;
    float kz = (cell + hh.x) * spacing;
    vec2 kp = (h33(vec3(cell, 8.1, 4.4) + S).xy - 0.5) * 1.7;
    float R = 0.10 + 0.16 * hh.y;
    float dz = z - kz;
    float rad2 = R * R - dz * dz;
    float infl = (R * 2.6) * (R * 2.6) - dz * dz; // rings feel it from further out
    if (infl <= 0.0) continue;
    float dist = length(p - kp);
    float rad = sqrt(max(rad2, 0.0));
    float reach = sqrt(infl);
    float w = 1.0 - smoothstep(rad, reach, dist);       // rings bend toward the knot
    float own = dist * 1.0 + 0.04;
    r = mix(r, own, w * w * 0.85);
    knotCore = max(knotCore, (rad2 > 0.0 ? 1.0 - smoothstep(rad * 0.7, rad, dist) : 0.0));
    knotSwirl = max(knotSwirl, w);
  }

  // Growth rings: slow rise through earlywood, sharp edge into latewood.
  float g = r * u_density + 0.6 * (fbm(vec3(q * 2.0, z * 0.5) + S * 3.0) - 0.5);
  float ring = floor(g);
  float t = fract(g);
  float ringRand = h13(vec3(ring, 2.2, 7.7) + S);
  float widthV = 0.55 + 0.35 * ringRand;           // per-ring latewood extent
  float late = smoothstep(1.0 - widthV, 1.0 - widthV * 0.35, t) * (1.0 - smoothstep(0.93, 1.0, t) * 0.7);
  late *= 0.7 + 0.6 * ringRand;
  float tone = u_late * clamp(late, 0.0, 1.0);

  vec3 col = mix(u_early, u_lateCol, clamp(tone * 1.4, 0.0, 1.0));
  col *= 0.9 + 0.2 * ringRand;

  // Pores / fibre fleck.
  float fleck = vnoise(vec3(gl_FragCoord.xy * 0.45, z * 40.0));
  col *= 1.0 - 0.18 * smoothstep(0.62, 0.9, fleck) * (1.0 - tone);
  col *= 0.94 + 0.12 * vnoise(vec3(q * 60.0, z * 3.0));

  // Spalting: dark wandering zone lines, stable in 3D.
  float sp = abs(fbm(vec3(p * 2.2, z * 0.8) + S * 4.0) - 0.5);
  float line = 1.0 - smoothstep(0.0, 0.025, sp);
  col = mix(col, vec3(0.08, 0.06, 0.05), u_spalt * line * 0.9);
  col *= 1.0 - u_spalt * 0.25 * smoothstep(0.55, 0.8, fbm(vec3(p * 1.1, z * 0.5) + S * 5.0));

  // Knot: dark core with a soft halo of stained wood.
  col = mix(col, u_knotCol, knotSwirl * 0.18);
  col = mix(col, u_knotCol * (0.8 + 0.4 * vnoise(vec3(p * 40.0, z * 5.0))), knotCore);

  outColor = vec4(pow(clamp(col, 0.0, 1.0), vec3(0.95)), 1.0);
}`

function compile(type, source) {
  const shader = gl.createShader(type)
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader))
  return shader
}
const program = gl.createProgram()
gl.attachShader(program, compile(gl.VERTEX_SHADER, VERT))
gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAG))
gl.linkProgram(program)
gl.useProgram(program)

const buffer = gl.createBuffer()
gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
const position = gl.getAttribLocation(program, 'position')
gl.enableVertexAttribArray(position)
gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0)

const u = {}
for (const n of ['u_res', 'u_z', 'u_seed', 'u_density', 'u_warp', 'u_knots', 'u_late', 'u_fork', 'u_spalt', 'u_early', 'u_lateCol', 'u_knotCol'])
  u[n] = gl.getUniformLocation(program, n)

function hexRgb(h) {
  return [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255]
}

// Slice readout, like a sawmill counter.
let readout = null
if (!PREVIEW) {
  readout = document.createElement('div')
  readout.style.cssText = 'position:fixed;left:14px;bottom:12px;font:12px/1.3 ui-monospace,Menlo,monospace;color:#fff;background:rgba(0,0,0,.45);padding:6px 9px;border-radius:6px;pointer-events:none;letter-spacing:.04em;white-space:pre'
  document.body.appendChild(readout)
}

// Hand slicing: drag vertically or scroll.
let dragY = null
canvas.addEventListener('pointerdown', (e) => { dragY = e.clientY; canvas.setPointerCapture(e.pointerId) })
canvas.addEventListener('pointermove', (e) => {
  if (dragY === null) return
  manual += (dragY - e.clientY) * 0.6
  dragY = e.clientY
})
const endDrag = () => { dragY = null }
canvas.addEventListener('pointerup', endDrag)
canvas.addEventListener('pointercancel', endDrag)
canvas.addEventListener('wheel', (e) => { e.preventDefault(); manual -= e.deltaY * 0.15 }, { passive: false })
canvas.style.touchAction = 'none'

function resize() {
  canvas.width = window.innerWidth * rt.pixelRatio
  canvas.height = window.innerHeight * rt.pixelRatio
  gl.viewport(0, 0, canvas.width, canvas.height)
}

function frame(now) {
  rt.tick(now)
  if (params.species !== lastSpecies) { lastSpecies = params.species; applySpecies() }
  // Signed integrated rate: reversing runs backwards without jumping.
  const rate = params.play ? params.rate * (params.reverse ? -1 : 1) : 0
  auto = rt.phase('slice', rate)
  const s = slice()
  gl.uniform2f(u.u_res, canvas.width, canvas.height)
  gl.uniform1f(u.u_z, s / SLICES_PER_UNIT)
  gl.uniform3f(u.u_seed, ...blockSeed)
  gl.uniform1f(u.u_density, params.density)
  gl.uniform1f(u.u_warp, params.warp)
  gl.uniform1f(u.u_knots, params.knots)
  gl.uniform1f(u.u_late, params.latewood)
  gl.uniform1f(u.u_fork, params.fork)
  gl.uniform1f(u.u_spalt, params.spalt)
  gl.uniform3fv(u.u_early, hexRgb(params.early))
  gl.uniform3fv(u.u_lateCol, hexRgb(params.late))
  gl.uniform3fv(u.u_knotCol, hexRgb(params.knot))
  gl.drawArrays(gl.TRIANGLES, 0, 3)
  if (readout) {
    const n = Math.floor(s)
    readout.textContent = `SLICE ${n < 0 ? '-' : ''}${String(Math.abs(n)).padStart(5, '0')}\n${(n * SLICE_INCH).toFixed(3)}″ in  ·  1/500″ per slice`
  }
  requestAnimationFrame(frame)
}

window.addEventListener('resize', resize)
resize()
requestAnimationFrame(frame)
