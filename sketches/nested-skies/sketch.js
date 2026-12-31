/**
 * Nested Skies — circles turned inside out in each other, again and again (a Kleinian
 * group): bubbles of sky that nest without end. The plane it lives on repeats, so the
 * picture can drift across it for ever.
 */
import { createRuntime } from '../_lib/runtime.js'
import { createSky, LOOK, wrap } from '../_lib/sky.js'

const rt = createRuntime()
const params = rt.params({
  look: LOOK,
  speed: { value: 1, min: 0, max: 5, step: 0.05, label: 'Speed' },
  zoom: { value: 1, min: 0.3, max: 4, step: 0.01, scale: 'log', label: 'Zoom' },
  fold: { value: 1.16, min: 0.9, max: 1.5, step: 0.005, label: 'Fold' },
  detail: { value: 7, min: 2, max: 10, step: 1, label: 'Detail' },
  hue: { value: 0, min: 0, max: 1, step: 0.01, label: 'Colour shift' },
  brightness: { value: 1, min: 0, max: 2, step: 0.05, label: 'Brightness' },
})
// Music: bass folds the bubbles into each other, beats light them.
rt.mapInput('audio.low', 'fold', 0.15)
rt.mapInput('audio.pulse', 'brightness', 0.2)

const PICTURE = `
uniform float u_fold, u_detail, u_turn;
uniform vec2 u_drift, u_stars1, u_stars2;
vec3 picture(vec2 p, float px) {
  vec2 z = u_show > 0.5 ? rot(u_turn) * p * 1.15 + u_drift : rot(0.42) * (p - vec2(-0.32, 0.42)) * 0.62 + u_drift;
  float scale = 1.0, tone = 0.0, w = 1.0, all = 0.0, hue = 0.0, small = 0.0;
  for (int i = 0; i < int(u_detail); i++) {
    z = -1.0 + 2.0 * fract(0.5 * z + 0.5);
    float r2 = max(dot(z, z), 1e-5), k = u_fold / r2;
    float seen = mix(1.0, smoothstep(1.6, 0.25, px * scale), u_show); // copies smaller than a pixel melt into their mean
    tone += w * mix(0.35, exp(-3.2 * abs(r2 - 0.55)), seen);
    all += w;
    w *= 0.58;
    z *= k;
    scale *= k;
    small += log(max(k, 1e-3)) * seen; // how much smaller this copy of the sky is than the plane
    if (i < 3) hue += 0.5 * log(max(k, 0.3)) * w;
  }
  float d = 0.25 * abs(z.y) / scale;
  float t, s;
  vec3 st = vec3(0.0);
  s = dots(p * 9.0 + u_stars1 + 5.0, 0.3, max(0.055, 9.0 * px * 0.85), 64.0, t); st += s * tint(t) * 0.42;
  s = dots(p * 19.0 + u_stars2 + 25.0, 0.22, max(0.07, 19.0 * px * 0.62), 64.0, t); st += s * tint(t) * 0.28;
  if (u_show < 0.5) {
    tone /= 2.2;
    vec3 c = studio(p, 0.7) * 0.84 + (tone - 0.3) * vec3(0.12, 0.078, 0.048) * 0.9 + vec3(0.07, 0.046, 0.028) * exp(-d / 0.012) * 0.8 + st;
    return max(c, vec3(0.05, 0.046, 0.05));
  }
  tone /= all;
  float body = smoothstep(0.3, 0.95, tone), foam = smoothstep(2.2, 5.0, small), rim = exp(-1.8 * (small - 2.9) * (small - 2.9));
  vec3 c = ramp(0.55 - 0.55 * cos(1.7 * hue + 0.4)) * body * (0.2 + 1.6 * body) * (1.0 - foam);
  c += dust(p * 1.3 + vec2(u_stars1.x * 10.0 / 64.0, 0.0)) * 0.6 * (1.0 - smoothstep(0.0, 0.5, body)) * (1.0 - foam); // sky in the bubbles
  c += foam * ramp(0.12 * small - 0.45 + 0.35 * tone) * (0.1 + 0.55 * tone);
  c += rim * vec3(1.0, 0.62, 0.36) * 0.65;
  return c + st * 3.0 * (1.0 - 0.7 * body) * (1.0 - foam);
}`

const start = rt.random(0, 100)
createSky({
  rt, params, picture: PICTURE,
  hyphi: { zoom: 1, fold: 1.13, detail: 6, hue: 0, brightness: 1 },
  uniforms(u, gl, loc, show) {
    const t = wrap(start + rt.phase('t', params.speed), 400 * Math.PI) // rates below are whole numbers of half hundredths
    u.f('u_fold', params.fold + (show ? 0.03 : 0.012) * Math.sin(t * 0.06))
    u.f('u_detail', Math.max(2, Math.round(params.detail * (show ? 0.5 + 0.5 * rt.detail : 1))))
    u.f('u_turn', wrap(rt.phase('turn', params.speed * 0.02), 2 * Math.PI))
    if (show) u.v2('u_drift', wrap(start + rt.phase('dx', params.speed * 0.035), 2), wrap(start * 0.7 + rt.phase('dy', params.speed * 0.021), 2))
    else u.v2('u_drift', 0.11 * Math.sin(t * 0.035), 0.11 * (1 - Math.cos(t * 0.035)))
    const slide = rt.phase('stars', params.speed)
    u.v2('u_stars1', wrap(slide / 26.5, 64), 0)
    u.v2('u_stars2', wrap(slide / 18.8, 64), 0)
  },
})
