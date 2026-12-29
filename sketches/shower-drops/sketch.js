/**
 * Shower Drops — drops landing on the thin film of water on a shower floor. Each
 * drop pushes out a ring that sweeps the film clear, and where two rings meet the
 * water piles up in a seam. The drops land at different times, so the seams are a
 * living Voronoi diagram: a new cell opens inside an old one, shoves its
 * neighbours back, then loses its push and is squeezed out.
 *
 * It is a multiplicatively weighted Voronoi: a pixel belongs to the drop with the
 * smallest distance / push, where push grows with the ring and fades with age. A
 * cell can never reach past its own ring. Pass 1 writes the water height, pass 2
 * lights it. Click to land a drop.
 */
import { createRuntime } from '../_lib/runtime.js'
import { createGLPipe } from '../_lib/glpipe.js'

const MAX = 48 // drops alive at once (uniform array size)
const REACH = 0.36 // push of a full-grown drop, in screen heights

const rt = createRuntime()
const params = rt.params({
  rate: { value: +rt.random(6, 8).toFixed(1), min: 0.5, max: 14, step: 0.1, label: 'Drop rate' },
  speed: { value: 0.3, min: 0.08, max: 0.8, step: 0.01, label: 'Ring speed' },
  seam: { value: 1, min: 0, max: 2, step: 0.05, label: 'Seam strength' },
  hue: { value: +rt.random(0.48, 0.6).toFixed(2), min: 0, max: 1, step: 0.01, label: 'Water hue' },
})
// Music: loudness makes it rain harder, each beat lands one big drop.
rt.mapInput('audio.volume', 'rate', 0.4)
rt.onBeat(({ energy }) => land(undefined, undefined, 1.3 + 0.4 * (energy || 0)))

const HEIGHT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform vec2 u_res;
uniform int u_count;
uniform vec4 u_drops[${MAX}]; // x, y, ring radius, push
uniform float u_amp[${MAX}];  // ring strength, fading with age
uniform float u_seam;
out vec4 outColor;

// How far (in units of its push) a pixel is from a drop, rising fast past the ring.
float reach(vec4 d, float len) { float past = max(0.0, len - d.z); return len / d.w + 900.0 * past * past; }

void main() {
  vec2 p = v_uv * vec2(u_res.x / u_res.y, 1.0);
  float q1 = 1e5, q2 = 1e5, a1 = 0.0, a2 = 0.0, w1 = 0.0, w2 = 0.0;
  vec2 g1 = vec2(0.0), g2 = vec2(0.0);
  for (int i = 0; i < u_count; i++) {
    vec4 d = u_drops[i];
    vec2 r = p - d.xy;
    float len = length(r) + 1e-5;
    float q = reach(d, len);
    if (q >= q2) continue;
    vec2 g = r / len * (1.0 / d.w + 1800.0 * max(0.0, len - d.z));
    if (q < q1) { q2 = q1; g2 = g1; a2 = a1; w2 = w1; q1 = q; g1 = g; a1 = u_amp[i]; w1 = d.w; }
    else { q2 = q; g2 = g; a2 = u_amp[i]; w2 = d.w; }
  }

  // Rings: a crest with a few ripples trailing behind it. A ring runs freely in its
  // own cell and only a little of it leaks through a seam.
  float h = 0.0;
  for (int i = 0; i < u_count; i++) {
    vec4 d = u_drops[i];
    float len = length(p - d.xy);
    float x = (len - d.z) / 0.016;
    if (x > 3.0 || x < -9.0) continue;
    float own = 0.12 + 0.88 * exp(-9.0 * max(0.0, len / d.w - q1));
    float wave = x > 0.0 ? exp(-x * x) : cos(x * 1.9) * exp(x * 0.42);
    h += wave * u_amp[i] * own;
  }

  // The film is swept thin near each drop and deepens toward the seams.
  float wet = 1.0 - smoothstep(0.8, 2.6, q1);
  h += 0.4 * (1.0 - exp(-q1 * q1));

  // Distance to the nearest seam, from the two closest drops.
  float s = (q2 - q1) / max(length(g2 - g1), 1e-3);
  // It is strongest while the rings behind it are fresh, and a dying cell closes softly.
  float met = wet * (1.0 - smoothstep(1.2, 4.0, q2)) * smoothstep(0.0, 0.1, min(w1, w2))
            * (0.55 + 0.6 * min(max(a1, a2), 1.0));
  float ridge = met * exp(-pow(s / 0.0065, 2.0));
  float bank = met * exp(-s / 0.03);
  h += u_seam * (0.75 * ridge + 0.22 * bank);

  outColor = vec4(h, a1 * wet, ridge, 1.0);
}`

const LIGHT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_height;
uniform vec2 u_res;
uniform float u_hue, u_seam;
out vec4 outColor;

vec3 hsl(float h, float s, float l) {
  vec3 rgb = clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
  return l + s * (rgb - 0.5) * (1.0 - abs(2.0 * l - 1.0));
}

void main() {
  vec2 e = vec2(1.5 / u_res.y);
  vec2 ex = vec2(e.x * u_res.y / u_res.x, 0.0), ey = vec2(0.0, e.y);
  vec4 c = texture(u_height, v_uv);
  float l = texture(u_height, v_uv - ex).r, r = texture(u_height, v_uv + ex).r;
  float b = texture(u_height, v_uv - ey).r, t = texture(u_height, v_uv + ey).r;
  vec2 slope = vec2(r - l, t - b) / (2.0 * e.x) * 0.012;
  vec3 n = normalize(vec3(-slope, 1.0));

  vec3 key = normalize(vec3(-0.45, 0.65, 0.62));
  float lit = dot(n, key);
  float spec = pow(max(0.0, dot(reflect(-key, n), vec3(0.0, 0.0, 1.0))), 26.0);
  float rim = 1.0 - n.z;

  vec3 col = hsl(u_hue, 0.62, 0.075 + 0.05 * c.r);
  col += hsl(u_hue, 0.6, 0.3) * max(0.0, lit - 0.55) * 0.9;
  col += hsl(u_hue - 0.05, 0.7, 0.5) * rim * 0.55;
  col += hsl(u_hue + 0.04, 0.8, 0.6) * c.g * 0.13;
  col += hsl(u_hue - 0.03, 0.75, 0.72) * c.b * 0.35 * u_seam;
  col += vec3(0.9, 0.97, 1.0) * spec * 0.75;
  vec2 v = v_uv - 0.5;
  col *= 1.0 - 0.55 * dot(v, v);
  outColor = vec4(pow(clamp(col, 0.0, 1.0), vec3(0.92)), 1.0);
}`

const canvas = document.getElementById('canvas')
// This sketch draws its own picture, so the pipe gets an empty source.
const pipe = createGLPipe({ rt, canvas, src: { ready: true, version: 0, update() {}, draw() {} } })
const heightPass = pipe.program(HEIGHT)
const lightPass = pipe.program(LIGHT)
const film = pipe.target({ float: true })

const aspect = () => pipe.width / pipe.height
let drops = []

function land(x, y, size) {
  if (drops.length >= MAX) return
  const pace = Math.sqrt(0.3 / params.speed) // slow rings need longer to do their work
  drops.push({
    x: x ?? rt.random(0, aspect()),
    y: y ?? rt.random(0, 1),
    size: size ?? rt.random(0.65, 1.25),
    age: 0,
    life: Math.min(4.6 * pace, (MAX - 6) / Math.max(params.rate, 0.1)) * rt.random(0.8, 1.15),
    pace,
    r: 0,
  })
}
canvas.addEventListener('pointerdown', (e) =>
  land((e.clientX / window.innerWidth) * aspect(), 1 - e.clientY / window.innerHeight, 1.4))

const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t) }
const spots = new Float32Array(MAX * 4)
const amps = new Float32Array(MAX)

let wait = 0
function step(dt) {
  // Random gaps between drops (a Poisson process), so the rhythm never settles.
  wait -= dt * params.rate
  while (wait <= 0) { land(); wait -= Math.log(1 - rt.random(0, 0.999)) }
  for (const d of drops) {
    d.age += dt
    d.r += params.speed * dt * (0.8 + 0.2 * d.size)
  }
  drops = drops.filter((d) => d.age < d.life)
}

let last = 0
function frame(now) {
  rt.tick(now)
  const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016
  last = now
  step(dt)

  drops.forEach((d, i) => {
    const kick = 1 + 1.4 * Math.exp(-d.age * 1.6) // a fresh drop shoves hardest
    const fade = 1 - smooth(0.45, 1, d.age / d.life)
    spots.set([d.x, d.y, d.r, Math.max(1e-4, REACH * (1 - Math.exp(-d.r / REACH)) * d.size * kick * fade)], i * 4)
    amps[i] = d.size * Math.exp((-d.age * 0.85) / d.pace) * fade
  })

  pipe.begin({ time: now * 0.001 })
  const { gl } = pipe
  pipe.run(heightPass, {}, film, (u) => {
    u.i('u_count', drops.length)
    u.f('u_seam', params.seam)
    gl.uniform4fv(heightPass.loc('u_drops'), spots)
    gl.uniform1fv(heightPass.loc('u_amp'), amps)
  })
  pipe.run(lightPass, { u_height: film }, null, (u) => {
    u.f('u_hue', params.hue)
    u.f('u_seam', params.seam)
  })
  requestAnimationFrame(frame)
}

// Start mid-shower rather than on an empty floor.
for (let i = 0; i < 150; i++) step(1 / 30)
requestAnimationFrame(frame)
