/**
 * Hyperbolic Sky — one patch of sky, mirrored again and again through hyperbolic space.
 * Every copy is the same size there; to us they shrink toward the horizon. The pattern
 * slides along one of its own mirror lines and lands on itself, so it never ends or jumps.
 */
import { createRuntime } from '../_lib/runtime.js'
import { createSky, LOOK, wrap } from '../_lib/sky.js'

const rt = createRuntime()
const params = rt.params({
  look: LOOK,
  speed: { value: 1, min: 0, max: 5, step: 0.05, label: 'Speed' },
  zoom: { value: 1.5, min: 0.4, max: 3, step: 0.01, scale: 'log', label: 'Zoom' },
  sides: { value: 5, min: 5, max: 8, step: 1, label: 'Sides of a tile' },
  lines: { value: 0.6, min: 0, max: 1, step: 0.02, label: 'Lines' },
  hue: { value: 0, min: 0, max: 1, step: 0.01, label: 'Colour shift' },
  brightness: { value: 1, min: 0, max: 2, step: 0.05, label: 'Brightness' },
})
// Music: beats light the lines, bass lifts the whole picture.
rt.mapInput('audio.pulse', 'lines', 0.4)
rt.mapInput('audio.low', 'brightness', 0.15)

const PICTURE = `
uniform float u_sides, u_lines, u_slide, u_turn;
const int STEPS = ${Math.round(12 + 12 * rt.detail)};
vec3 picture(vec2 p, float px) {
  const float R0 = 1.17;
  vec2 z = (p - (u_show > 0.5 ? vec2(0.0) : vec2(0.06, -0.2))) / R0;
  float R = length(z);
  vec3 c = studio(p, 0.55);
  if (R >= 1.0) {
    float o = R - 1.0;
    if (u_show > 0.5) return ramp(0.85) * 0.9 * exp(-o * 26.0) + ramp(0.35) * 0.3 * exp(-o * 6.0);
    return c * (0.72 + 0.28 * smoothstep(0.0, 0.5, o)) + vec3(0.11, 0.066, 0.034) * exp(-o * 26.0) + vec3(0.035, 0.02, 0.01) * exp(-o * 5.0);
  }
  // Tiles with u_sides sides, four round each corner. C0 and r2 give the circle that mirrors one side.
  float a = PI / u_sides, ch = cos(PI / 4.0) / sin(a), sh = sqrt(ch * ch - 1.0), C0 = ch / sh, r2 = 1.0 / (sh * sh);
  z = rot(0.5 + u_turn) * z;
  vec2 up = z + vec2(u_slide, 0.0), dn = vec2(1.0 + u_slide * z.x, u_slide * z.y);
  z = vec2(dot(up, dn), up.y * dn.x - up.x * dn.y) / dot(dn, dn);
  float odd = 0.0;
  for (int i = 0; i < STEPS; i++) {
    float k = floor(atan(z.y, z.x) / (2.0 * a) + 0.5);
    z = rot(-k * 2.0 * a) * z;
    vec2 v = z - vec2(C0, 0.0);
    float d2 = dot(v, v);
    if (d2 >= r2) break;
    z = vec2(C0, 0.0) + v * r2 / d2;
    odd = 1.0 - odd;
  }
  vec2 q = vec2(z.x, abs(z.y));
  float far = 1.0 - R * R, scale = (1.0 - dot(z, z)) / far; // scale: how much smaller this copy looks
  float tiny = px / R0 * scale, clear = smoothstep(0.55, 0.08, tiny * 14.0);
  float t, s, f;
  vec3 st = vec3(0.0);
  f = max(0.045, 8.0 * tiny * 0.8); s = dots(q * 8.0 + 12.6, 0.3, f, 4096.0, t); st += s * tint(t);
  f = max(0.07, 19.0 * tiny * 0.6); s = dots(q * 19.0 + 7.1, 0.26, f, 4096.0, t); st += s * tint(t) * 0.7;
  if (u_show < 0.5) {
    c = c * 0.86 + (1.05 * dust(q * 1.15 + vec2(3.1, 7.7)) + 0.35 * dust(q * 2.6 + 1.1)) * 0.5 * mix(0.45, 1.0, clear) + st * 0.8 * clear;
    return c + vec3(0.12, 0.072, 0.036) * smoothstep(0.22, 0.0, far) * 0.9;
  }
  float cloud = fbm(q * 5.0 + vec2(3.1, 7.7) + 1.4 * fbm(q * 6.0 + 1.0, 4096.0), 4096.0);
  float mid = length(z) / ((ch - 1.0) / sh); // 0 in the middle of a tile, about 1 at its sides
  float lift = smoothstep(0.36, 0.72, cloud);
  vec3 tile = ramp(mix(1.0 - 0.8 * mid, 0.6 * mid, odd) + 1.4 * (cloud - 0.45));
  c = tile * mix(0.45, 0.07 + 1.5 * lift * lift, mix(0.35, 1.0, clear)) * mix(1.0, 0.8, odd);
  c += st * 2.2 * clear;
  // the sides of the tiles, as lines of light that keep their width in hyperbolic space
  float side = abs(length(q - vec2(C0, 0.0)) - sqrt(r2)) * 2.0 / (1.0 - dot(z, z));
  float unit = 2.0 * tiny / (1.0 - dot(z, z)), wide = max(0.018, 1.1 * unit);
  float line = exp(-side * side / (wide * wide)) * (0.018 / wide) + 0.22 * exp(-side / 0.09) * clear;
  c += line * vec3(1.0, 0.78, 0.5) * 1.6 * u_lines;
  return c * smoothstep(0.0, 0.05, far) + ramp(0.85) * 0.9 * exp(-(1.0 - R) * 30.0);
}`

// The way along the mirror line to the next place that looks the same.
function lap(sides) {
  const a = Math.PI / sides
  const toSide = Math.acosh(Math.cos(Math.PI / 4) / Math.sin(a))
  const toCorner = Math.acosh(1 / Math.tan(a))
  return sides % 2 ? 4 * (toSide + toCorner) : 4 * toSide
}

const start = rt.random(0, 6)
createSky({
  rt, params, picture: PICTURE,
  hyphi: { zoom: 1, sides: 5, lines: 0, hue: 0, brightness: 1 },
  uniforms(u, gl, loc, show) {
    const sides = Math.round(params.sides)
    const way = lap(sides)
    const s = wrap(start + rt.phase('slide', params.speed * (show ? 0.11 : 0.022)), way)
    u.f('u_sides', sides)
    u.f('u_lines', params.lines)
    u.f('u_slide', Math.tanh((s > way / 2 ? s - way : s) / 2))
    u.f('u_turn', wrap(rt.phase('turn', params.speed * (show ? 0.018 : 0)), 2 * Math.PI))
  },
})
