// Thin-film interference: a drop spreads into a swirling iridescent film.
// Colour is computed physically: for 16 wavelengths the Airy reflectance of a
// film of thickness d (front + back surface reflections, optical path
// difference OPD = 2·n·d·cosθ, constructive where OPD = (m + ½)λ) is weighted by
// CIE colour-matching functions and converted to sRGB. The thickness field is a
// domain-warped fbm that advects outward from each drop.
import { createRuntime } from '../_lib/runtime.js'

const rt = createRuntime()
const canvas = document.getElementById('canvas')
const CAPTURE = new URLSearchParams(location.search).get('capture') === '1'
const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: CAPTURE })

const PRESET_NAMES = ['Oil on water', 'Soap film', 'Petrol slick', 'Beetle shell']
// Controls a preset loads, plus look values that only the preset carries
// (substrate index under the film, reflectivity gain, background, gravity drain).
const PRESETS = {
  'Oil on water': { thickness: 420, ior: 1.47, turbulence: 0.8, flow: 0.6, octaves: 5, sub: 1.33, gain: 1.5, grav: 0, expo: 5, bg: [0.012, 0.02, 0.03] },
  'Soap film': { thickness: 450, ior: 1.33, turbulence: 1.2, flow: 0.9, octaves: 4, sub: 1.0, gain: 1.3, grav: 1, expo: 7, bg: [0.01, 0.012, 0.018] },
  'Petrol slick': { thickness: 1100, ior: 1.4, turbulence: 1.5, flow: 0.35, octaves: 6, sub: 1.33, gain: 1.5, grav: 0, expo: 6, bg: [0.015, 0.015, 0.02] },
  'Beetle shell': { thickness: 380, ior: 1.56, turbulence: 0.35, flow: 0.15, octaves: 3, sub: 1.85, gain: 1.9, grav: 0, expo: 1.3, bg: [0.004, 0.012, 0.006] },
}

const params = rt.params({
  preset: { value: 'Oil on water', type: 'select', options: PRESET_NAMES, label: 'Preset' },
  thickness: { value: 420, min: 100, max: 2000, step: 10, scale: 'log', label: 'Thickness (nm)' },
  ior: { value: 1.47, min: 1.1, max: 2.4, step: 0.01, label: 'Refractive index' },
  turbulence: { value: 0.8, min: 0, max: 2, step: 0.02, label: 'Turbulence' },
  flow: { value: 0.6, min: 0, max: 3, step: 0.02, label: 'Flow speed' },
  angle: { value: 40, min: 0, max: 80, step: 1, label: 'Light angle (°)' },
  octaves: { value: 5, min: 1, max: 7, step: 1, label: 'Octaves' },
})
// the pointer bends the light: centred, so the middle of the screen is no change
rt.mapInput('mouse.y', 'angle', 1, { center: true })
rt.mapInput('audio.pulse', 'turbulence', 0.3)

let lastPreset = params.preset
let look = PRESETS[params.preset]
function applyPreset() {
  const p = PRESETS[params.preset]
  if (!p) return
  look = p
  rt.setParams({ thickness: p.thickness, ior: p.ior, turbulence: p.turbulence, flow: p.flow, octaves: p.octaves })
}

// ---- spectral tables (CIE 1931 via Wyman et al. 2013 fit) ------------------
const NL = 16
const LAMBDA = (i) => 400 + (i * 300) / (NL - 1)
const g = (l, mu, s1, s2) => Math.exp(-0.5 * (((l - mu) / (l < mu ? s1 : s2)) ** 2))
const cmf = (l) => [
  1.056 * g(l, 599.8, 37.9, 31.0) + 0.362 * g(l, 442.0, 16.0, 26.7) - 0.065 * g(l, 501.1, 20.4, 26.2),
  0.821 * g(l, 568.8, 46.9, 40.5) + 0.286 * g(l, 530.9, 16.3, 31.1),
  1.217 * g(l, 437.0, 11.8, 36.0) + 0.681 * g(l, 459.0, 26.0, 13.8),
]
function spectralTable() {
  const xyz = Array.from({ length: NL }, (_, i) => cmf(LAMBDA(i)))
  const ysum = xyz.reduce((a, c) => a + c[1], 0)
  const rgb = xyz.map(([x, y, z]) => {
    x /= ysum; y /= ysum; z /= ysum
    return [3.2406 * x - 1.5372 * y - 0.4986 * z, -0.9689 * x + 1.8758 * y + 0.0415 * z, 0.0557 * x - 0.204 * y + 1.057 * z]
  })
  // white-balance so a flat spectrum (R = 1 everywhere) is exactly white
  const white = [0, 1, 2].map((k) => rgb.reduce((a, c) => a + c[k], 0))
  return rgb.map((c) => c.map((v, k) => v / white[k]))
}
const W = spectralTable()
const f3 = (v) => v.map((x) => x.toFixed(5)).join(',')
const TABLE = `const float LAM[${NL}] = float[](${Array.from({ length: NL }, (_, i) => LAMBDA(i).toFixed(1)).join(',')});
const vec3 WRGB[${NL}] = vec3[](${W.map((c) => `vec3(${f3(c)})`).join(',')});`

const BAR_MAX = 1500 // nm shown on the Newton's-colour scale bar
const MAXD = 8
const MAXS = 12

const VERT = `#version 300 es
in vec2 position;
void main() { gl_Position = vec4(position, 0.0, 1.0); }`

const FRAG = `#version 300 es
precision highp float;
uniform vec2 u_res;
uniform float u_time, u_ft, u_T, u_n, u_turb, u_cosI, u_sub, u_gain, u_grav, u_expo, u_pr;
uniform int u_oct, u_nd, u_mode;
uniform vec4 u_drop[${MAXD}];
uniform vec4 u_stir[${MAXS}];
uniform float u_stirT[${MAXS}];
uniform vec2 u_probe;
uniform vec3 u_bg;
uniform vec4 u_bar; // x0, y0 (from bottom), width, height in canvas px
out vec4 outColor;
${TABLE}

float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p) {
  float s = 0.0, a = 0.5, n = 0.0;
  mat2 R = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 7; i++) {
    if (i >= u_oct) break;
    s += a * vnoise(p); n += a;
    p = R * p * 2.03 + 11.7; a *= 0.5;
  }
  return s / n;
}

// Airy reflectance of a film (index n over a substrate u_sub) summed against the
// colour-matching weights. Constructive where 2·n·d·cosθt = (m + ½)λ.
vec3 filmRGB(float d) {
  float n = u_n;
  float sinT = sqrt(max(0.0, 1.0 - u_cosI * u_cosI)) / n;
  float cosT = sqrt(max(0.0, 1.0 - sinT * sinT));
  float graz = pow(1.0 - u_cosI, 4.0);
  float k = u_gain * (1.0 + 2.5 * graz);
  float r12 = clamp((1.0 - n) / (1.0 + n) * k, -0.95, 0.95);
  float r23 = clamp((n - u_sub) / (n + u_sub) * k, -0.95, 0.95);
  float a = r12 * r12 + r23 * r23, b = 2.0 * r12 * r23, c = 1.0 + r12 * r12 * r23 * r23;
  vec3 rgb = vec3(0.0);
  float opd = 2.0 * n * d * cosT;
  for (int i = 0; i < ${NL}; i++) {
    float cd = cos(6.2831853 * opd / LAM[i]);
    float R = (a + b * cd) / (c + b * cd);
    rgb += R * WRGB[i];
  }
  return max(rgb, 0.0);
}
vec3 tone(vec3 c) { return pow(1.0 - exp(-c * u_expo), vec3(1.0 / 2.2)); }

// thickness (nm) and coverage of the film at p (units: short screen side = 1)
vec2 film(vec2 p) {
  // stirring: recent drag impulses push the film along the stroke
  vec2 q0 = p;
  for (int j = 0; j < ${MAXS}; j++) {
    vec4 s = u_stir[j];
    vec2 dv = p - s.xy;
    float age = u_time - u_stirT[j];
    float w = exp(-dot(dv, dv) * 90.0) * exp(-age * 0.7);
    q0 -= s.zw * w * 7.0;
  }
  float d = 0.0, keep = 1.0; // keep = fraction not covered by any drop
  for (int i = 0; i < ${MAXD}; i++) {
    if (i >= u_nd) break;
    vec4 dr = u_drop[i];
    float age = max(u_ft - dr.z, 0.0);
    vec2 rel = q0 - dr.xy;
    float r = length(rel);
    vec2 dir = rel / (r + 1e-4);
    float seed = dr.w;
    float R0 = 0.16 + 0.44 * (1.0 - exp(-age * 0.3));
    float wob = 1.0 + 0.3 * u_turb * (fbm(dir * 1.7 + seed + age * 0.05) - 0.5);
    float R = R0 * wob;
    if (r > R * 1.02) continue;
    // advect: the pattern flows outward and winds into a slow swirl
    float sw = u_turb * 0.9 * exp(-r * 2.5) * sin(age * 0.25 + seed);
    float cs = cos(sw), sn = sin(sw);
    vec2 q = mat2(cs, -sn, sn, cs) * rel - rel / (r + 0.15) * (0.1 * age); // smooth at the centre
    vec2 w1 = vec2(fbm(q * 2.0 + seed), fbm(q * 2.0 + vec2(5.2, 1.3) + seed));
    vec2 w2 = vec2(fbm(q * 2.0 + 3.0 * (w1 - 0.5) * u_turb + vec2(1.7, 9.2)), fbm(q * 2.0 + 3.0 * (w1 - 0.5) * u_turb + vec2(8.3, 2.8)));
    float f = fbm(q * 1.7 + 4.0 * u_turb * (w2 - 0.5) + seed);
    float prof = pow(clamp(1.0 - r / R, 0.0, 1.0), 0.45);
    float drain = mix(1.0, 0.45, 1.0 - exp(-age * 0.02));
    float di = u_T * prof * (0.35 + 0.95 * f) * drain;
    d += di;
    keep *= smoothstep(R * 0.96, R, r);
  }
  float cov = 1.0 - keep;
  d *= mix(1.0, clamp(0.55 + p.y * 1.1, 0.25, 1.4), u_grav); // soap drains downward
  return vec2(d, cov);
}

void main() {
  vec2 px = gl_FragCoord.xy;
  float m = min(u_res.x, u_res.y);
  if (u_mode == 1) { // probe: encode thickness + coverage at u_probe into one pixel
    vec2 f = film(u_probe);
    float v = clamp(f.x, 0.0, 4095.9) / 4096.0 * 65535.0;
    outColor = vec4(floor(v / 256.0) / 255.0, mod(v, 256.0) / 255.0, f.y, 1.0);
    return;
  }
  // Newton's colour scale bar (thickness 0 .. ${BAR_MAX} nm at the current angle & index)
  if (px.x >= u_bar.x && px.x < u_bar.x + u_bar.z && px.y >= u_bar.y && px.y < u_bar.y + u_bar.w) {
    float d = (px.x - u_bar.x) / u_bar.z * ${BAR_MAX}.0;
    outColor = vec4(tone(filmRGB(d)), 1.0);
    return;
  }
  vec2 p = (px - 0.5 * u_res) / m;
  vec2 fc = film(p);
  float v = length(p);
  vec3 water = u_bg * (1.4 - v) + 0.012 * fbm(p * 3.0 + u_time * 0.02);
  vec3 col = water;
  if (fc.y > 0.002) {
    vec3 c = filmRGB(fc.x);
    col = mix(water, tone(c), fc.y);
  }
  outColor = vec4(col, 1.0);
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

const U = {}
for (const n of ['u_res', 'u_time', 'u_ft', 'u_T', 'u_n', 'u_turb', 'u_cosI', 'u_sub', 'u_gain', 'u_grav', 'u_expo', 'u_pr',
  'u_oct', 'u_nd', 'u_mode', 'u_drop', 'u_stir', 'u_stirT', 'u_probe', 'u_bg', 'u_bar']) U[n] = gl.getUniformLocation(program, n)

// 1x1 probe target: thickness under the pointer for the OPD readout
const probeTex = gl.createTexture()
gl.bindTexture(gl.TEXTURE_2D, probeTex)
gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
const probeFbo = gl.createFramebuffer()
gl.bindFramebuffer(gl.FRAMEBUFFER, probeFbo)
gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, probeTex, 0)
gl.bindFramebuffer(gl.FRAMEBUFFER, null)

// ---- UI overlays: OPD readout + colour scale labels ------------------------
const style = document.createElement('style')
style.textContent = `
.tf-readout { position: fixed; left: 24px; top: 20px; font: 12px/1.5 ui-monospace, Menlo, monospace; color: #dfe6ee;
  background: rgba(8,10,14,.55); padding: 8px 12px; border-radius: 8px; pointer-events: none; white-space: pre; }
.tf-bar { position: fixed; left: 24px; bottom: 36px; height: 14px; border: 1px solid rgba(255,255,255,.35); border-radius: 2px; pointer-events: none; }
.tf-bar i { position: absolute; top: 14px; width: 1px; height: 5px; background: rgba(255,255,255,.5); }
.tf-bar b { position: absolute; top: 20px; transform: translateX(-50%); font: 10px ui-monospace, Menlo, monospace; color: #b9c3cf; font-weight: 400; }
.tf-bar .cap { position: absolute; top: -18px; left: 0; font: 10px ui-monospace, Menlo, monospace; color: #b9c3cf; white-space: nowrap; }
.tf-bar .mark { position: absolute; top: -7px; width: 0; height: 0; margin-left: -5px; border: 5px solid transparent; border-top-color: #fff; border-bottom: 0; }`
document.head.appendChild(style)
const readout = document.createElement('div')
readout.className = 'tf-readout'
document.body.appendChild(readout)
const barEl = document.createElement('div')
barEl.className = 'tf-bar'
const ticks = [0, 250, 500, 750, 1000, 1250, 1500]
barEl.innerHTML = `<span class="cap">Newton's colours · film thickness (nm) at this angle</span>` +
  ticks.map((t) => `<i style="left:${(t / BAR_MAX) * 100}%"></i><b style="left:${(t / BAR_MAX) * 100}%">${t}</b>`).join('') +
  '<span class="mark"></span>'
document.body.appendChild(barEl)
const markEl = barEl.querySelector('.mark')
const BAR = { x: 24, w: 300, y: 36, h: 14 }

// ---- drops & stirring ------------------------------------------------------
let ft = 0 // film clock: ∫ flow dt
const drops = [{ x: 0, y: 0.02, t: -5, seed: 3.1 }]
function addDrop(x, y) {
  if (drops.length >= MAXD) drops.shift()
  drops.push({ x, y, t: ft, seed: Math.random() * 40 })
}
const stirs = Array.from({ length: MAXS }, () => ({ x: 0, y: 0, vx: 0, vy: 0, t: -1e4 }))
let stirI = 0
const dropData = new Float32Array(MAXD * 4)
const stirData = new Float32Array(MAXS * 4)
const stirT = new Float32Array(MAXS)

let ptr = { x: 0, y: 0, cx: -1, cy: -1, has: false }
let down = null
const toP = (cx, cy) => {
  const m = Math.min(innerWidth, innerHeight)
  return [(cx - innerWidth / 2) / m, -(cy - innerHeight / 2) / m]
}
canvas.addEventListener('pointerdown', (e) => {
  down = { cx: e.clientX, cy: e.clientY, moved: 0 }
  canvas.setPointerCapture?.(e.pointerId)
})
canvas.addEventListener('pointermove', (e) => {
  const [x, y] = toP(e.clientX, e.clientY)
  if (ptr.has && down) {
    const dx = x - ptr.x, dy = y - ptr.y
    down.moved += Math.hypot(e.clientX - ptr.cx, e.clientY - ptr.cy)
    const v = Math.hypot(dx, dy)
    const cap = Math.min(1, 0.06 / (v + 1e-6))
    const s = stirs[stirI++ % MAXS]
    s.x = x; s.y = y; s.vx = dx * cap; s.vy = dy * cap; s.t = performance.now() / 1000
  }
  ptr = { x, y, cx: e.clientX, cy: e.clientY, has: true }
})
canvas.addEventListener('pointerup', (e) => {
  if (down && down.moved < 6) { const [x, y] = toP(e.clientX, e.clientY); addDrop(x, y) }
  down = null
})
canvas.addEventListener('pointerleave', () => { ptr.has = false })

function resize() {
  canvas.width = Math.max(1, Math.round(window.innerWidth * rt.pixelRatio))
  canvas.height = Math.max(1, Math.round(window.innerHeight * rt.pixelRatio))
  BAR.w = Math.min(300, Math.max(120, window.innerWidth - 48))
  barEl.style.width = BAR.w + 'px'
}
window.addEventListener('resize', resize)
resize()

let lastProbe = -1e9
let probed = { d: 0, cov: 0 }
function setCommon(now, mode) {
  const a = (params.angle * Math.PI) / 180
  gl.uniform2f(U.u_res, canvas.width, canvas.height)
  gl.uniform1f(U.u_time, now * 0.001)
  gl.uniform1f(U.u_ft, ft)
  gl.uniform1f(U.u_T, params.thickness)
  gl.uniform1f(U.u_n, params.ior)
  gl.uniform1f(U.u_turb, params.turbulence)
  gl.uniform1f(U.u_cosI, Math.cos(a))
  gl.uniform1f(U.u_sub, look.sub)
  gl.uniform1f(U.u_gain, look.gain)
  gl.uniform1f(U.u_grav, look.grav)
  gl.uniform1f(U.u_expo, look.expo)
  gl.uniform1i(U.u_oct, Math.round(params.octaves))
  gl.uniform1i(U.u_nd, drops.length)
  gl.uniform1i(U.u_mode, mode)
  gl.uniform3f(U.u_bg, ...look.bg)
  drops.forEach((d, i) => dropData.set([d.x, d.y, d.t, d.seed], i * 4))
  gl.uniform4fv(U.u_drop, dropData)
  stirs.forEach((s, i) => { stirData.set([s.x, s.y, s.vx, s.vy], i * 4); stirT[i] = s.t })
  gl.uniform4fv(U.u_stir, stirData)
  gl.uniform1fv(U.u_stirT, stirT)
}

function readoutText() {
  const d = probed.d
  const cosI = Math.cos((params.angle * Math.PI) / 180)
  const sinT = Math.sqrt(Math.max(0, 1 - cosI * cosI)) / params.ior
  const cosT = Math.sqrt(1 - sinT * sinT)
  const opd = 2 * params.ior * d * cosT
  const lam = 550
  const m = opd / lam - 0.5
  if (probed.cov < 0.05) return `film: none here\nclick to drop · drag to stir`
  return `d = ${d.toFixed(0)} nm   θ = ${params.angle.toFixed(0)}°   n = ${params.ior.toFixed(2)}\n` +
    `OPD = 2·n·d·cosθ = ${opd.toFixed(0)} nm\n` +
    `order m = OPD/λ − ½ = ${m.toFixed(2)}  (λ = ${lam} nm)`
}

const px4 = new Uint8Array(4)
function frame(now) {
  rt.tick(now)
  if (params.preset !== lastPreset) { lastPreset = params.preset; applyPreset() }
  ft = rt.phase('film', params.flow)

  gl.useProgram(program)
  // thickness under the pointer (or the middle of the newest drop) ~8x a second
  if (now - lastProbe > 125) {
    lastProbe = now
    const pt = ptr.has ? [ptr.x, ptr.y] : [drops[drops.length - 1].x, drops[drops.length - 1].y]
    gl.bindFramebuffer(gl.FRAMEBUFFER, probeFbo)
    gl.viewport(0, 0, 1, 1)
    setCommon(now, 1)
    gl.uniform2f(U.u_probe, pt[0], pt[1])
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px4)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    probed = { d: ((px4[0] * 256 + px4[1]) / 65535) * 4096, cov: px4[2] / 255 }
    readout.textContent = readoutText()
    markEl.style.left = (Math.min(probed.d, BAR_MAX) / BAR_MAX) * 100 + '%'
    markEl.style.display = probed.cov < 0.05 ? 'none' : ''
  }

  gl.viewport(0, 0, canvas.width, canvas.height)
  setCommon(now, 0)
  const pr = canvas.width / window.innerWidth
  gl.uniform4f(U.u_bar, BAR.x * pr, BAR.y * pr, BAR.w * pr, BAR.h * pr)
  gl.drawArrays(gl.TRIANGLES, 0, 3)
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)
