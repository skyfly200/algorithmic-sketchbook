/**
 * Lensed Stars — a star field seen past a heavy, dark thing. The real lens equation
 * bends the sky: far stars stay dots, stars that pass behind the ring are drawn out into
 * arcs, and a second, turned-over picture of the sky shows inside the ring.
 */
import { createRuntime } from '../_lib/runtime.js'
import { createSky, LOOK, wrap } from '../_lib/sky.js'

const rt = createRuntime()
const params = rt.params({
  look: LOOK,
  speed: { value: 1, min: 0, max: 5, step: 0.05, label: 'Speed' },
  zoom: { value: 1, min: 0.4, max: 3, step: 0.01, scale: 'log', label: 'Zoom' },
  bend: { value: 0.68, min: 0, max: 1.5, step: 0.01, label: 'Bend' },
  stars: { value: 1, min: 0, max: 2, step: 0.05, label: 'Stars' },
  hue: { value: 0, min: 0, max: 1, step: 0.01, label: 'Colour shift' },
  brightness: { value: 1, min: 0, max: 2, step: 0.05, label: 'Brightness' },
})
// Music: bass opens the ring, beats flash it.
rt.mapInput('audio.low', 'bend', 0.2)
rt.mapInput('audio.pulse', 'brightness', 0.2)

const PICTURE = `
uniform float u_bend, u_stars, u_turn, u_drift;
vec3 layer(vec2 g, float share, float fat, float least, float per) {
  float t, wide = max(fat, least), a = dots(g, share, wide, per, t);
  return a * tint(t) * mix(1.0, min(1.0, fat / wide), u_show);
}
vec3 picture(vec2 p, float px) {
  float E = max(u_bend, 1e-3);
  vec2 v = p - (u_show > 0.5 ? vec2(0.0) : FLOWER);
  float r = max(length(v), 1e-3), pull = E * E / (r * r);
  vec2 s = v * (1.0 - pull) + 0.05 * vec2(v.x, -v.y); // the lens equation, with a little stretch
  s = rot(u_turn) * s;
  s.x += u_drift; // the lens travels past the sky; everything in the sky repeats every 10 units
  float open = u_show > 0.5 ? smoothstep(0.4, 0.66, r / E) : smoothstep(0.57, 0.95, r / E);
  vec3 c = studio(p, 0.5) * mix(0.8, 1.0, open);
  float near = exp(-abs(r - E) * 3.5);
  c += dust(s) * mix(0.62, 0.55 + 0.9 * near, u_show) * open;

  // A dot never gets smaller than a pixel: it gets fainter instead, so nothing sparkles near the ring.
  float foot = px * mix(1.0, 1.0 + pull, u_show);
  vec3 st = layer(s * 8.0 + 3.0, 0.42, 0.055, 8.0 * foot * 0.9, 80.0)
          + layer(s * 17.0 + 8.0, 0.4, 0.075, 17.0 * foot * 0.7, 170.0) * 0.62
          + layer(s * 29.0 + 41.0, 0.3, 0.09, 29.0 * foot * 0.6, 290.0) * 0.4
          + layer(s * 4.0 + 20.0, 0.22, 0.05, 4.0 * foot * 0.9, 40.0) * 0.8;
  c += st * u_stars * mix(0.5, 2.6 + 2.0 * near, u_show) * open;

  float ring = (r - E) / mix(0.05, 0.02, u_show);
  c += exp(-ring * ring) * mix(vec3(0.034, 0.022, 0.012), vec3(1.0, 0.62, 0.3) * 0.8, u_show) * min(1.0, u_bend * 8.0);
  c += near * near * mix(vec3(0.034, 0.021, 0.011), vec3(0.55, 0.2, 0.3) * 0.35 * open, u_show) * min(1.0, u_bend * 8.0);
  return c;
}`

const start = rt.random(0, 10)
createSky({
  rt, params, picture: PICTURE,
  hyphi: { zoom: 1, bend: 0.74, stars: 1, hue: 0, brightness: 1 },
  uniforms(u, gl, loc, show) {
    u.f('u_bend', params.bend)
    u.f('u_stars', params.stars)
    u.f('u_turn', wrap(start + rt.phase('turn', params.speed * (show ? 0.03 : 0.011)), 2 * Math.PI))
    u.f('u_drift', wrap(start + rt.phase('drift', params.speed * (show ? 0.05 : 0)), 10))
  },
})
