/**
 * Shared host for the six "sky" sketches (lensed-stars, hyperbolic-sky, ruffles, linked-loops,
 * nested-skies, twin-spiral). They began as the moving backdrops of the Hyphi customizers.
 *
 *   createSky({ rt, params, picture, hyphi, uniforms })
 *
 * `picture` is GLSL with `vec3 picture(vec2 p, float px)`: p is in units of half the short side of the
 * screen, from the middle, y down; px is the size of one pixel in those units. `uniforms(u, gl, loc, show)`
 * sets the sketch's own values each frame.
 *
 * Every sketch has a Look select. "Show" is made for a projector: black background, full contrast. "Hyphi"
 * is the quiet warm studio of the customizers; choosing it loads the `hyphi` values into the sliders, and
 * choosing Show loads the values the sketch started with.
 *
 * Nothing here grows with time: each motion is a phase that wraps where its pattern repeats, so a picture
 * is as sharp and as smooth after ten hours as in the first minute. Hence the "per" arguments below, the
 * number of cells after which a noise or a star field starts again.
 */
import { createGLPipe } from './glpipe.js'

export const LOOK = { value: 'Show', type: 'select', options: ['Show', 'Hyphi'], label: 'Look (loads its values)' }

const HEAD = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform vec2 u_res;
uniform float u_zoom, u_hue, u_bright, u_show;
out vec4 outColor;
const float PI = 3.14159265;

float h1(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
vec2 h2(vec2 p) { float n = h1(p); return vec2(n, h1(p + n + 17.1)); }
mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, s, -s, c); }

float noise(vec2 p, float per) {
  vec2 i = floor(p), f = p - i;
  f = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float x0 = mod(i.x, per), x1 = mod(i.x + 1.0, per);
  return mix(mix(h1(vec2(x0, i.y)), h1(vec2(x1, i.y)), f.x),
             mix(h1(vec2(x0, i.y + 1.0)), h1(vec2(x1, i.y + 1.0)), f.x), f.y);
}
float fbm(vec2 p, float per) {
  float a = 0.5, s = 0.0;
  for (int i = 0; i < 5; i++) { s += a * noise(p, per); p = p * 2.0 + vec2(7.31, 3.17); per *= 2.0; a *= 0.5; }
  return s;
}

// Round stars, at most one in a cell; fat is the radius in cells.
float dots(vec2 g, float share, float fat, float per, out float tone) {
  vec2 id = floor(g), at = g - id;
  id.x = mod(id.x, per);
  vec2 r = h2(id);
  tone = h1(id + 4.4);
  if (r.x > share) return 0.0;
  float d = length(at - 0.25 - 0.5 * h2(id + 3.7)) / fat;
  return (pow(h1(id + 9.1), 2.5) * 0.85 + 0.15) * exp(-d * d);
}

// 0 deep blue violet, 0.5 rose, 1 amber
vec3 ramp(float t) {
  t = clamp(t, 0.0, 1.0);
  return t < 0.5 ? mix(vec3(0.10, 0.12, 0.62), vec3(0.84, 0.14, 0.40), smoothstep(0.0, 0.5, t))
                 : mix(vec3(0.84, 0.14, 0.40), vec3(1.0, 0.45, 0.11), smoothstep(0.5, 1.0, t));
}
vec3 tint(float t) {
  return mix(mix(vec3(1.0, 0.74, 0.5), vec3(0.86, 0.84, 0.92), t), mix(vec3(1.0, 0.72, 0.42), vec3(0.72, 0.84, 1.0), t), u_show);
}

// The warm studio of the Hyphi look, with a soft glow round the spot where the flower stands. Black in a show.
const vec2 FLOWER = vec2(0.1, -0.24);
vec3 studio(vec2 p, float k) {
  if (u_show > 0.5) return vec3(0.0);
  vec3 c = mix(vec3(58, 53, 54), vec3(20, 18, 21), clamp(length((v_uv - vec2(0.5, 0.55)) / 0.67), 0.0, 1.0)) / 255.0;
  float d = length((p - FLOWER - vec2(0.0, 0.3)) * vec2(1.0, 0.9));
  return c + k * vec3(0.08, 0.048, 0.022) * exp(-d * d * 1.5);
}

// A cloud that repeats every 10 units along x.
vec3 dust(vec2 q) {
  float w = fbm(q * 1.2 + 3.0, 12.0) - 0.5;
  float a = fbm(q * 1.7 + w * 2.2 + 11.0, 17.0), b = fbm(q * 2.4 - w * 1.4 + 31.0, 24.0);
  if (u_show < 0.5)
    return smoothstep(0.38, 0.82, a) * mix(vec3(0.2, 0.125, 0.075), vec3(0.15, 0.115, 0.13), smoothstep(0.3, 0.7, b))
         * (1.0 - 0.55 * smoothstep(0.5, 0.72, b));
  float thick = smoothstep(0.36, 0.9, a) * (0.75 + 0.7 * b);
  return thick * (ramp(1.0 - 1.35 * smoothstep(0.22, 0.78, b) + 0.45 * thick) * (0.2 + 1.1 * thick));
}
`

const MAIN = `
void main() {
  float unit = 0.5 * min(u_res.x, u_res.y) * u_zoom;
  vec2 p = (gl_FragCoord.xy - 0.5 * u_res) * vec2(1.0, -1.0) / unit;
  vec3 c = max(picture(p, 1.0 / unit), 0.0) * u_bright;
  float a = u_hue * 2.0 * PI; // turn all colours together; 0 is as drawn
  const vec3 K = vec3(0.57735);
  c = max(c * cos(a) + cross(K, c) * sin(a) + K * dot(K, c) * (1.0 - cos(a)), 0.0);
  if (u_show > 0.5) c = 1.0 - exp(-1.3 * c); // bright parts roll off, they do not clip
  // Noise of one step breaks up bands in slow gradients. Black gets none, so it stays black on the wall.
  float n = h1(mod(gl_FragCoord.xy, 1024.0) + 0.5) + h1(mod(gl_FragCoord.yx, 1024.0) + 7.5) - 1.0;
  c += n / 255.0 * smoothstep(0.0, 2.0 / 255.0, max(c.r, max(c.g, c.b)));
  outColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`

/**
 * A new look loads its values only when nothing else moved with it. A scene sets the look and the sliders
 * at once: then the scene's own sliders stay.
 */
export function onlyLookChanged(before, now) {
  return now.look !== before.look && Object.keys(now).every((k) => k === 'look' || now[k] === before[k])
}

export function createSky({ rt, params, picture, hyphi, uniforms }) {
  const canvas = document.getElementById('canvas')
  const pipe = createGLPipe({ rt, src: null, canvas })
  const pass = pipe.program(HEAD + picture + MAIN)
  const looks = { Show: { ...rt.values }, Hyphi: { ...rt.values, ...hyphi, look: 'Hyphi' } }

  let before = rt.values
  function followLook() {
    if (onlyLookChanged(before, rt.values) && looks[params.look]) rt.setParams(looks[params.look])
    before = rt.values
  }

  function frame(now) {
    rt.tick(now)
    followLook()
    const show = params.look !== 'Hyphi'
    pipe.run(pass, {}, null, (u) => {
      u.f('u_zoom', params.zoom)
      u.f('u_hue', params.hue)
      u.f('u_bright', params.brightness)
      u.f('u_show', show ? 1 : 0)
      uniforms(u, pipe.gl, pass.loc, show)
    })
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
}

/** v wrapped into 0..period */
export const wrap = (v, period) => ((v % period) + period) % period
