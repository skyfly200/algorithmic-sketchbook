/**
 * Shower Drops — drops landing on the thin film of water on a shower floor. This is
 * a small fluid simulation, not drawn lines: every drop punches the film outward, the
 * water it pushes piles up where it runs into the water from its neighbours, and those
 * piles are the seams. They are a living Voronoi pattern that nobody drew: each new
 * drop opens a cell, shoves the seams around it, and is overrun by the next.
 *
 * The film is the shallow-water equations with surface tension on a staggered grid
 * (pass 1 moves the water, pass 2 its depth). Pass 3 lights it from above: a tiled
 * floor seen through the water, light focused by the surface, and a lamp reflected in
 * it. The cost hardly depends on how hard it rains. Click to land a big drop.
 */
import { createRuntime } from '../_lib/runtime.js'
import { createGLPipe } from '../_lib/glpipe.js'

const PAD = 24 // extra cells past each screen edge, where waves fade out unseen
const STEPS = 612 // simulation steps per second at the reference ring speed
const REF_SPEED = 0.8 // ring speed (screen heights per second) that STEPS is tuned for
const MAX_STEPS = 22 // per frame; a slow device gets slow motion, not a pile-up
const MAX_HITS = 40 // drops pushing on the water in one step
const PUSH_STEPS = 26 // how long a drop keeps pushing as it collapses

const rt = createRuntime()
// Simulation cells in one screen height: fewer on the lower quality settings.
const ROWS = Math.round(340 * (0.6 + 0.4 * rt.detail))
const UNIT = ROWS / 400 // drop sizes below are in cells of a 400-row grid
const params = rt.params({
  rate: { value: Math.round(rt.random(150, 180)), min: 2, max: 400, step: 1, scale: 'log', label: 'Drop rate' },
  speed: { value: 1, min: 0.1, max: 1.6, step: 0.01, label: 'Ring speed' },
  seam: { value: 1, min: 0.2, max: 2, step: 0.05, label: 'Seam strength' },
  hue: { value: +rt.random(0.48, 0.58).toFixed(2), min: 0, max: 1, step: 0.01, label: 'Water hue' },
})
// Music: loudness makes it rain harder, each beat lands one big drop.
rt.mapInput('audio.volume', 'rate', 0.2)
rt.onBeat(({ energy }) => land(undefined, undefined, 1.7 + 0.5 * (energy || 0)))

// State texture: r = water depth (1 = resting film), g = flow through the right edge of
// the cell, b = flow through its top edge, both in cells per step.
const HEAD = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_state;
uniform vec2 u_res;
out vec4 outColor;
ivec2 at, top;
vec4 S(int dx, int dy) { return texelFetch(u_state, clamp(at + ivec2(dx, dy), ivec2(0), top), 0); }
`

const FLOW = `${HEAD}
uniform int u_hitCount;
uniform vec4 u_hits[${MAX_HITS}]; // x, y (cells), radius (cells), push

void main() {
  at = ivec2(gl_FragCoord.xy); top = ivec2(u_res) - 1;
  vec4 c = S(0, 0), e = S(1, 0), w = S(-1, 0), n = S(0, 1), s = S(0, -1);
  vec4 ne = S(1, 1), nw = S(-1, 1), se = S(1, -1), ee = S(2, 0), nn = S(0, 2);

  // The water carries its own motion along. Halfway between upwind (which smears waves
  // away) and second order (which leaves grid noise behind them).
  vec2 a = vec2(c.g, 0.25 * (c.b + e.b + s.b + se.b));
  vec2 b = vec2(0.25 * (c.g + w.g + n.g + nw.g), c.b);
  vec2 as = 0.25 * (a * a + abs(a)), bs = 0.25 * (b * b + abs(b));
  float u = c.g - 0.5 * a.x * (e.g - w.g) + as.x * (e.g + w.g - 2.0 * c.g)
                - 0.5 * a.y * (n.g - s.g) + as.y * (n.g + s.g - 2.0 * c.g);
  float v = c.b - 0.5 * b.x * (e.b - w.b) + bs.x * (e.b + w.b - 2.0 * c.b)
                - 0.5 * b.y * (n.b - s.b) + bs.y * (n.b + s.b - 2.0 * c.b);

  // Gravity levels the film; surface tension runs the fine ripples ahead of a ring.
  float lc = e.r + w.r + n.r + s.r - 4.0 * c.r;
  float le = ee.r + c.r + ne.r + se.r - 4.0 * e.r;
  float ln = ne.r + nw.r + nn.r + c.r - 4.0 * n.r;
  // Deep ridges are held to the wave speed of the resting film, which keeps the steps stable.
  u += (-0.035 * (e.r - c.r) + 0.011 * (le - lc)) / max(1.0, max(c.r, e.r));
  v += (-0.035 * (n.r - c.r) + 0.011 * (ln - lc)) / max(1.0, max(c.r, n.r));
  // A little viscosity.
  u += 0.045 * (e.g + w.g + n.g + s.g - 4.0 * c.g);
  v += 0.045 * (e.b + w.b + n.b + s.b - 4.0 * c.b);

  // The floor drags on the film, hardest where it is thin.
  u *= 1.0 - 0.0013 * (1.0 + 0.4 / max(0.5 * (c.r + e.r), 0.15));
  v *= 1.0 - 0.0013 * (1.0 + 0.4 / max(0.5 * (c.r + n.r), 0.15));

  // A landing drop throws the water under it outward.
  for (int i = 0; i < u_hitCount; i++) {
    vec4 hit = u_hits[i];
    vec2 p = (gl_FragCoord.xy + vec2(0.5, 0.0) - hit.xy) / hit.z;
    vec2 q = (gl_FragCoord.xy + vec2(0.0, 0.5) - hit.xy) / hit.z;
    if (dot(p, p) > 9.0) continue;
    u += hit.w * p.x * exp(-dot(p, p));
    v += hit.w * q.y * exp(-dot(q, q));
  }
  // Speed limit, the same in every direction so that craters stay round.
  u *= 0.45 / max(0.45, length(vec2(u, a.y)));
  v *= 0.45 / max(0.45, length(vec2(b.x, v)));
  outColor = vec4(c.r, u, v, 1.0);
}`

const DEPTH = `${HEAD}
uniform int u_hitCount;
uniform vec4 u_hits[${MAX_HITS}];

// Water crossing a cell edge: the same halfway house, and plain upwind where the film is thin.
float flux(float speed, float from, float to) {
  float fine = 0.5 * (from + to) - 0.5 * speed * (to - from);
  return speed * mix(speed > 0.0 ? from : to, fine, 0.5 * smoothstep(0.15, 0.5, min(from, to)));
}

void main() {
  at = ivec2(gl_FragCoord.xy); top = ivec2(u_res) - 1;
  vec4 c = S(0, 0), e = S(1, 0), w = S(-1, 0), n = S(0, 1), s = S(0, -1);
  float h = c.r - flux(c.g, c.r, e.r) + flux(w.g, w.r, c.r) - flux(c.b, c.r, n.r) + flux(s.b, s.r, c.r);
  for (int i = 0; i < u_hitCount; i++) {
    vec2 a = (gl_FragCoord.xy - u_hits[i].xy) / u_hits[i].z;
    h += 0.05 * u_hits[i].w * exp(-dot(a, a));
  }
  // Water runs off to the drain as fast as it falls, so the film keeps its depth.
  h += (1.0 - h) * 0.0005;
  // Waves die away past the screen edge instead of bouncing back.
  vec2 rim = min(gl_FragCoord.xy, u_res - gl_FragCoord.xy) / ${PAD}.0;
  float calm = 1.0 - 0.05 * pow(1.0 - min(min(rim.x, rim.y), 1.0), 2.0);
  outColor = vec4(clamp(1.0 + (h - 1.0) * calm, 0.03, 6.0), c.gb * calm, 1.0);
}`

const LIGHT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_state;
uniform vec2 u_res, u_grid;
uniform float u_hue;
out vec4 outColor;

vec3 hsl(float h, float s, float l) {
  vec3 rgb = clamp(abs(mod(h * 6.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
  return l + s * (rgb - 0.5) * (1.0 - abs(2.0 * l - 1.0));
}
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}

// Smooth (bicubic) read of the depth, so the simulation grid never shows.
float depth(vec2 uv) {
  vec2 p = uv * u_grid - 0.5, i = floor(p), f = p - i;
  vec2 f2 = f * f, f3 = f2 * f;
  vec2 w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0, w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec2 w3 = f3 / 6.0, w2 = 1.0 - w0 - w1 - w3;
  vec2 g0 = w0 + w1, g1 = w2 + w3;
  vec2 a = (i - 0.5 + w1 / g0) / u_grid, b = (i + 1.5 + w3 / g1) / u_grid;
  return g0.y * (g0.x * texture(u_state, a).r + g1.x * texture(u_state, vec2(b.x, a.y)).r)
       + g1.y * (g0.x * texture(u_state, vec2(a.x, b.y)).r + g1.x * texture(u_state, b).r);
}

// Dark, worn stone. Kept quiet, so the water does the talking.
vec3 floorAt(vec2 p) {
  p = mat2(0.8, -0.6, 0.6, 0.8) * p;
  float grain = noise(p * 5.0) * 0.3 + noise(p * 43.0) * 0.35 + noise(p.yx * 170.0) * 0.35;
  return hsl(u_hue, 0.38, 0.13 + 0.09 * grain);
}

// The lamp and the pale wall above, as the water mirrors them.
float glow(vec2 r, vec2 at, vec2 size, float soft) {
  vec2 d = smoothstep(size + soft, size - soft, abs(r - at));
  return d.x * d.y;
}

void main() {
  float asp = u_res.x / u_res.y;
  vec2 e = 1.4 / u_grid;
  vec2 at = mix(vec2(${PAD}.0), u_grid - ${PAD}.0, v_uv) / u_grid;
  float h = depth(at);
  float l = depth(at - vec2(e.x, 0.0)), r = depth(at + vec2(e.x, 0.0));
  float b = depth(at - vec2(0.0, e.y)), t = depth(at + vec2(0.0, e.y));
  vec2 slope = vec2(r - l, t - b) * 0.36;
  vec3 n = normalize(vec3(-slope * 8.0 / (1.0 + 4.0 * length(slope)), 1.0));

  // Look down through the water: slopes bend the view of the floor, and the humps in
  // the surface act as lenses that gather light into bright lines beneath them.
  vec2 p = v_uv * vec2(asp, 1.0) - slope * 0.07 * h;
  float bend = l + r + b + t - 4.0 * h;
  float focus = 1.0 - bend * (bend > 0.0 ? 3.5 : 7.5) / (1.0 + 3.0 * abs(bend));
  vec3 col = floorAt(p) * focus;
  col *= exp(-vec3(0.30, 0.10, 0.07) * (h - 1.0) * 0.8);
  col += hsl(u_hue, 0.5, 0.5) * clamp(h - 1.0, 0.0, 2.0) * 0.045;

  // Reflections.
  vec2 m = 2.0 * n.xy * n.z + (v_uv - 0.5) * vec2(asp, 1.0) * 0.35;
  float fres = 0.04 + 0.96 * pow(1.0 - n.z, 4.0);
  float lamp = glow(m, vec2(-0.52, 0.62), vec2(0.26, 0.20), 0.10);
  float strip = glow(m, vec2(0.72, -0.35), vec2(0.12, 0.45), 0.12);
  col += vec3(1.0, 0.985, 0.95) * lamp * 0.85 + vec3(0.75, 0.88, 1.0) * strip * 0.28;
  col += hsl(u_hue - 0.03, 0.25, 0.75) * fres * smoothstep(-0.6, 1.2, m.y) * 0.8;

  vec2 v = v_uv - 0.5;
  col *= 1.0 - 0.6 * dot(v, v);
  outColor = vec4(pow(clamp(col, 0.0, 1.0), vec3(0.92)), 1.0);
}`

const canvas = document.getElementById('canvas')
const pipe = createGLPipe({ rt, src: null, canvas })
const flowPass = pipe.program(FLOW)
const depthPass = pipe.program(DEPTH)
const lightPass = pipe.program(LIGHT)
const flatPass = pipe.program(`#version 300 es
precision highp float;
out vec4 outColor;
void main() { outColor = vec4(1.0, 0.0, 0.0, 1.0); }`)

let film = null // the current and the next state of the water
let next = null
let cols = 0
function resize() {
  cols = Math.round((ROWS * pipe.width) / pipe.height)
  pipe.release(film)
  pipe.release(next)
  film = pipe.target({ width: cols + 2 * PAD, height: ROWS + 2 * PAD, float: true })
  next = pipe.target({ width: cols + 2 * PAD, height: ROWS + 2 * PAD, float: true })
  pipe.run(flatPass, {}, film)
}
resize()
window.addEventListener('resize', resize)

// Drops waiting to land: { x, y (cells), size, wait (seconds) }
let falling = []
let pushing = [] // drops hitting the water right now

// Real rain is mostly small drops with a few fat ones. A fat one also throws up a
// crown, whose beads come down around it a moment later.
function land(x, y, size) {
  const d = {
    x: x ?? rt.random(-10, cols + 10),
    y: y ?? rt.random(-10, ROWS + 10),
    size: size ?? 0.4 + 1.1 * rt.random(0, 1) ** 2.4,
    wait: 0,
  }
  falling.push(d)
  // Shower jets break up into little trains of drops, so some bring company.
  if (x === undefined && rt.random(0, 1) < 0.22) {
    const more = Math.round(rt.random(1, 4))
    for (let i = 1; i <= more; i++) {
      falling.push({ x: d.x + rt.random(-34, 34) * UNIT, y: d.y + rt.random(-34, 34) * UNIT, size: rt.random(0.35, 0.95), wait: i * rt.random(0.02, 0.06) })
    }
  }
  if (d.size < 1) return
  const beads = Math.round(rt.random(2, 5) * d.size)
  const turn = rt.random(0, 6.28)
  for (let i = 0; i < beads; i++) {
    const a = turn + ((i + rt.random(-0.3, 0.3)) / beads) * 6.28
    const far = rt.random(16, 38) * d.size * UNIT
    falling.push({ x: d.x + Math.cos(a) * far, y: d.y + Math.sin(a) * far, size: rt.random(0.2, 0.36), wait: 0.05 + (far / UNIT) * rt.random(0.002, 0.004) })
  }
}
canvas.addEventListener('pointerdown', (e) =>
  land((e.clientX / window.innerWidth) * cols, (1 - e.clientY / window.innerHeight) * ROWS, 2.1))

const hits = new Float32Array(MAX_HITS * 4)
let wait = 0
let gust = 1
let debt = 0

function advance(dt) {
  // Random gaps between drops (a Poisson process), in gusts that swell and drop away,
  // so the rhythm never settles.
  gust += (rt.random(0.35, 1.9) - gust) * Math.min(1, dt * 7)
  wait -= dt * params.rate * gust
  while (wait <= 0) { land(); wait -= Math.log(1 - rt.random(0, 0.999)) }

  const later = []
  for (const d of falling) {
    d.wait -= dt
    if (d.wait > 0) later.push(d)
    else if (pushing.length < MAX_HITS) {
      // Few drops fall dead straight: each skids a little, which makes its crater lopsided.
      const skid = rt.random(0, 0.3) * UNIT
      const way = rt.random(0, 6.28)
      pushing.push({
        x: d.x, y: d.y, vx: Math.cos(way) * skid, vy: Math.sin(way) * skid,
        radius: (5 + 9 * d.size) * UNIT, push: params.seam * (0.06 + 0.07 * d.size), left: PUSH_STEPS,
      })
    }
  }
  falling = later.slice(-400)

  const { gl } = pipe
  debt = Math.min(debt + dt * STEPS * (params.speed / REF_SPEED), MAX_STEPS)
  const steps = Math.max(1, Math.floor(debt))
  debt = Math.max(0, debt - steps)
  for (let i = 0; i < steps; i++) {
    pushing.forEach((d, j) => {
      d.x += d.vx
      d.y += d.vy
      hits.set([d.x + PAD, d.y + PAD, d.radius, (d.push * d.left--) / PUSH_STEPS], j * 4)
    })
    for (const pass of [flowPass, depthPass]) {
      pipe.run(pass, { u_state: film }, next, (u) => {
        u.i('u_hitCount', pushing.length)
        if (pushing.length) gl.uniform4fv(pass.loc('u_hits'), hits)
      })
      ;[film, next] = [next, film]
    }
    pushing = pushing.filter((d) => d.left > 0)
  }
}

let last = 0
function frame(now) {
  rt.tick(now)
  const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016
  last = now
  advance(dt)
  pipe.run(lightPass, { u_state: film }, null, (u) => {
    u.v2('u_grid', film.w, film.h)
    u.f('u_hue', params.hue)
  })
  requestAnimationFrame(frame)
}

// Start mid-shower rather than on a still floor.
for (let i = 0; i < 24; i++) advance(1 / 45)
requestAnimationFrame(frame)
