/**
 * Linked Loops — threads of light in which every loop is linked once with every other
 * one (the Hopf fibration). Each is a true circle. The whole bundle turns in four
 * dimensions, so in three it swells, leans over and rolls through itself without a cut.
 */
import { createRuntime } from '../_lib/runtime.js'
import { createSky, LOOK, wrap } from '../_lib/sky.js'

const MAX = 36
const rt = createRuntime()
const params = rt.params({
  look: LOOK,
  speed: { value: 1, min: 0, max: 5, step: 0.05, label: 'Speed' },
  zoom: { value: 1.2, min: 0.4, max: 3, step: 0.01, scale: 'log', label: 'Zoom' },
  loops: { value: 22, min: 3, max: MAX, step: 1, label: 'Loops' },
  spread: { value: 0.6, min: 0.2, max: 1, step: 0.01, label: 'Spread' },
  hue: { value: 0, min: 0, max: 1, step: 0.01, label: 'Colour shift' },
  brightness: { value: 1, min: 0, max: 2, step: 0.05, label: 'Brightness' },
})
// Music: bass opens the ring, beats flash the threads.
rt.mapInput('audio.low', 'spread', 0.2)
rt.mapInput('audio.pulse', 'brightness', 0.25)

const PICTURE = `
uniform int u_loops;
uniform float u_run;
uniform vec4 u_loop[${MAX}];  // center and radius
uniform vec4 u_face[${MAX}];  // the way it faces, and its place in the ring (0 to 1)
uniform vec3 u_from[${MAX}];  // toward its first point
// Light from the thread of loop i, d steps away, at the point "at" of the loop.
vec3 thread(int i, float d, vec3 at, vec3 m) {
  float near = clamp((9.4 - length(m + at)) / 4.6, 0.0, 1.0), wide = mix(0.6, 2.6, near * near);
  float core = smoothstep(wide + 1.2, max(wide - 1.2, 0.0), d);
  if (u_show < 0.5)
    return (core * mix(0.1, 0.34, near) + exp(-d / 9.0) * 0.07 * near) * mix(vec3(0.26, 0.19, 0.2), vec3(0.42, 0.27, 0.16), near) * 0.62;
  float place = u_face[i].w, turn = atan(dot(at, cross(u_face[i].xyz, u_from[i])), dot(at, u_from[i]));
  float run = pow(0.5 + 0.5 * cos(turn - u_run - place * 2.0 * PI * 3.0), 8.0); // light that runs along the thread
  vec3 col = ramp(0.5 + 0.5 * cos(place * 2.0 * PI));
  float lit = mix(0.12, 1.0, near * near) * (0.55 + 1.6 * run);
  return (core * mix(col, vec3(1.0, 0.9, 0.78), 0.25 + 0.4 * run) + col * (0.34 * exp(-d / 5.0) + 0.10 * exp(-d / 24.0))) * lit;
}
vec3 picture(vec2 p, float px) {
  vec3 ro = vec3(0.0, 0.0, 7.0), D = vec3(p.x, -p.y, -2.6), glow = vec3(0.0);
  float dot1 = max(px, 1.0 / 450.0); // one step of thread width, the same part of the picture at any size
  for (int i = 0; i < u_loops; i++) {
    vec3 N = u_face[i].xyz;
    vec4 C = u_loop[i];
    // A circle seen in space is a conic on the screen: F = 0. F, its slope and its bow give the
    // distance to the thread, also where the circle is seen edge on.
    vec3 m = C.xyz - ro;
    float k = dot(m, N), q = dot(D, N), r2 = C.w * C.w;
    vec3 V = k * D - q * m;
    float F = dot(V, V) - r2 * q * q;
    vec2 g = 2.0 * vec2(k * V.x - N.x * dot(V, m) - r2 * q * N.x, k * V.y - N.y * dot(V, m) - r2 * q * N.y);
    float bow = abs(2.0 * k * k - 2.0 * k * dot(N.xy, m.xy) + dot(N.xy, N.xy) * (dot(m, m) - r2)); // how fast the slope changes
    if (F > 0.0) { // outside the loop: the bow straight toward it
      vec2 u = g / max(length(g), 1e-9);
      float n = dot(N.xy, u);
      vec3 w = vec3(k * u, 0.0) - n * m;
      bow = max(dot(w, w) - r2 * n * n, 0.0);
    }
    float half1 = 0.5 * length(g), root = half1 + sqrt(max(half1 * half1 - F * bow, 0.0)), d = abs(F) / max(root, 1e-6) / dot1;
    // Seen edge on, the conic is an endless line. The glow stays with the loop: outside its ball, the ball is what counts.
    float past = max(length(m - D * dot(m, D) / dot(D, D)) - C.w, 0.0) * 2.6 / (length(m) + 0.3 * C.w) / dot1;
    d = max(d, past);
    if (d > 100.0) continue; // its glow has gone
    vec3 at = C.w * normalize(V * (k < 0.0 ? -1.0 : 1.0) + 1e-6); // the point of the circle nearest to this ray
    glow += thread(i, d, at, m);
    float d2 = max(root / max(bow, 1e-6) / dot1, past); // the far side of the loop, which counts too where a loop is seen edge on
    if (d2 < 100.0) glow += thread(i, d2, -at, m);
  }
  if (u_show > 0.5) return glow * 1.15;
  return studio(p, 0.9) * 0.92 + glow * mix(0.35, 1.0, smoothstep(0.25, 0.8, length(p - FLOWER)));
}`

const sub = (a, b) => a.map((v, i) => v - b[i])
const add = (a, b) => a.map((v, i) => v + b[i])
const mul = (a, k) => a.map((v) => v * k)
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0)
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const tiltX = ([x, y, z], a) => [x, y * Math.cos(a) - z * Math.sin(a), y * Math.sin(a) + z * Math.cos(a)]
const turnY = ([x, y, z], a) => [x * Math.cos(a) + z * Math.sin(a), y, z * Math.cos(a) - x * Math.sin(a)]

const loop = new Float32Array(MAX * 4)
const face = new Float32Array(MAX * 4)
const from = new Float32Array(MAX * 3)

// Three points of each fiber, turned in four dimensions and brought into space, give its circle.
function place(count, spread, { ring, roll, tilt, yaw, at }) {
  const wide = Math.cos(spread), high = Math.sin(spread)
  const cr = Math.cos(roll), sr = Math.sin(roll)
  for (let i = 0; i < count; i++) {
    const a0 = (2 * Math.PI * i) / count + 0.1 + ring
    const [A, B, C] = [0, 2.1, 4.2].map((v) => {
      const x = wide * Math.cos(v + a0), w = high * Math.sin(v)
      const k = 1.3 / (1 - (w * cr + x * sr))
      return add(turnY(tiltX([k * (x * cr - w * sr), k * wide * Math.sin(v + a0), k * high * Math.cos(v)], tilt), yaw), at)
    })
    const a = sub(B, A), b = sub(C, A), n = cross(a, b)
    const mid = add(A, mul(add(mul(cross(n, a), dot(b, b)), mul(cross(b, n), dot(a, a))), 1 / (2 * dot(n, n))))
    const out = sub(A, mid), r = Math.hypot(...out)
    loop.set([...mid, r], i * 4)
    face.set([...mul(n, 1 / Math.hypot(...n)), i / count], i * 4)
    from.set(mul(out, 1 / r), i * 3)
  }
}

const start = rt.random(0, 2 * Math.PI)
createSky({
  rt, params, picture: PICTURE,
  hyphi: { zoom: 1, loops: 14, spread: 0.6, hue: 0, brightness: 1 },
  uniforms(u, gl, loc, show) {
    const go = (key, rate) => start + rt.phase(key, params.speed * (show ? rate : 0))
    const count = Math.round(params.loops)
    const ring = start + rt.phase('ring', params.speed * (show ? 0.09 : 0.012))
    // The roll swings, and stops short of the point where a loop would open into an endless line.
    const roll = 0.52 * (Math.PI / 2 - params.spread) * Math.sin(go('roll', 0.11))
    place(count, params.spread, show
      ? { ring, roll, tilt: go('tilt', 0.07), yaw: go('yaw', 0.05) * 1.7, at: [0, 0, 0] }
      : { ring, roll: 0, tilt: -0.62, yaw: 0.35, at: [0.05, 0.2, -0.3] })
    u.i('u_loops', count)
    u.f('u_run', wrap(rt.phase('run', params.speed * 0.9), 2 * Math.PI))
    gl.uniform4fv(loc('u_loop[0]'), loop)
    gl.uniform4fv(loc('u_face[0]'), face)
    gl.uniform3fv(loc('u_from[0]'), from)
  },
})
