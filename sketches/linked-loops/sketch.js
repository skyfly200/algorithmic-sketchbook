/**
 * Linked Loops — threads of light in which every loop is linked once with every other
 * one (the Hopf fibration). Each is a true circle. The whole bundle turns in four
 * dimensions, so in three it swells, leans over and rolls through itself without a cut.
 */
import { createRuntime } from '../_lib/runtime.js'
import { createSky, LOOK } from '../_lib/sky.js'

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
uniform vec4 u_loop[${MAX}];  // from the camera to its center, and its radius
uniform vec4 u_face[${MAX}];  // the way it faces, and how far its plane is from the camera
uniform vec4 u_run[${MAX}];   // toward the light that runs along it, and its place in the ring (0 to 1)
const float REACH = 70.0;     // the glow of a thread ends here

// Light from a thread d steps away; to is the way from the center of its loop to the thread, z how near it is (0 to 1).
vec3 thread(float d, vec3 to, float z, vec4 run) {
  float wide = mix(0.6, 2.6, z * z), core = smoothstep(wide + 1.2, max(wide - 1.2, 0.0), d);
  if (u_show < 0.5)
    return (core * mix(0.1, 0.34, z) + exp(-d / 9.0) * 0.07 * z) * mix(vec3(0.26, 0.19, 0.2), vec3(0.42, 0.27, 0.16), z) * 0.62;
  float r = 0.5 + 0.5 * dot(to, run.xyz), end = 1.0 - d / REACH;
  r *= r; r *= r; r *= r;
  vec3 col = ramp(0.5 + 0.5 * cos(run.w * 2.0 * PI));
  return (core * mix(col, vec3(1.0, 0.9, 0.78), 0.25 + 0.4 * r) + col * (0.34 * exp(-0.2 * d) + 0.13 * exp(-0.042 * d) * end * end))
       * mix(0.12, 1.0, z * z) * (0.55 + 1.6 * r);
}
float nearness(vec3 at) { return clamp((9.4 - length(at)) / 4.6, 0.0, 1.0); }

vec3 picture(vec2 p, float px) {
  vec3 D = vec3(p.x, -p.y, -2.6), glow = vec3(0.0); // the ray of this pixel
  float dot1 = max(px, 1.0 / 450.0); // one step of thread width, the same part of the picture at any size
  float DD = dot(D, D);
  for (int i = 0; i < u_loops; i++) {
    vec3 m = u_loop[i].xyz, N = u_face[i].xyz;
    float r = u_loop[i].w, k = u_face[i].w, mm = dot(m, m), mD = dot(m, D);
    // How far the ray misses the ball round the loop, in steps. Most loops end here for most pixels.
    float past = max(sqrt(max(mm - mD * mD / DD, 0.0)) - r, 0.0) * 2.6 / (sqrt(mm) + 0.3 * r) / dot1;
    if (past > REACH) continue;
    // A circle seen in space is a conic on the screen: F = 0. F, its slope g and its bow give the
    // distance to the thread, also where the circle is seen edge on.
    float q = dot(D, N), r2 = r * r, Vm = k * mD - q * mm;
    vec3 V = k * D - q * m;
    float F = dot(V, V) - r2 * q * q;
    vec2 g = 2.0 * (k * V.xy - N.xy * (Vm + r2 * q));
    float slope = length(g), bow;
    if (F > 0.0) { // outside the loop: the bow straight toward it
      vec2 u = g / max(slope, 1e-9);
      float n = dot(N.xy, u);
      bow = max(k * k - 2.0 * k * n * dot(u, m.xy) + n * n * (mm - r2), 0.0);
    } else bow = abs(2.0 * k * k - 2.0 * k * dot(N.xy, m.xy) + dot(N.xy, N.xy) * (mm - r2));
    float root = 0.5 * slope + sqrt(max(0.25 * slope * slope - F * bow, 0.0));
    float d = max(abs(F) / max(root, 1e-6) / dot1, past);
    if (d > REACH) continue;
    vec3 to = normalize(V * (k < 0.0 ? -1.0 : 1.0) + 1e-6);
    glow += thread(d, to, nearness(m + r * to), u_run[i]);
    float d2 = max(root / max(bow, 1e-6) / dot1, past); // the far side of the loop, which counts too where a loop is seen edge on
    if (d2 < REACH) glow += thread(d2, -to, nearness(m - r * to), u_run[i]);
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
const light = new Float32Array(MAX * 4)
const CAMERA = [0, 0, 7]

// Three points of each fiber, turned in four dimensions and brought into space, give its circle.
function place(count, spread, run, { ring, roll, tilt, yaw, at }) {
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
    const N = mul(n, 1 / Math.hypot(...n)), eye = sub(mid, CAMERA), here = i / count
    const e1 = mul(out, 1 / r), e2 = cross(N, e1), turn = run + here * 6 * Math.PI // three lights lead round the ring
    loop.set([...eye, r], i * 4)
    face.set([...N, dot(eye, N)], i * 4)
    light.set([...add(mul(e1, Math.cos(turn)), mul(e2, Math.sin(turn))), here], i * 4)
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
    place(count, params.spread, rt.phase('run', params.speed * 0.9), show
      ? { ring, roll, tilt: go('tilt', 0.07), yaw: go('yaw', 0.05) * 1.7, at: [0, 0, 0] }
      : { ring, roll: 0, tilt: -0.62, yaw: 0.35, at: [0.05, 0.2, -0.3] })
    u.i('u_loops', count)
    gl.uniform4fv(loc('u_loop[0]'), loop)
    gl.uniform4fv(loc('u_face[0]'), face)
    gl.uniform4fv(loc('u_run[0]'), light)
  },
})
