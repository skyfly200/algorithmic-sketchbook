// Kīlauea Night Lava — Halemaʻumaʻu after dark, as ONE continuous surface.
//
// There is no crust layer sitting on a melt layer. A single ping-pong field holds
// crust thickness and melt temperature for every pixel, plus the small amount of
// state the fracture needs, and the picture is a continuous function of those two
// numbers: the visible temperature is the melt temperature dimmed by the crust
// above it, and the crust only becomes a lit solid as it thickens. Cracks are not a
// texture: strain builds up in the crust from the flow's shear, and where it passes a
// threshold it opens fracture lines (zero sets of a noise field carried with the
// crust, so old cracks shear along with the plate). The lines carve the crust
// thinner, the heat underneath shows through, and it re-crusts over seconds.
// The crack relief you see is a heightfield normal lit by one directional light —
// there is no outline pass, no Voronoi and no plate texture.
//
// Tap or drag tears a gash: a hard-edged cut that lays the melt bare and welling up
// (a bulge in the heightfield that sinks back), then re-crusts. No glow halo is added;
// "Glow" only scales how brightly hot rock emits, it never blurs or blooms.
//
// State (two RGBA16F ping-pong pairs, written together with multiple render targets):
//   S0: r crust thickness, g melt temperature (0..1, >1 = fresh welling), b strain, a epoch
//   S1: b = how recently a gash opened here; rg displacement of the crust from where it formed (so fracture lines and rope
//       wrinkles are anchored to the moving crust, not to the screen)
import { createRuntime } from '../_lib/runtime.js'

const rt = createRuntime()
const canvas = document.getElementById('canvas')
const CAPTURE = new URLSearchParams(location.search).get('capture') === '1'

const PRESETS = {
  'River channels': {
    mode: 0, ropeAmp: 0.15, crackF: 5, strainK: 1.0, thr: 0.5, rough: 0.3,
    values: { flow: 1.0, heat: 0.75, cover: 0.55, branch: 0.45, glow: 1.0 },
  },
  'Lava lake': {
    mode: 1, ropeAmp: 0.0, crackF: 4, strainK: 2.5, thr: 0.6, rough: 0.2,
    values: { flow: 0.9, heat: 0.65, cover: 0.7, branch: 0.5, glow: 1.0 },
  },
  'Pāhoehoe ropes': {
    mode: 2, ropeAmp: 1.0, crackF: 4, strainK: 0.8, thr: 0.45, rough: 0.15,
    values: { flow: 0.9, heat: 0.55, cover: 0.6, branch: 0.2, glow: 0.9 },
  },
  'ʻAʻā rubble field': {
    mode: 3, ropeAmp: 0.0, crackF: 9, strainK: 1.6, thr: 0.5, rough: 1.0,
    values: { flow: 0.55, heat: 0.4, cover: 0.9, branch: 0.9, glow: 0.8 },
  },
}
const PRESET_NAMES = Object.keys(PRESETS)

// ?preset=<name or index> opens a preset directly.
const urlPreset = new URLSearchParams(location.search).get('preset')
const startPreset = PRESET_NAMES[Number(urlPreset)] || PRESET_NAMES.find((n) => n === urlPreset) || PRESET_NAMES[0]
const params = rt.params({
  preset: { value: startPreset, type: 'select', options: PRESET_NAMES, label: 'Preset' },
  flow: { value: PRESETS[startPreset].values.flow, min: 0.05, max: 3, step: 0.05, label: 'Flow speed' },
  heat: { value: PRESETS[startPreset].values.heat, min: 0, max: 1, step: 0.01, label: 'Heat' },
  cover: { value: PRESETS[startPreset].values.cover, min: 0, max: 1, step: 0.01, label: 'Crust cover' },
  branch: { value: PRESETS[startPreset].values.branch, min: 0, max: 1, step: 0.01, label: 'Branching' },
  glow: { value: PRESETS[startPreset].values.glow, min: 0.2, max: 2, step: 0.02, label: 'Glow' },
  scale: { value: true, type: 'bool', label: 'Temperature scale' },
})
// A beat surges the heat; loudness brightens the emission. Both only add.
rt.mapInput('audio.pulse', 'heat', 0.2)
rt.mapInput('audio.volume', 'glow', 0.2)

// --- temperature scale -----------------------------------------------------------
// One ramp serves the shader and the legend, so the bar is exactly what the lava shows.
const T_MIN_C = 200
const T_MAX_C = 1200
const STOPS = [
  [0.0, [0.02, 0.02, 0.03]],
  [0.25, [0.12, 0.02, 0.01]],
  [0.4, [0.55, 0.07, 0.01]],
  [0.55, [0.9, 0.2, 0.02]],
  [0.72, [1.0, 0.45, 0.05]],
  [0.88, [1.0, 0.75, 0.2]],
  [1.0, [1.0, 0.95, 0.7]],
]
const f3 = (c) => `vec3(${c.map((x) => x.toFixed(3)).join(',')})`
const RAMP_GLSL = `vec3 ramp(float t) {
  t = clamp(t, 0.0, 1.0);
  vec3 c = ${f3(STOPS[0][1])};
${STOPS.slice(1).map(([t, col], i) => `  c = mix(c, ${f3(col)}, clamp((t - ${STOPS[i][0].toFixed(3)}) / ${(t - STOPS[i][0]).toFixed(3)}, 0.0, 1.0));`).join('\n')}
  return c;
}`

// --- shaders ---------------------------------------------------------------------
const VERT = `#version 300 es
in vec2 position;
out vec2 v_uv;
void main() { v_uv = position * 0.5 + 0.5; gl_Position = vec4(position, 0.0, 1.0); }`

const COMMON = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform float u_asp;      // width / height
uniform float u_ft;       // flow time
uniform int u_mode;
uniform float u_ropeAmp, u_crackF, u_strainK, u_thr, u_rough, u_branch, u_heat, u_cover;
const float TAU = 6.2831853;

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
// Value noise that tiles over uv in [0,1): f cells per unit of height.
float pn(vec2 uv, float f, float seed) {
  vec2 per = vec2(max(1.0, floor(f * u_asp + 0.5)), floor(f + 0.5));
  vec2 p = uv * per;
  vec2 i = floor(p);
  vec2 fr = fract(p);
  fr = fr * fr * (3.0 - 2.0 * fr);
  vec2 i0 = mod(i, per);
  vec2 i1 = mod(i + 1.0, per);
  vec2 sd = vec2(seed * 17.0, seed * 31.0);
  float a = hash21(i0 + sd);
  float b = hash21(vec2(i1.x, i0.y) + sd);
  float c = hash21(vec2(i0.x, i1.y) + sd);
  float d = hash21(i1 + sd);
  return mix(mix(a, b, fr.x), mix(c, d, fr.x), fr.y);
}

// The slow flow that carries everything. Physical units (height = 1), tiling in uv.
vec2 baseVel(vec2 uv, float t) {
  const float U = 0.1;
  if (u_mode == 0) { // river channels: meandering, running +x
    float yy = fract(uv.y * 3.0 + 0.35 * sin(TAU * (2.0 * uv.x + 0.01 * t))) - 0.5;
    float chan = exp(-yy * yy / 0.045);
    float vx = U * (0.12 + 1.5 * chan);
    float slope = -0.35 * TAU * 2.0 * cos(TAU * (2.0 * uv.x + 0.01 * t)) / 3.0 / u_asp;
    return vec2(vx, vx * slope);
  }
  if (u_mode == 1) { // lake: slow convection cells
    float a = TAU * (2.0 * uv.x + 0.013 * t);
    float b = TAU * (2.0 * uv.y - 0.009 * t + 0.25);
    float a2 = TAU * (3.0 * uv.x - 0.011 * t + 0.4);
    float b2 = TAU * (3.0 * uv.y + 0.007 * t);
    // streamfunction psi = sin(a)sin(b)+0.5 sin(a2)sin(b2); v = (dpsi/dy, -dpsi/dx)
    float vx = TAU * 2.0 * sin(a) * cos(b) + 0.5 * TAU * 3.0 * sin(a2) * cos(b2);
    float vy = -(TAU * 2.0 * cos(a) * sin(b) + 0.5 * TAU * 3.0 * cos(a2) * sin(b2));
    return vec2(vx, vy) * U * 0.06;
  }
  if (u_mode == 2) { // pahoehoe: broad lobes creeping down the screen
    float lobe = 0.5 + 0.5 * sin(TAU * (2.0 * uv.x + 0.3 * sin(TAU * uv.y + 0.05 * t)));
    float vy = -U * (0.12 + 1.3 * lobe * lobe);
    float vx = 0.45 * U * sin(TAU * 2.0 * uv.x) * cos(TAU * uv.y);
    return vec2(vx, vy);
  }
  // 'a'a: heavy, lurching, drifting down and sideways
  float nx = pn(uv + vec2(0.0, 0.01 * t), 3.0, 1.0) - 0.5;
  float ny = pn(uv + vec2(0.01 * t, 0.0), 3.0, 2.0) - 0.5;
  return U * vec2(1.7 * nx + 0.12, 1.7 * ny - 0.35);
}

// How fast the flow shears and stretches the crust here (norm of the strain-rate tensor).
float strainRate(vec2 uv, float t) {
  float e = 1.0 / 96.0;
  vec2 ex = vec2(e / u_asp, 0.0);
  vec2 ey = vec2(0.0, e);
  vec2 dvdx = (baseVel(uv + ex, t) - baseVel(uv - ex, t)) / (2.0 * e);
  vec2 dvdy = (baseVel(uv + ey, t) - baseVel(uv - ey, t)) / (2.0 * e);
  float exx = dvdx.x, eyy = dvdy.y, exy = 0.5 * (dvdy.x + dvdx.y);
  return sqrt(exx * exx + eyy * eyy + 2.0 * exy * exy);
}

// Where hot melt arrives from below (0..1).
float upwell(vec2 uv, float t) {
  if (u_mode == 0) {
    float yy = fract(uv.y * 3.0 + 0.35 * sin(TAU * (2.0 * uv.x + 0.01 * t))) - 0.5;
    float chan = exp(-yy * yy / 0.045);
    return smoothstep(0.3, 0.05, uv.x) * (0.15 + 0.85 * chan);
  }
  if (u_mode == 1) {
    float a = TAU * (2.0 * uv.x + 0.013 * t);
    float b = TAU * (2.0 * uv.y - 0.009 * t + 0.25);
    float s = 0.5 + 0.5 * sin(a) * sin(b);
    return smoothstep(0.62, 0.95, s);
  }
  if (u_mode == 2) return smoothstep(0.86, 0.97, uv.y) + 0.02;
  return 0.6 * smoothstep(0.55, 0.9, pn(uv + vec2(0.003 * t, 0.0), 3.5, 7.0));
}

// Fracture lines at a point, from the strain stored there. L is the point's label (where
// its crust formed), so the same lines ride along with the plate. 0 = intact, 1 = open.
float crackOpen(vec2 L, float e, float c, float seed) {
  float open1 = smoothstep(u_thr, u_thr * 1.8, e);
  float q1 = abs(pn(L, u_crackF, seed) - 0.5) * 2.0;
  float w1 = 0.032 * open1;
  float line1 = 1.0 - smoothstep(w1 * 0.4, w1 + 0.001, q1);
  // secondary fractures fork off the primary ones; Branching lowers their strain
  // threshold and widens the zone around a primary line in which they may start
  float thr2 = u_thr * (2.6 - 1.8 * u_branch);
  float open2 = smoothstep(thr2, thr2 * 1.5, e);
  float q2 = abs(pn(L, u_crackF * 2.6, seed + 5.0) - 0.5) * 2.0;
  float w2 = 0.045 * open2;
  float line2 = 1.0 - smoothstep(w2 * 0.4, w2 + 0.001, q2);
  float band = 1.0 - smoothstep(0.08 + 0.3 * u_branch, 0.25 + 0.5 * u_branch, q1);
  float k = smoothstep(0.04, 0.3, c);
  return clamp(max(line1 * open1, line2 * band * open2), 0.0, 1.0) * k;
}
`

const SIM_FRAG = `${COMMON}
uniform sampler2D u_s0, u_s1;
uniform float u_dt, u_epoch;
uniform vec4 u_ptr;   // gash segment from (xy) to (zw), in uv
uniform float u_pr;   // gash radius in height units; <= 0 means none
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;

void main() {
  vec2 uv = v_uv;
  vec2 av = vec2(u_asp, 1.0);
  vec2 v = baseVel(uv, u_ft);
  float c0 = texture(u_s0, uv).r;
  v *= mix(1.0, 0.55, smoothstep(0.0, 0.8, c0)); // thick crust rafts along more slowly

  vec2 puv = uv - v * u_dt / av;
  vec4 a = texture(u_s0, puv);
  vec4 b = texture(u_s1, puv);
  float c = a.r, T = a.g, e = a.b, s = a.a;
  float fresh = max(0.0, b.b - 0.3 * u_dt);   // a gash stays open and well-fed for a few seconds
  vec2 d = b.rg + v * u_dt;                  // how far this crust has been carried since it formed

  // melt forgets its history: fresh pattern seed, no displacement
  float m = 1.0 - smoothstep(0.02, 0.25, c);
  d *= 1.0 - m;
  d *= 1.0 - 0.6 * u_dt;
  float dl = length(d);
  if (dl > 0.2) d *= 0.2 / dl;
  s = mix(s, u_epoch, m);

  // heat arrives from below (insulated by crust), radiates away (slower under crust)
  float Q = upwell(uv, u_ft);
  float insul = 1.0 - 0.55 * smoothstep(0.0, 1.0, c);
  T += u_dt * 1.6 * Q * u_heat * insul * (1.0 - T);
  T -= u_dt * 0.9 * T * T * (1.0 - 0.7 * smoothstep(0.0, 0.8, c)) * (1.0 - 0.95 * fresh);
  T -= u_dt * 0.04 * T;
  if (T > 1.0) T = mix(T, 1.0, min(1.0, 4.0 * u_dt)); // fresh welling settles back

  // crust grows from cool melt, remelts when hot
  float Tf = 0.3 + 0.4 * u_cover;
  float growth = smoothstep(Tf + 0.05, Tf - 0.2, T);
  float remelt = smoothstep(Tf + 0.3, Tf + 0.5, T);
  c += u_dt * (2.2 * growth * (1.0 - c) * (1.0 - fresh) - 0.7 * remelt * c);
  c = clamp(c, 0.0, 1.0);

  // strain builds in crust that is being sheared and relaxes slowly
  float stretch = strainRate(uv, u_ft) * u_strainK;
  float turb = 0.7 + 0.6 * pn(uv + vec2(0.002 * u_ft), 6.0, 11.0);
  e += u_dt * stretch * turb * (0.25 + c) * 3.5;
  e -= e * 0.2 * u_dt;

  // where strain passes the threshold along a fracture line, the crust splits and thins
  vec2 L = uv - d / av;
  float open = crackOpen(L, e, c, floor(s + 0.5));
  c = mix(c, min(c, 0.15), min(1.0, 7.0 * u_dt * open));
  e *= 1.0 - min(0.8, 4.0 * u_dt * open);
  T = mix(T, max(T, Tf + 0.12), min(1.0, 8.0 * u_dt * open)); // hot rock from below wells into the split

  // a gash: hard-edged cut, melt laid bare and welling above its surroundings
  if (u_pr > 0.0) {
    vec2 p = uv * av;
    vec2 a0 = u_ptr.xy * av;
    vec2 ba = u_ptr.zw * av - a0;
    float h = clamp(dot(p - a0, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0);
    float dist = length(p - a0 - ba * h);
    float mk = 1.0 - smoothstep(u_pr * 0.7, u_pr, dist);
    c *= 1.0 - mk;
    T = mix(T, 1.3, mk);
    e *= 1.0 - mk;
    d *= 1.0 - mk;
    fresh = max(fresh, mk);
  }

  o0 = vec4(c, T, e, s);
  o1 = vec4(d, fresh, 0.0);
}`

const DISPLAY_FRAG = `${COMMON}
uniform sampler2D u_s0, u_s1;
uniform float u_glow, u_time, u_relief, u_texel;
out vec4 outColor;
${RAMP_GLSL}

const vec3 LIGHT = normalize(vec3(-0.55, 0.5, 0.55)); // the one directional light

float height(vec2 uv) {
  vec4 a = texture(u_s0, uv);
  vec4 b = texture(u_s1, uv);
  float c = a.r;
  vec2 L = uv - b.rg / vec2(u_asp, 1.0);
  float seed = floor(a.a + 0.5);
  float h = 0.9 * smoothstep(0.0, 0.7, c);
  // pahoehoe wrinkles: folds across the flow, anchored to the crust that was dragged
  if (u_ropeAmp > 0.0) {
    float w = 0.5 + 0.5 * sin(TAU * (26.0 * L.y + 0.8 * pn(L, 7.0, 3.0)));
    h += u_ropeAmp * 0.16 * w * smoothstep(0.1, 0.4, c) * (1.0 - smoothstep(0.7, 1.0, c) * 0.5);
  }
  // fine grain and the rough relief of broken clinker
  h += u_rough * 0.14 * (pn(L, 40.0, 4.0) - 0.5) * smoothstep(0.2, 0.8, c);
  h += u_rough * 0.12 * (pn(L, 14.0, 9.0) - 0.5) * smoothstep(0.2, 0.8, c);
  h -= 0.75 * crackOpen(L, a.b, c, seed);
  h += 0.5 * max(a.g - 1.0, 0.0); // fresh welling domes up
  return h;
}

void main() {
  vec2 uv = v_uv;
  vec4 a = texture(u_s0, uv);
  vec4 b = texture(u_s1, uv);
  float c = a.r;
  float T = min(a.g, 1.0);
  vec2 L = uv - b.rg / vec2(u_asp, 1.0);
  float seed = floor(a.a + 0.5);

  vec2 ex = vec2(u_texel / u_asp, 0.0);
  vec2 ey = vec2(0.0, u_texel);
  float dhx = height(uv + ex) - height(uv - ex);
  float dhy = height(uv + ey) - height(uv - ey);
  vec3 n = normalize(vec3(-dhx * u_relief, -dhy * u_relief, 1.0));

  float open = crackOpen(L, a.b, c, seed);
  float ce = c * (1.0 - open);                 // effective crust at full resolution

  // melt churns a little: small temperature ripples, only where it is exposed
  float melt = 1.0 - smoothstep(0.0, 0.5, ce);
  float ripple = pn(uv + vec2(0.0, 0.02 * u_time), 11.0, 2.0) + 0.5 * pn(uv - vec2(0.03 * u_time, 0.0), 23.0, 6.0) - 0.75;
  T = clamp(T + 0.07 * ripple * melt, 0.0, 1.0);

  // the visible temperature: melt temperature, dimmed by the crust over it
  float Ta = T * mix(1.0, 0.4, smoothstep(0.0, 0.9, ce));
  vec3 emit = ramp(Ta) * u_glow;

  // the crust becomes a lit solid as it thickens; hot rock outshines it
  float kd = smoothstep(0.0, 0.5, ce) * (1.0 - clamp(Ta * 1.5, 0.0, 1.0));
  float lit = 0.2 + 0.9 * max(dot(n, LIGHT), 0.0);
  vec3 H = normalize(LIGHT + vec3(0.0, 0.0, 1.0));
  float spec = pow(max(dot(n, H), 0.0), 28.0) * 0.14;
  vec3 albedo = vec3(0.1, 0.095, 0.09) * (0.75 + 0.5 * pn(L, 40.0, 4.0));
  vec3 col = emit + albedo * lit * kd + vec3(spec) * kd;

  col += (hash21(gl_FragCoord.xy + u_time) - 0.5) / 255.0; // dither the dark gradients
  outColor = vec4(col, 1.0);
}`

// --- GL plumbing ----------------------------------------------------------------
const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: CAPTURE, antialias: false })
const floatOK = !!gl && !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))

function legend() {
  if (!params.scale) { if (legendEl) legendEl.style.display = 'none'; return }
  if (!legendEl) {
    legendEl = document.createElement('div')
    legendEl.style.cssText = 'position:fixed;left:14px;bottom:14px;z-index:900;pointer-events:none;display:flex;gap:6px;font:11px/1 ui-monospace,monospace;color:#d9d2c8;text-shadow:0 0 3px #000;'
    const grad = STOPS.map(([t, c]) => `rgb(${c.map((x) => Math.round(x * 255)).join(',')}) ${(t * 100).toFixed(1)}%`).join(',')
    const bar = document.createElement('div')
    bar.style.cssText = `width:12px;height:170px;border:1px solid rgba(255,255,255,.35);background:linear-gradient(to top,${grad});`
    const ticks = document.createElement('div')
    ticks.style.cssText = 'position:relative;height:170px;width:64px;'
    for (let C = T_MIN_C; C <= T_MAX_C; C += 200) {
      const y = 170 - ((C - T_MIN_C) / (T_MAX_C - T_MIN_C)) * 170
      const t = document.createElement('div')
      t.textContent = `${C} °C`
      t.style.cssText = `position:absolute;left:0;top:${y - 5}px;white-space:nowrap;`
      ticks.appendChild(t)
    }
    const cap = document.createElement('div')
    cap.textContent = 'surface temperature'
    cap.style.cssText = 'position:absolute;left:0;top:-16px;white-space:nowrap;opacity:.8;'
    ticks.appendChild(cap)
    legendEl.append(bar, ticks)
    document.body.appendChild(legendEl)
  }
  legendEl.style.display = 'flex'
}
let legendEl = null

function compile(type, text) {
  const s = gl.createShader(type)
  gl.shaderSource(s, text)
  gl.compileShader(s)
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s))
  return s
}
function program(frag) {
  const p = gl.createProgram()
  gl.attachShader(p, compile(gl.VERTEX_SHADER, VERT))
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, frag))
  gl.bindAttribLocation(p, 0, 'position')
  gl.linkProgram(p)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p))
  const locs = {}
  const loc = (n) => (n in locs ? locs[n] : (locs[n] = gl.getUniformLocation(p, n)))
  return {
    p,
    f: (n, v) => gl.uniform1f(loc(n), v),
    i: (n, v) => gl.uniform1i(loc(n), v),
    v4: (n, a, b, c, d) => gl.uniform4f(loc(n), a, b, c, d),
  }
}

let sim, display
let simW = 0, simH = 0
let sets = [] // two { tex: [s0, s1], fbo }
let cur = 0

function makeSet() {
  const fbo = gl.createFramebuffer()
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
  const tex = [0, 1].map((k) => {
    const t = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, simW, simH, 0, gl.RGBA, gl.HALF_FLOAT, null)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + k, gl.TEXTURE_2D, t, 0)
    return t
  })
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1])
  return { tex, fbo }
}

function freeSets() {
  for (const s of sets) { s.tex.forEach((t) => gl.deleteTexture(t)); gl.deleteFramebuffer(s.fbo) }
  sets = []
}

// Start from molten rock everywhere (hot, no crust), then let it run ahead so the
// first frame already has a surface history.
function seedField() {
  gl.bindFramebuffer(gl.FRAMEBUFFER, sets[0].fbo)
  gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1])
  gl.clearBufferfv(gl.COLOR, 0, [0, 0.95, 0, 0])
  gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0])
  gl.bindFramebuffer(gl.FRAMEBUFFER, sets[1].fbo)
  gl.clearBufferfv(gl.COLOR, 0, [0, 0.95, 0, 0])
  gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0])
  cur = 0
  flowT = 0
  for (let i = 0; i < PREWARM_STEPS; i++) { flowT += PREWARM_DT; step(PREWARM_DT, null) }
}
const PREWARM_STEPS = 140
const PREWARM_DT = 0.05

function setCommon(prog, preset) {
  prog.f('u_asp', canvas.width / canvas.height)
  prog.f('u_ft', flowT)
  prog.i('u_mode', preset.mode)
  prog.f('u_ropeAmp', preset.ropeAmp)
  prog.f('u_crackF', preset.crackF)
  prog.f('u_strainK', preset.strainK)
  prog.f('u_thr', preset.thr)
  prog.f('u_rough', preset.rough)
  prog.f('u_branch', params.branch)
  prog.f('u_heat', params.heat)
  prog.f('u_cover', params.cover)
}

let flowT = 0
let activePreset = PRESETS[PRESET_NAMES[0]]
function step(dt, ptr) {
  const src = sets[cur]
  const dst = sets[1 - cur]
  gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo)
  gl.viewport(0, 0, simW, simH)
  gl.useProgram(sim.p)
  setCommon(sim, activePreset)
  sim.f('u_dt', dt)
  sim.f('u_epoch', flowT * 0.1)
  if (ptr) { sim.v4('u_ptr', ptr.x0, ptr.y0, ptr.x1, ptr.y1); sim.f('u_pr', ptr.r) } else { sim.v4('u_ptr', 0, 0, 0, 0); sim.f('u_pr', 0) }
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src.tex[0]); sim.i('u_s0', 0)
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, src.tex[1]); sim.i('u_s1', 1)
  gl.drawArrays(gl.TRIANGLES, 0, 3)
  cur = 1 - cur
}

function build() {
  const W = Math.max(2, Math.floor(window.innerWidth * rt.pixelRatio))
  const H = Math.max(2, Math.floor(window.innerHeight * rt.pixelRatio))
  canvas.width = W
  canvas.height = H
  simH = Math.max(160, Math.min(520, Math.round(420 * rt.detail)))
  simW = Math.max(160, Math.round(simH * (W / H)))
  freeSets()
  sets = [makeSet(), makeSet()]
  seedField()
}

// --- pointer: tap or drag tears a gash -----------------------------------------
const pointer = { down: false, x: 0, y: 0, px: 0, py: 0, pending: false }
function uvOf(e) {
  const r = canvas.getBoundingClientRect()
  return [(e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height]
}
canvas.style.touchAction = 'none'
canvas.addEventListener('pointerdown', (e) => {
  const [x, y] = uvOf(e)
  pointer.down = true
  pointer.x = pointer.px = x
  pointer.y = pointer.py = y
  pointer.pending = true
  canvas.setPointerCapture?.(e.pointerId)
})
canvas.addEventListener('pointermove', (e) => {
  if (!pointer.down) return
  const [x, y] = uvOf(e)
  pointer.x = x
  pointer.y = y
  pointer.pending = true
})
window.addEventListener('pointerup', () => { pointer.down = false })
window.addEventListener('keydown', (e) => { if (e.key === 'r') seedField() })

// --- main loop -------------------------------------------------------------------
let lastPreset = ''
let lastFT = 0
let acc = 0
const STEP = 1 / 30

function applyPreset() {
  lastPreset = params.preset
  activePreset = PRESETS[lastPreset] || PRESETS[PRESET_NAMES[0]]
  rt.setParams(activePreset.values)
  seedField()
}

function start() {
  sim = program(SIM_FRAG)
  display = program(DISPLAY_FRAG)
  const buffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
  build()
  lastPreset = params.preset
  activePreset = PRESETS[lastPreset] || PRESETS[PRESET_NAMES[0]]
  window.addEventListener('resize', build)
  rt.tick(performance.now())
  lastFT = rt.phase('flow', params.flow)
  requestAnimationFrame(frame)
}

function frame(now) {
  rt.tick(now)
  if (params.preset !== lastPreset) applyPreset()
  legend()

  const ft = rt.phase('flow', params.flow)
  acc += ft - lastFT
  lastFT = ft
  const gash = pointer.pending
  if (acc >= STEP || gash) {
    flowT += acc
    let ptr = null
    if (gash) {
      ptr = { x0: pointer.px, y0: pointer.py, x1: pointer.x, y1: pointer.y, r: 0.016 }
      pointer.px = pointer.x
      pointer.py = pointer.y
      pointer.pending = false
    }
    step(Math.min(acc, 0.1), ptr)
    acc = 0
  }

  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.viewport(0, 0, canvas.width, canvas.height)
  gl.useProgram(display.p)
  setCommon(display, activePreset)
  display.f('u_glow', params.glow)
  display.f('u_time', now * 0.001)
  display.f('u_relief', 7.0)
  display.f('u_texel', 1.2 / simH)
  const s = sets[cur]
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, s.tex[0]); display.i('u_s0', 0)
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, s.tex[1]); display.i('u_s1', 1)
  gl.drawArrays(gl.TRIANGLES, 0, 3)
  requestAnimationFrame(frame)
}

if (!floatOK) {
  document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0;display:grid;place-items:center;color:#d9d2c8;font:14px ui-monospace,monospace;text-align:center;padding:2em">This sketch needs WebGL2 with float render targets.</div>')
} else {
  start()
}
