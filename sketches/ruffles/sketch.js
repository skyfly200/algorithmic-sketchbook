/**
 * Ruffles — sheets that grow faster than flat space has room for. Each rim is longer
 * than the one inside it, so it has to ruffle, as coral, lettuce and carnations do. New
 * sheets keep opening from the middle, and the flower never finishes blooming.
 */
import { createRuntime } from '../_lib/runtime.js'
import { createSky, LOOK, wrap } from '../_lib/sky.js'

const rt = createRuntime()
const params = rt.params({
  look: LOOK,
  speed: { value: 1, min: 0, max: 5, step: 0.05, label: 'Speed' },
  zoom: { value: 1, min: 0.5, max: 3, step: 0.01, scale: 'log', label: 'Zoom' },
  ruffle: { value: 1, min: 0, max: 2, step: 0.02, label: 'Ruffle' },
  edge: { value: 1, min: 0, max: 2, step: 0.05, label: 'Edge light' },
  hue: { value: 0, min: 0, max: 1, step: 0.01, label: 'Colour shift' },
  brightness: { value: 1, min: 0, max: 2, step: 0.05, label: 'Brightness' },
})
// Music: bass frills the sheets, beats light their edges.
rt.mapInput('audio.low', 'ruffle', 0.25)
rt.mapInput('audio.pulse', 'edge', 0.4)

const PICTURE = `
uniform float u_ruffle, u_edge, u_t, u_grow, u_first;
// Below 0 inside a sheet. k is its place from the middle, id stays with it while it grows.
float rim(vec2 q, float k, float id) {
  float r = length(q), a = atan(q.y, q.x) + id * 1.9, w = 0.0;
  float n = 5.0 + 2.0 * (u_show > 0.5 ? mod(id, 4.0) : id);
  float amp = (0.06 + 0.035 * min(k, 7.0)) * (1.0 + 0.13 * sin(u_t * 0.19 + id * 1.3)) * u_ruffle;
  a += 0.03 * sin(u_t * 0.11 - id * 0.9);
  a += 0.16 / (1.0 + k * 0.35) * sin(n * a + r * 5.0 - id) * min(u_ruffle, 1.0); // the folds lean over
  for (int i = 0; i < 4; i++) {
    float f = float(i);
    w += amp * sin(n * a + f * 2.3 + id + 0.8 * sin(floor(n * 0.5) * a + f + 0.35 * sin(u_t * 0.13 + id)));
    n = n * 2.0 + 1.0;
    amp *= min(0.3 + 0.055 * k, 0.6);
  }
  return r - (0.38 + 0.3 * k + w + 0.012 * sin(u_t * 0.23 - id * 0.8));
}
vec3 picture(vec2 p, float px) {
  vec2 q = p - (u_show > 0.5 ? vec2(0.0) : vec2(0.08, -0.14));
  vec3 base = studio(p, 0.8), c = vec3(0.0);
  float r = length(q), left = 1.0, soft = 0.9 * px;
  const float T = 0.004;
  int sheets = u_show > 0.5 ? 14 : 6;
  // From the top sheet down; stop when nothing below can show.
  for (int j = 0; j < sheets; j++) {
    float k = u_show > 0.5 ? float(j) + u_grow - 1.3 : float(j);
    float id = u_show > 0.5 ? mod(float(j) + u_first, 60.0) : float(j);
    float m = min(0.3 + 0.055 * k, 0.6), most = (0.06 + 0.035 * min(k, 7.0)) * 1.13 * u_ruffle * (1.0 + m * (1.0 + m * (1.0 + m)));
    if (r - (0.4 + 0.3 * k + most) > 0.24) continue; // far outside: no sheet and no shadow here
    float d = rim(q, k, id);
    vec2 g = vec2(rim(q + vec2(T, 0.0), k, id) - d, rim(q + vec2(0.0, T), k, id) - d) / T;
    float len = max(length(g), 0.6), e = d / len, cover = smoothstep(soft, -soft, e);
    float lit = dot(g / max(length(g), 1e-3), normalize(vec2(-0.5, -0.85)));
    vec3 sheet;
    if (u_show > 0.5) {
      float t = 0.5 + 0.5 * sin(id * 2.0 * PI / 10.0);
      sheet = ramp(t) * (0.035 + (0.3 + 0.26 * lit) * exp(e * 7.0));
      sheet += ramp(t + 0.3) * exp(e * 26.0) * (0.5 + 0.45 * lit) * u_edge;
      sheet += vec3(1.0, 0.86, 0.66) * exp(e * 90.0) * (0.45 + 0.4 * lit) * u_edge;
    } else {
      sheet = base * (0.9 + 0.035 * k) * (1.0 + (0.16 + 0.13 * lit) * exp(e * 9.0))
            + vec3(0.05, 0.031, 0.016) * exp(e * 26.0) * (0.55 + 0.45 * lit) * u_edge;
      cover *= 0.92;
    }
    c += left * cover * sheet;
    left *= 1.0 - cover;
    if (left < 0.004) return c;
    float under = rim(q + vec2(-0.03, -0.045), k, id) / len; // a soft shadow on the sheets below
    left *= 1.0 - mix(0.34, 0.6, u_show) * smoothstep(mix(0.09, 0.14, u_show), -0.05, under);
  }
  return c + left * base * 0.62;
}`

const startT = rt.random(0, 600)
const startG = rt.random(0, 60)
createSky({
  rt, params, picture: PICTURE,
  hyphi: { zoom: 1, ruffle: 1, edge: 1, hue: 0, brightness: 1 },
  uniforms(u, gl, loc, show) {
    const grown = wrap(startG + rt.phase('grow', params.speed * (show ? 0.12 : 0)), 60)
    u.f('u_ruffle', params.ruffle)
    u.f('u_edge', params.edge)
    u.f('u_t', wrap(startT + rt.phase('t', params.speed * (show ? 2.5 : 1)), 200 * Math.PI)) // every rate above is a whole number of hundredths
    u.f('u_grow', grown % 1)
    u.f('u_first', 60 - Math.floor(grown))
  },
})
