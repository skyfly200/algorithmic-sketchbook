/**
 * Twin Spiral — a galaxy with two ends: the stars wind out of one point and into another.
 * In the logarithm of the picture a winding is a plain slant, a turn about both ends is a
 * shift one way and a stream from one end to the other a shift the other way.
 */
import { createRuntime } from '../_lib/runtime.js'
import { createSky, LOOK, wrap } from '../_lib/sky.js'

const rt = createRuntime()
const params = rt.params({
  look: LOOK,
  speed: { value: 1, min: 0, max: 5, step: 0.05, label: 'Turn speed' },
  flow: { value: 0.35, min: -1, max: 1, step: 0.01, label: 'Flow (end to end)' },
  zoom: { value: 1, min: 0.4, max: 3, step: 0.01, scale: 'log', label: 'Zoom' },
  winding: { value: 1.35, min: 0, max: 3, step: 0.02, label: 'Winding' },
  hue: { value: 0, min: 0, max: 1, step: 0.01, label: 'Colour shift' },
  brightness: { value: 1, min: 0, max: 2, step: 0.05, label: 'Brightness' },
})
// Music: loudness pushes the stream along, beats light it.
rt.mapInput('audio.volume', 'flow', 0.2)
rt.mapInput('audio.pulse', 'brightness', 0.25)

const PICTURE = `
uniform float u_winding, u_spin, u_arm, u_flowStars, u_flowCloud;
vec3 picture(vec2 p, float px) {
  vec2 A = FLOWER + vec2(-0.25, 0.32), B = vec2(1.12, 1.12);
  if (u_show > 0.5) { // both ends in the picture, along its long side
    float lng = clamp(max(u_res.x, u_res.y) / min(u_res.x, u_res.y), 1.0, 2.4);
    A = vec2(-0.46 * lng, 0.2);
    if (u_res.y > u_res.x) A = A.yx;
    B = -A;
  }
  vec2 a = p - A, b = p - B;
  float la = max(length(a), 1e-3), lb = max(length(b), 1e-3);
  vec2 w = vec2(log(la / lb), atan(a.y, a.x) - atan(b.y, b.x));
  float warp = fbm(p * 1.8 + 5.0, 4096.0) - 0.5, arm = w.y + u_arm - w.x * u_winding + warp * 0.8;
  float cloud = pow(0.5 + 0.5 * cos(2.0 * arm), 1.7), lane = pow(0.5 + 0.5 * cos(2.0 * arm - 1.1), 8.0);
  float fine = fbm(vec2(w.x * 3.0 + u_flowCloud, 0.0) + 1.5 * vec2(cos(arm), sin(arm)) + warp * 1.4 + 9.0, 50.0);
  float core = exp(-la * 2.2) + mix(0.6, 1.0, u_show) * exp(-lb * 2.2), body = smoothstep(0.12, 0.75, fine) * (1.0 - 0.75 * lane);

  // Round stars on a grid that winds with the arms and closes on itself: they get smaller toward both ends.
  const vec2 T = vec2(9.0, 24.0);
  w.y += u_spin;
  vec2 g = vec2(w.x * T.y + w.y * T.x, w.y * T.y - w.x * T.x) / (2.0 * PI) + u_flowStars * vec2(T.y, -T.x);
  float t, s, size = px * length(a - b) / (la * lb) * length(T) / (2.0 * PI), clear = smoothstep(0.55, 0.12, size);
  vec3 st = vec3(0.0);
  vec2 g1 = g - T * floor(g.y / T.y);
  s = dots(g1, 0.2 + 0.3 * cloud, max(0.05, size * 0.9), 73.0, t);
  st += s * tint(t);
  s = dots(g1 * 3.0, 0.1 + 0.3 * cloud, max(0.07, size * 3.0 * 0.62), 219.0, t);
  st += s * tint(t) * 0.6 * smoothstep(0.45, 0.1, size * 1.5);

  if (u_show < 0.5) {
    vec3 c = studio(p, 0.4) * 0.88 + core * vec3(0.07, 0.045, 0.026);
    c += cloud * body * mix(vec3(0.2, 0.127, 0.076), vec3(0.15, 0.118, 0.132), smoothstep(-0.4, 1.1, w.x));
    return c + st * 0.6 * clear * smoothstep(0.12, 0.6, length(p - FLOWER));
  }
  float side = 0.5 - 0.5 * tanh(w.x * 1.1); // 1 at the first end, 0 at the other
  vec3 c = cloud * body * (0.35 + 1.1 * fine) * ramp(side * 0.95 + 0.7 * (fine - 0.5) + 0.05) * 1.7;
  c += exp(-la * 5.0) * vec3(1.0, 0.7, 0.36) * 0.9 + exp(-lb * 5.0) * vec3(0.5, 0.56, 1.0) * 0.9;
  c += core * mix(vec3(0.12, 0.1, 0.4), vec3(0.5, 0.2, 0.14), side) * 0.35;
  return c + st * 3.0 * clear;
}`

const start = rt.random(0, 2 * Math.PI)
createSky({
  rt, params, picture: PICTURE,
  hyphi: { flow: 0, zoom: 1, winding: 1.35, hue: 0, brightness: 1 },
  uniforms(u, gl, loc, show) {
    const spin = params.speed * (show ? 0.05 : 0.0085)
    const flow = params.flow * 0.35
    u.f('u_winding', params.winding)
    u.f('u_spin', wrap(start + rt.phase('spin', spin), 2 * Math.PI))
    u.f('u_arm', wrap(start + rt.phase('arm', spin + flow * params.winding), 2 * Math.PI))
    // the star grid lands on itself after 8/3 turns of the logarithm, the clouds after 50 of their cells
    u.f('u_flowStars', wrap(rt.phase('flowStars', -flow / (2 * Math.PI)), 8 / 3))
    u.f('u_flowCloud', wrap(rt.phase('flowCloud', -flow * 3), 50))
  },
})
