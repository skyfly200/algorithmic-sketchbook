/**
 * Scalloped Iceberg — an Antarctic blue iceberg whose surface is carved into
 * scallops (regmaglypts). An inverted 3D Voronoi field makes the dimples: the
 * distance to the nearest feature point, squared, is a bowl that is deepest at
 * each cell centre and meets its neighbours in a sharp crest. That height is
 * displaced into the geometry in the vertex shader, and the same field's exact
 * gradient gives the per-pixel normal, so the crests stay crisp at any size.
 *
 * Above the waterline the ice is white snow-ice; below it is saturated
 * turquoise that deepens with depth, with a fresnel glow. Soft aerated white
 * patches ride the crests and the submerged flanks — never the crown, which
 * stays clean (no speckle). Smaller bergs float with the water level, snow
 * falls, and the camera orbits. Hide the controls with the viewer's C key.
 */
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { createRuntime } from '../_lib/runtime.js'

const rt = createRuntime()
const params = rt.params({
  cell: { value: 0.55, min: 0.2, max: 1.4, step: 0.01, scale: 'log', label: 'Scallop size' },
  depth: { value: 0.5, min: 0, max: 1, step: 0.01, label: 'Scallop depth' },
  glow: { value: 1, min: 0, max: 2, step: 0.01, label: 'Glow' },
  water: { value: 0.15, min: -0.8, max: 1, step: 0.01, label: 'Waterline' },
  patches: { value: 0.6, min: 0, max: 1, step: 0.01, label: 'Aerated patches' },
  snow: { value: 0.5, min: 0, max: 1, step: 0.01, label: 'Snowfall' },
  orbit: { value: 0.6, min: 0, max: 4, step: 0.05, label: 'Auto-orbit' },
})
// Music → the ice: bass swells the glow, beats deepen the scallops.
rt.mapInput('audio.low', 'glow', 0.3)
rt.mapInput('audio.pulse', 'depth', 0.15)

const CAPTURE = new URLSearchParams(location.search).get('capture') === '1'
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: CAPTURE })
renderer.setPixelRatio(rt.pixelRatio)
document.body.appendChild(renderer.domElement)

const scene = new THREE.Scene()
const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 1200)
camera.position.set(5.2, 2.0, 6.6)

const controls = new OrbitControls(camera, renderer.domElement)
controls.enableDamping = true
controls.enablePan = false
controls.target.set(0, 0.1, 0)
controls.minDistance = 3
controls.maxDistance = 32
controls.maxPolarAngle = 1.5 // stay above the surface
controls.autoRotate = true

const SUN = new THREE.Vector3(0.6, 0.36, 0.5).normalize()
const FOG = 'vec3(0.74, 0.85, 0.93)'

// ---------------------------------------------------------------- shared GLSL
const SKY = /* glsl */ `
vec3 skyCol(vec3 d, vec3 sun) {
  float h = clamp(d.y, 0.0, 1.0);
  vec3 c = mix(${FOG}, vec3(0.24, 0.46, 0.72), pow(h, 0.55));
  float s = max(dot(d, sun), 0.0);
  c += vec3(1.0, 0.93, 0.78) * (pow(s, 600.0) * 1.5 + pow(s, 12.0) * 0.18);
  return c;
}`

const COMMON = /* glsl */ `
uniform vec3 uSeed;
uniform vec3 uShape;   // berg radii in object space
uniform float uCell;   // scallop cell size (object units)
uniform float uA;      // scallop depth factor
vec3 hash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}
float hash13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float vnoise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash13(i), hash13(i + vec3(1,0,0)), f.x), mix(hash13(i + vec3(0,1,0)), hash13(i + vec3(1,1,0)), f.x), f.y),
    mix(mix(hash13(i + vec3(0,0,1)), hash13(i + vec3(1,0,1)), f.x), mix(hash13(i + vec3(0,1,1)), hash13(i + vec3(1,1,1)), f.x), f.y),
    f.z);
}
float fbm(vec3 p) {
  float a = 0.5, s = 0.0;
  for (int i = 0; i < 4; i++) { s += a * vnoise(p); p = p * 2.03 + 17.1; a *= 0.5; }
  return s;
}
// vec4(F1, q - nearestFeature) in cell units
vec4 worley(vec3 q) {
  vec3 c = floor(q), f = fract(q);
  float best = 9.0; vec3 bd = vec3(0.0);
  for (int z = -1; z <= 1; z++)
  for (int y = -1; y <= 1; y++)
  for (int x = -1; x <= 1; x++) {
    vec3 g = vec3(float(x), float(y), float(z));
    vec3 d = g + (0.075 + 0.85 * hash33(c + g)) - f;
    float dd = dot(d, d);
    if (dd < best) { best = dd; bd = d; }
  }
  return vec4(sqrt(best), -bd);
}
// Irregular, flat-crowned berg body from a unit direction.
vec3 baseP(vec3 d) {
  float r = 0.72 + 0.55 * fbm(d * 1.3 + uSeed) + 0.18 * fbm(d * 3.1 + uSeed * 1.7);
  vec3 p = d * r * uShape;
  if (p.y > 0.0) p.y = 1.15 * tanh(p.y / 1.15);
  return p;
}`

const BERG_VERT = /* glsl */ `
${COMMON}
varying vec3 vBase;
varying vec3 vN0;
varying vec3 vWorld;
void main() {
  vec3 d = normalize(position);
  vec3 P = baseP(d);
  vec3 up = abs(d.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
  vec3 t1 = normalize(cross(up, d));
  vec3 t2 = cross(d, t1);
  float e = 0.01;
  vec3 n0 = normalize(cross(baseP(normalize(d + t1 * e)) - baseP(normalize(d - t1 * e)),
                            baseP(normalize(d + t2 * e)) - baseP(normalize(d - t2 * e))));
  if (dot(n0, d) < 0.0) n0 = -n0;
  // inverted Voronoi: F1^2 is a bowl, lowest at each cell centre, sharp crest at the borders
  vec4 w = worley(P / uCell);
  float h = uA * uCell * (w.x * w.x - 0.35);
  vBase = P;
  vN0 = n0;
  vec4 wp = modelMatrix * vec4(P + n0 * h, 1.0);
  vWorld = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`

const BERG_FRAG = /* glsl */ `
${COMMON}
${SKY}
uniform float uWater, uGlow, uTop, uPatch;
uniform vec3 uSun;
uniform mat3 uModelRot;
varying vec3 vBase;
varying vec3 vN0;
varying vec3 vWorld;
void main() {
  vec3 n0 = normalize(vN0);
  vec4 w = worley(vBase / uCell);
  vec3 grad = 2.0 * uA * w.yzw;            // exact gradient of the bowl height
  vec3 no = normalize(n0 - (grad - n0 * dot(n0, grad)));
  vec3 N = normalize(uModelRot * no);
  vec3 V = normalize(cameraPosition - vWorld);
  float ndv = max(dot(N, V), 0.0);
  float ndl = dot(N, uSun);
  float wrap = ndl * 0.5 + 0.5;

  float rel = vWorld.y - uWater;
  float under = 1.0 - smoothstep(-0.03, 0.03, rel);
  float depthB = max(-rel, 0.0);
  float hRel = clamp(rel / max(uTop - uWater, 0.3), 0.0, 1.0);
  float crown = smoothstep(0.4, 0.75, hRel);           // clean snow cap, no speckle
  float ridge = smoothstep(0.3, 0.85, w.x);            // crest vs bowl

  // soft, large aerated patches: low frequency, thresholded wide, never on the crown
  float pn = fbm(vBase * 0.8 + uSeed * 3.0);
  float aer = smoothstep(0.5, 0.68, pn) * (0.55 + 0.45 * ridge) * (1.0 - crown) * uPatch;

  // above the waterline: white snow-ice, bluer in the shade and in the bowls
  vec3 above = mix(vec3(0.55, 0.72, 0.90), vec3(0.98, 0.99, 1.0), smoothstep(-0.25, 0.8, ndl));
  above = mix(above, mix(vec3(0.62, 0.86, 0.96), vec3(0.88, 0.97, 1.0), wrap), (1.0 - ridge) * 0.35 * (1.0 - crown));
  float snowCap = smoothstep(0.55, 0.9, N.y) + crown * 0.6;
  above = mix(above, vec3(1.0), clamp(snowCap, 0.0, 1.0) * 0.75);
  above = mix(above, vec3(0.97, 0.99, 1.0), aer * 0.5);
  above += vec3(1.0, 0.95, 0.85) * pow(max(dot(reflect(-uSun, N), V), 0.0), 40.0) * 0.12;

  // below: saturated turquoise, deeper with depth, glowing at the rim
  float dk = 1.0 - exp(-depthB * 0.5);
  vec3 base = mix(vec3(0.08, 0.92, 0.88), vec3(0.0, 0.36, 0.62), dk);
  base = mix(base * vec3(0.8, 0.95, 1.05), base * 1.12 + 0.03, ridge); // bowls richer, crests paler
  vec3 sub = base * (0.55 + 0.45 * wrap);
  float rim = pow(1.0 - ndv, 2.2);
  sub += vec3(0.25, 1.0, 0.95) * rim * uGlow * 0.9;
  sub += base * uGlow * 0.25;
  sub = mix(sub, vec3(0.88, 1.0, 1.0), aer * 0.6);

  vec3 col = mix(above, sub, under);
  float band = exp(-pow(rel / 0.06, 2.0));             // wet lip at the waterline
  col = mix(col, vec3(0.92, 1.0, 1.0), band * 0.45);

  float dist = length(cameraPosition - vWorld);
  col = mix(col, ${FOG}, 1.0 - exp(-pow(dist * 0.035, 2.0)));
  gl_FragColor = vec4(col, 1.0);
}`

// ---------------------------------------------------------------- bergs
const shared = {
  uWater: { value: params.water },
  uGlow: { value: params.glow },
  uPatch: { value: params.patches },
  uA: { value: 0 },
  uSun: { value: SUN },
}
const rotM4 = new THREE.Matrix4()
const bergs = []

function makeBerg({ scale, floating, x, z, shape, w }) {
  const geo = new THREE.SphereGeometry(1, w, Math.round(w * 0.75))
  const mat = new THREE.ShaderMaterial({
    vertexShader: BERG_VERT,
    fragmentShader: BERG_FRAG,
    uniforms: {
      ...shared,
      uSeed: { value: new THREE.Vector3(rt.random(0, 40), rt.random(0, 40), rt.random(0, 40)) },
      uShape: { value: new THREE.Vector3(...shape) },
      uCell: { value: 0.55 },
      uTop: { value: 1 },
      uModelRot: { value: new THREE.Matrix3() },
    },
  })
  const mesh = new THREE.Mesh(geo, mat)
  mesh.frustumCulled = false
  mesh.scale.setScalar(scale)
  mesh.position.set(x, 0, z)
  mesh.rotation.y = rt.random(0, Math.PI * 2)
  scene.add(mesh)
  const b = { mesh, mat, scale, floating, yaw: mesh.rotation.y, k: rt.random(0, 6.28), radius: scale * Math.max(shape[0], shape[2]) * 0.95 }
  bergs.push(b)
  return b
}

const segs = Math.round(160 + 160 * Math.min(Math.max(rt.detail, 0), 1))
makeBerg({ scale: 1, floating: false, x: 0, z: 0, shape: [2.0, 1.55, 1.7], w: segs })

// smaller bergs that ride the water level; rejection-sample positions so none overlap
for (let tries = 0; bergs.length < 8 && tries < 200; tries++) {
  const scale = rt.random(0.2, 0.5)
  const ang = rt.random(0, Math.PI * 2)
  const rad = rt.random(6, 17)
  const x = Math.cos(ang) * rad
  const z = Math.sin(ang) * rad
  const r = scale * 2.2
  if (bergs.some((o) => Math.hypot(o.mesh.position.x - x, o.mesh.position.z - z) < o.radius + r + 1.2)) continue
  makeBerg({
    scale, floating: true, x, z, w: Math.round(segs * 0.5),
    shape: [rt.random(1.5, 2.2), rt.random(1.2, 1.7), rt.random(1.4, 2.1)],
  })
}

// ---------------------------------------------------------------- sky, water, snow
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(600, 32, 16),
  new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    uniforms: { uSun: { value: SUN } },
    vertexShader: `varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0); }`,
    fragmentShader: `${SKY} uniform vec3 uSun; varying vec3 vDir; void main(){ gl_FragColor = vec4(skyCol(normalize(vDir), uSun), 1.0); }`,
  }),
)
sky.frustumCulled = false
sky.renderOrder = -10
scene.add(sky)

const bergUniform = Array.from({ length: 8 }, () => new THREE.Vector4())
const waterMat = new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: false,
  uniforms: { uTime: { value: 0 }, uSun: { value: SUN }, uGlow: shared.uGlow, uBergs: { value: bergUniform } },
  vertexShader: `varying vec3 vW; void main(){ vec4 wp = modelMatrix * vec4(position, 1.0); vW = wp.xyz; gl_Position = projectionMatrix * viewMatrix * wp; }`,
  fragmentShader: /* glsl */ `
${SKY}
uniform float uTime, uGlow;
uniform vec3 uSun;
uniform vec4 uBergs[8];
varying vec3 vW;
void main() {
  vec3 V = cameraPosition - vW;
  float dist = length(V);
  V /= dist;
  vec2 p = vW.xz, g = vec2(0.0);
  for (int i = 0; i < 5; i++) {
    float fi = float(i);
    vec2 k = vec2(cos(fi * 1.9 + 0.4), sin(fi * 1.9 + 0.4));
    float f = 0.9 + fi * 0.75;
    g += 0.035 / (0.6 + fi * 0.5) * f * k * cos(dot(p, k * f) + uTime * (0.7 + fi * 0.25));
  }
  g *= exp(-dist * 0.03);
  vec3 n = normalize(vec3(-g.x, 1.0, -g.y));
  vec3 R = reflect(-V, n);
  R.y = abs(R.y);
  float F = 0.03 + 0.97 * pow(1.0 - max(dot(n, V), 0.0), 5.0);
  vec3 body = mix(vec3(0.02, 0.2, 0.34), vec3(0.03, 0.3, 0.42), 0.5 + 0.5 * sin(p.x * 0.07 + p.y * 0.05));
  float near = 0.0;
  for (int i = 0; i < 8; i++) {
    vec4 b = uBergs[i];
    float d = length(p - b.xz) - b.w;
    near += exp(-max(d, 0.0) / (0.45 * b.w + 0.25)) * b.y;
  }
  body += vec3(0.05, 0.85, 0.85) * min(near, 1.0) * 0.4 * uGlow;
  vec3 col = mix(body, skyCol(R, uSun), F);
  float fog = 1.0 - exp(-pow(dist * 0.035, 2.0));
  col = mix(col, ${FOG}, fog);
  gl_FragColor = vec4(col, clamp(0.42 + 0.5 * F + fog * 0.4, 0.0, 1.0));
}`,
})
const water = new THREE.Mesh(new THREE.CircleGeometry(500, 96).rotateX(-Math.PI / 2), waterMat)
water.renderOrder = 2
water.frustumCulled = false
scene.add(water)

const SNOW_MAX = Math.round(6000 * Math.max(rt.detail, 0.3))
const snowPos = new Float32Array(SNOW_MAX * 3)
for (let i = 0; i < snowPos.length; i++) snowPos[i] = rt.random(0, 1)
const snowGeo = new THREE.BufferGeometry()
snowGeo.setAttribute('position', new THREE.BufferAttribute(snowPos, 3))
const snowMat = new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: false,
  uniforms: { uFall: { value: 0 }, uPR: { value: rt.pixelRatio } },
  vertexShader: /* glsl */ `
uniform float uFall, uPR;
void main() {
  vec3 r = position;
  float H = 14.0;
  float spd = 0.6 + 0.8 * fract(r.x * 7.3 + r.z * 3.1);
  vec3 p = vec3((r.x - 0.5) * 40.0, mod(r.y * H - uFall * spd, H) - 1.0, (r.z - 0.5) * 40.0);
  p.x += sin(uFall * 0.6 + r.z * 40.0) * 0.5;
  p.z += cos(uFall * 0.5 + r.x * 40.0) * 0.4;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = clamp((0.5 + fract(r.z * 11.7)) * 0.06 * uPR * 900.0 / -mv.z, 1.5, 12.0 * uPR);
}`,
  fragmentShader: `void main(){ float d = length(gl_PointCoord - 0.5); gl_FragColor = vec4(1.0, 1.0, 1.0, smoothstep(0.5, 0.15, d) * 0.9); }`,
})
const snow = new THREE.Points(snowGeo, snowMat)
snow.frustumCulled = false
snow.renderOrder = 3
scene.add(snow)

// ---------------------------------------------------------------- loop
function resize() {
  renderer.setSize(window.innerWidth, window.innerHeight)
  camera.aspect = window.innerWidth / window.innerHeight
  camera.updateProjectionMatrix()
}
window.addEventListener('resize', resize)
resize()

renderer.setAnimationLoop((now) => {
  rt.tick(now)
  const T = rt.phase('time', 1)
  const wl = params.water
  shared.uWater.value = wl
  shared.uGlow.value = params.glow
  shared.uPatch.value = params.patches
  shared.uA.value = 1.2 * params.depth
  waterMat.uniforms.uTime.value = T
  snowMat.uniforms.uFall.value = rt.phase('snow', 1)
  snowGeo.setDrawRange(0, Math.floor(SNOW_MAX * params.snow))
  water.position.y = wl
  controls.autoRotateSpeed = params.orbit

  bergs.forEach((b, i) => {
    const m = b.mesh
    const bob = Math.sin(T * 0.8 + b.k) * 0.03 * b.scale
    m.position.y = b.floating ? wl - 0.2 * b.scale + bob : 0
    m.rotation.z = Math.sin(T * 0.45 + b.k) * 0.025
    m.rotation.x = Math.cos(T * 0.37 + b.k * 1.3) * 0.02
    m.rotation.y = b.yaw + T * 0.01 * (i % 2 ? 1 : -1)
    rotM4.makeRotationFromQuaternion(m.quaternion)
    const u = b.mat.uniforms
    u.uModelRot.value.setFromMatrix4(rotM4)
    // similar world-size scallops on every berg, a bit finer on the small ones
    u.uCell.value = params.cell / Math.sqrt(b.scale)
    u.uTop.value = m.position.y + b.scale * 1.05
    bergUniform[i].set(m.position.x, b.floating ? 0.6 : 1.0, m.position.z, b.radius)
  })

  controls.update()
  renderer.render(scene, camera)
})
