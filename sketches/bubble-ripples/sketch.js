/**
 * Bubble Ripples — ripples crossing water that has bubbles floating on it. This is
 * a real wave simulation, not drawn rings: the wave equation runs on the GPU and
 * the surface is pinned at each bubble, so a wavefront breaks on it, scatters a
 * ring of its own, and bends round into the shadow behind. The bubbles drift
 * slowly and nudge each other apart. Click to send out a ripple.
 */
import { createRuntime } from '../_lib/runtime.js'
import { createGLPipe } from '../_lib/glpipe.js'

const MAX_BUBBLES = 40
const MAX_SOURCES = 12
const ROWS = 400 // simulation grid height
const STEP = 1 / 240 // simulation time step, seconds
const PULSE = 0.055 // wavelength of a ripple, in screen heights

const rt = createRuntime()
const params = rt.params({
  bubbles: { value: Math.round(rt.random(12, 18)), min: 0, max: MAX_BUBBLES, step: 1, label: 'Bubbles' },
  size: { value: 1, min: 0.4, max: 2, step: 0.05, label: 'Bubble size' },
  rate: { value: 0.7, min: 0, max: 4, step: 0.05, label: 'Ripple rate' },
  speed: { value: 0.24, min: 0.08, max: 0.4, step: 0.01, label: 'Ripple speed' },
  hue: { value: +rt.random(0.5, 0.62).toFixed(2), min: 0, max: 1, step: 0.01, label: 'Water hue' },
})
// Music: every beat sends out a ripple, loudness swells the bubbles.
rt.mapInput('audio.volume', 'size', 0.2)
rt.onBeat(() => ripple())

const WAVE = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_state; // r = height, g = velocity
uniform vec2 u_res;
uniform float u_c2;
uniform int u_bubbleCount, u_sourceCount;
uniform vec4 u_bubbles[${MAX_BUBBLES}]; // x, y, radius
uniform vec4 u_sources[${MAX_SOURCES}]; // x, y, push
out vec4 outColor;

void main() {
  ivec2 at = ivec2(gl_FragCoord.xy), top = ivec2(u_res) - 1;
  #define H(dx, dy) texelFetch(u_state, clamp(at + ivec2(dx, dy), ivec2(0), top), 0).r
  vec2 s = texelFetch(u_state, at, 0).rg;
  // 9-point Laplacian: rings stay round instead of turning square.
  float lap = (4.0 * (H(1, 0) + H(-1, 0) + H(0, 1) + H(0, -1))
             + H(1, 1) + H(-1, 1) + H(1, -1) + H(-1, -1) - 20.0 * s.r) / 6.0;
  float vel = (s.g + u_c2 * lap) * 0.9985;

  vec2 p = v_uv * vec2(u_res.x / u_res.y, 1.0);
  for (int i = 0; i < u_sourceCount; i++) {
    vec2 r = (p - u_sources[i].xy) / 0.013;
    vel += u_sources[i].z * exp(-dot(r, r));
  }
  float hgt = s.r + vel;

  // Pinned under a bubble (soft edge, so the grid does not show).
  float px = 1.0 / u_res.y, free = 1.0;
  for (int i = 0; i < u_bubbleCount; i++) {
    vec4 b = u_bubbles[i];
    free *= smoothstep(-1.5 * px, 1.5 * px, length(p - b.xy) - b.z);
  }
  // Waves fade out at the screen edge instead of bouncing back.
  vec2 rim = min(gl_FragCoord.xy, u_res - gl_FragCoord.xy) / 26.0;
  float edge = 1.0 - 0.06 * pow(1.0 - min(min(rim.x, rim.y), 1.0), 2.0);
  float keep = free * edge;
  outColor = vec4(hgt * keep, vel * keep, 0.0, 1.0);
}`

const LIGHT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_state;
uniform vec2 u_res, u_grid;
uniform float u_hue;
uniform int u_bubbleCount;
uniform vec4 u_bubbles[${MAX_BUBBLES}];
out vec4 outColor;

vec3 hsl(float h, float s, float l) {
  vec3 rgb = clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
  return l + s * (rgb - 0.5) * (1.0 - abs(2.0 * l - 1.0));
}
const vec3 KEY = vec3(-0.451, 0.652, 0.61);

vec3 water(vec2 uv) {
  vec2 e = 1.0 / u_grid;
  float h = texture(u_state, uv).r;
  vec2 slope = vec2(texture(u_state, uv + vec2(e.x, 0.0)).r - texture(u_state, uv - vec2(e.x, 0.0)).r,
                    texture(u_state, uv + vec2(0.0, e.y)).r - texture(u_state, uv - vec2(0.0, e.y)).r);
  vec3 n = normalize(vec3(-slope * 2.6, 1.0));
  float spec = pow(max(0.0, dot(reflect(-KEY, n), vec3(0.0, 0.0, 1.0))), 22.0);
  vec3 col = hsl(u_hue, 0.65, clamp(0.13 + 0.10 * h, 0.03, 0.4));
  col += hsl(u_hue - 0.03, 0.65, 0.42) * clamp(dot(n, KEY) - 0.61, -0.14, 0.6) * 1.4;
  return col + vec3(0.85, 0.95, 1.0) * spec * 0.8;
}

void main() {
  float asp = u_res.x / u_res.y, px = 1.5 / u_res.y;
  vec2 p = v_uv * vec2(asp, 1.0);
  vec3 col = water(v_uv);
  for (int i = 0; i < u_bubbleCount; i++) {
    vec4 b = u_bubbles[i];
    if (b.z < 0.002) continue;
    vec2 r = p - b.xy;
    float d = length(r) / b.z;
    if (d > 1.6) continue;
    // the water climbs a little up the side of the bubble
    col += hsl(u_hue - 0.04, 0.6, 0.6) * exp(-pow((d - 1.0) * b.z / 0.004, 2.0)) * 0.3 * step(1.0, d);
    float cover = 1.0 - smoothstep(1.0 - px / b.z, 1.0, d);
    if (cover <= 0.0) continue;
    // A clear dome: the water behind it magnified, a bright thin rim with a faint
    // soap colour, a window highlight and its reflection on the far side.
    float dc = min(d, 1.0);
    vec3 n = vec3(r / b.z, sqrt(max(0.0, 1.0 - dc * dc)));
    vec2 look = b.xy + r * (1.25 + 0.9 * dc * dc);
    vec3 dome = water(clamp(look / vec2(asp, 1.0), 0.0, 1.0)) * (0.82 - 0.25 * dc * dc);
    float rim = pow(dc, 7.0);
    vec3 soap = 0.5 + 0.5 * cos(6.2832 * (dc * dc * 1.6 + b.w + n.y * 0.25 + vec3(0.0, 0.33, 0.67)));
    dome += mix(hsl(u_hue - 0.05, 0.5, 0.75), soap, 0.45) * rim * 0.75;
    dome += soap * 0.07 * dc;
    float glint = exp(-dot(n.xy - KEY.xy * 0.72, n.xy - KEY.xy * 0.72) / 0.012);
    float back = exp(-dot(n.xy + KEY.xy * 0.82, n.xy + KEY.xy * 0.82) / 0.03);
    dome += vec3(1.0) * glint * 0.95 + hsl(u_hue - 0.05, 0.4, 0.8) * back * 0.3;
    col = mix(col, dome, cover);
  }
  vec2 v = v_uv - 0.5;
  col *= 1.0 - 0.5 * dot(v, v);
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`

const canvas = document.getElementById('canvas')
// This sketch draws its own picture, so the pipe gets an empty source.
const pipe = createGLPipe({ rt, canvas, src: { ready: true, version: 0, update() {}, draw() {} } })
const wavePass = pipe.program(WAVE)
const lightPass = pipe.program(LIGHT)

let now2 = null // the current and the next wave state
let next = null
let asp = 1
function resize() {
  asp = pipe.width / pipe.height
  pipe.release(now2)
  pipe.release(next)
  const spec = { width: Math.round(ROWS * asp), height: ROWS, float: true }
  now2 = pipe.target(spec)
  next = pipe.target(spec)
}
resize()
window.addEventListener('resize', resize)

let bubbles = []
let sources = []

function ripple(x, y) {
  if (sources.length >= MAX_SOURCES) return
  sources.push({ x: x ?? rt.random(0.05, 0.95) * asp, y: y ?? rt.random(0.05, 0.95), age: 0, size: rt.random(0.75, 1.15) })
}
canvas.addEventListener('pointerdown', (e) =>
  ripple((e.clientX / window.innerWidth) * asp, 1 - e.clientY / window.innerHeight))

function moveBubbles(dt) {
  const want = Math.round(params.bubbles)
  let live = bubbles.filter((b) => !b.gone).length
  for (; live < want; live++) {
    bubbles.push({
      x: rt.random(0.06, 0.94) * asp, y: rt.random(0.08, 0.92), vx: 0, vy: 0,
      base: 0.022 + 0.045 * rt.random(0, 1) ** 1.6, grow: 0, turn: rt.random(0, 6.28), tint: rt.random(0, 1),
    })
  }
  for (let i = bubbles.length - 1; i >= 0 && live > want; i--) if (!bubbles[i].gone) { bubbles[i].gone = true; live-- }

  for (const b of bubbles) {
    b.grow = Math.min(1, Math.max(0, b.grow + (b.gone ? -dt : dt) * 1.5))
    b.r = b.base * params.size * b.grow * (2 - b.grow)
    b.turn += dt * 0.35 * Math.sin(b.tint * 40 + b.turn * 0.7)
    b.vx += Math.cos(b.turn + b.tint * 6.28) * 0.012 * dt
    b.vy += Math.sin(b.turn + b.tint * 6.28) * 0.012 * dt
  }
  for (let i = 0; i < bubbles.length; i++) {
    const a = bubbles[i]
    for (let j = i + 1; j < bubbles.length; j++) {
      const b = bubbles[j]
      const dx = b.x - a.x, dy = b.y - a.y
      const d = Math.hypot(dx, dy) || 1e-4
      const over = a.r + b.r + 0.004 - d
      if (over <= 0) continue
      const k = (over * Math.min(1, dt * 6)) / d / 2
      a.x -= dx * k; a.y -= dy * k
      b.x += dx * k; b.y += dy * k
    }
    const m = a.r + 0.015
    if (a.x < m) a.vx += (m - a.x) * dt
    if (a.x > asp - m) a.vx -= (a.x - asp + m) * dt
    if (a.y < m) a.vy += (m - a.y) * dt
    if (a.y > 1 - m) a.vy -= (a.y - 1 + m) * dt
    a.vx *= 1 - 0.5 * dt; a.vy *= 1 - 0.5 * dt
    a.x += a.vx * dt; a.y += a.vy * dt
  }
  bubbles = bubbles.filter((b) => !b.gone || b.grow > 0).slice(-MAX_BUBBLES)
}

const spots = new Float32Array(MAX_BUBBLES * 4)
const pushes = new Float32Array(MAX_SOURCES * 4)
let wait = 0

function stepWaves() {
  const c = (params.speed * ROWS * STEP) ** 2 // squared cells per step; stable below 0.5
  const period = PULSE / params.speed
  sources.forEach((s, i) => {
    // two and a half swings, eased in and out, then the drop is done
    const t = s.age / (2.5 * period)
    pushes.set([s.x, s.y, 0.05 * s.size * Math.sqrt(c / 0.16) * Math.sin(s.age / period * 6.2832) * Math.sin(t * 3.1416), 0], i * 4)
    s.age += STEP
  })
  pipe.run(wavePass, { u_state: now2 }, next, (u) => {
    u.f('u_c2', c)
    u.i('u_bubbleCount', bubbles.length)
    u.i('u_sourceCount', sources.length)
    pipe.gl.uniform4fv(wavePass.loc('u_bubbles'), spots)
    pipe.gl.uniform4fv(wavePass.loc('u_sources'), pushes)
  })
  ;[now2, next] = [next, now2]
  sources = sources.filter((s) => s.age < 2.5 * period)
}

let last = 0
let debt = 0
function frame(now) {
  rt.tick(now)
  const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016
  last = now
  moveBubbles(dt)
  bubbles.forEach((b, i) => spots.set([b.x, b.y, b.r, b.tint], i * 4))
  wait -= dt * params.rate
  if (wait <= 0) { ripple(); wait = 0.3 - 0.7 * Math.log(1 - rt.random(0, 0.99)) }

  pipe.begin({ time: now * 0.001 })
  debt = Math.min(debt + dt, 12 * STEP)
  for (; debt >= STEP; debt -= STEP) stepWaves()
  pipe.run(lightPass, { u_state: now2 }, null, (u) => {
    u.v2('u_grid', now2.w, now2.h)
    u.f('u_hue', params.hue)
    u.i('u_bubbleCount', bubbles.length)
    pipe.gl.uniform4fv(lightPass.loc('u_bubbles'), spots)
  })
  requestAnimationFrame(frame)
}

for (let i = 0; i < 60; i++) moveBubbles(1 / 30) // settle the bubbles first
requestAnimationFrame(frame)
