import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';

import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MODELS, TRAFFIC, prepare } from './models.js';
import { createEffects } from './fx.js';
import { buildPlaces, weather } from './world.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
const $ = id => document.getElementById(id);
const clamp = THREE.MathUtils.clamp, lerp = THREE.MathUtils.lerp;
const rand = (a, b) => a + Math.random() * (b - a);
const LANES = [-5.6, -1.9, 1.9, 5.6];

/* ===== RENDERER AND ENVIRONMENT ===== */
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
document.body.prepend(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b0a1c);
scene.fog = new THREE.FogExp2(0x150f2e, 0.0042);
const camera = new THREE.PerspectiveCamera(65, innerWidth / innerHeight, 0.1, 600);

// Procedural night sky with light strips, prefiltered for PBR reflections
const envScene = new THREE.Scene();
envScene.background = new THREE.Color(0x1b2740);
for (let i = 0; i < 14; i++) {
  const lamp = new THREE.Mesh(new THREE.BoxGeometry(1, 0.4, 5),
    new THREE.MeshBasicMaterial({ color: new THREE.Color([0xffb060, 0x20e0ff, 0xff2fa8][i % 3]).multiplyScalar(6) }));
  lamp.position.set(i % 2 ? 12 : -12, rand(3, 10), rand(-30, 30));
  envScene.add(lamp);
}
for (const x of [-7, 0, 7]) {
  const soft = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.1, 30), new THREE.MeshBasicMaterial({ color: new THREE.Color(0xdfe8ff).multiplyScalar(2.5) }));
  soft.position.set(x, 9, 0); envScene.add(soft);
}
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(envScene, 0.04).texture;
scene.add(new THREE.HemisphereLight(0x8fa8d8, 0x20160e, 0.55));
const moon = new THREE.DirectionalLight(0xbcd0ff, 0.35);
moon.position.set(-5, 14, 4); moon.intensity = 0.8;
moon.castShadow = true; moon.shadow.mapSize.set(2048, 2048); moon.shadow.bias = -0.0004; moon.shadow.normalBias = 0.03;
Object.assign(moon.shadow.camera, { left: -16, right: 16, top: 22, bottom: -22, near: 1, far: 60 }); moon.shadow.camera.updateProjectionMatrix();
renderer.shadowMap.enabled = true; renderer.shadowMap.autoUpdate = false; // drawn once a frame, not once per render pass
scene.add(moon.target);
scene.add(moon);

let composer = null, bloomPass = null, finalPass = null;
try {
  composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  bloomPass = new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.45, 0.5, 1.0);
  const highPass = bloomPass.materialHighPassFilter; // count the brightest channel, so saturated neon qualifies
  highPass.fragmentShader = highPass.fragmentShader.replace('dot( texel.xyz, luma )', 'max( texel.r, max( texel.g, texel.b ) )');
  composer.addPass(bloomPass);
  finalPass = new ShaderPass({
    uniforms: { tDiffuse: { value: null }, uOn: { value: 1 }, exposure: { value: 1 }, teal: { value: 0.5 }, warm: { value: 0.5 }, contrast: { value: 1.08 }, vignette: { value: 0.35 }, grain: { value: 0.025 }, time: { value: 0 } },
    vertexShader: 'varying vec2 v; void main() { v = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform sampler2D tDiffuse; uniform float uOn, exposure, teal, warm, contrast, vignette, grain, time; varying vec2 v;
      vec3 aces(vec3 x) { // fitted ACES, linear HDR in, linear display out
        x = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777) * x;
        x = (x * (x + 0.0245786) - 0.000090537) / (x * (0.983729 * x + 0.432951) + 0.238081);
        return clamp(mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602) * x, 0.0, 1.0); }
      void main() {
        vec3 c = aces(texture2D(tDiffuse, v).rgb * (uOn > 0.5 ? exposure : 1.0) / 0.6);
        c = mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
        if (uOn > 0.5) {
          float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
          c += vec3(-0.03, 0.025, 0.04) * teal * (1.0 - smoothstep(0.0, 0.55, l));
          c += vec3(0.07, 0.022, -0.045) * warm * smoothstep(0.45, 1.0, l);
          c = (c - 0.5) * contrast + 0.5;
          c *= 1.0 - vignette * smoothstep(0.35, 0.95, length(v - 0.5) * 1.4);
          c += (fract(sin(dot(gl_FragCoord.xy + time, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) * grain;
        }
        gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
      }` });
  composer.addPass(finalPass);
} catch (err) { console.warn('Post-processing unavailable', err); composer = null; }
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  composer?.setSize(innerWidth, innerHeight);
  reflectTarget.setSize(innerWidth >> 1, innerHeight >> 1);
});

/* ===== HIGHWAY ===== */
function canvasTexture(draw) {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  draw(c.getContext('2d'));
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(1, 50);
  t.anisotropy = 8;
  return t;
}
function noiseNormal(strength, repeatX, repeatY) {
  const N = 256, h = Float32Array.from({ length: N * N }, Math.random);
  const at = (x, y) => h[((y + N) % N) * N + ((x + N) % N)];
  const soft = (x, y) => (at(x, y) * 2 + at(x + 1, y) + at(x, y + 1) + at(x - 1, y) + at(x, y - 1)) / 6;
  const c = document.createElement('canvas'); c.width = c.height = N;
  const g = c.getContext('2d'), img = g.createImageData(N, N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const nx = (soft(x - 1, y) - soft(x + 1, y)) * strength, ny = (soft(x, y + 1) - soft(x, y - 1)) * strength, l = Math.hypot(nx, ny, 1), i = (y * N + x) * 4;
    img.data[i] = (nx / l + 1) * 127.5; img.data[i + 1] = (ny / l + 1) * 127.5; img.data[i + 2] = (1 / l + 1) * 127.5; img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(repeatX, repeatY); t.anisotropy = 8;
  return t;
}
const asphaltNormal = noiseNormal(3, 4, 150), flakes = noiseNormal(1.2, 3, 3);
const roadMap = canvasTexture(g => {
  g.fillStyle = '#25272b'; g.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 6000; i++) { g.fillStyle = Math.random() < 0.5 ? '#1b1d20' : '#33363b'; g.fillRect(rand(0, 512), rand(0, 512), 2, 2); }
  const px = x => (x / 16.8 + 0.5) * 512;
  g.fillStyle = '#d8dde0';
  [-3.75, 0, 3.75].forEach(x => g.fillRect(px(x) - 2, 0, 4, 220));
  [-7.7, 7.7].forEach(x => g.fillRect(px(x) - 3, 0, 6, 512));
  g.fillStyle = 'rgba(37,39,43,.8)'; // chips worn out of the lane paint
  for (let i = 0; i < 700; i++) g.fillRect(px([-7.7, -3.75, 0, 3.75, 7.7][i % 5]) + rand(-4, 3), rand(0, 512), rand(1, 4), rand(1, 7));
  g.fillStyle = 'rgba(5,5,7,.16)'; // tyre tracks and a couple of skid marks
  for (const lane of LANES) for (const off of [-0.8, 0.8]) g.fillRect(px(lane + off) - 5, 0, 10, 512);
  g.strokeStyle = 'rgba(3,3,4,.4)'; g.lineWidth = 5;
  for (const x of [px(1.2), px(-4.6)]) { g.beginPath(); g.moveTo(x, 90); g.quadraticCurveTo(x + 4, 230, x + 30, 330); g.stroke(); }
  g.strokeStyle = 'rgba(8,8,10,.55)'; g.lineWidth = 1.2; // cracks
  for (let i = 0; i < 14; i++) { let x = rand(30, 480), y = rand(20, 440); g.beginPath(); g.moveTo(x, y); for (let k = 0; k < 7; k++) { x += rand(-9, 9); y += rand(2, 13); g.lineTo(x, y); } g.stroke(); }
});
const roughMap = canvasTexture(g => {
  g.fillStyle = '#ccc'; g.fillRect(0, 0, 512, 512);
  g.fillStyle = 'rgba(0,0,0,.35)';
  for (let i = 0; i < 60; i++) { g.beginPath(); g.ellipse(rand(40, 470), rand(60, 450), rand(8, 35), rand(15, 60), 0, 0, 7); g.fill(); }
});
const roadMat = new THREE.MeshStandardMaterial({ map: roadMap, roughness: 0.55, metalness: 0.25, normalMap: asphaltNormal, normalScale: new THREE.Vector2(0.7, 0.7) });
const road = new THREE.Mesh(new THREE.PlaneGeometry(16.8, 600), roadMat);
road.rotation.x = -Math.PI / 2;
road.position.z = -250;
scene.add(road);
// Planar reflection: the scene is drawn from a camera mirrored below the road, then sampled by the road shader
const reflectTarget = new THREE.WebGLRenderTarget(innerWidth >> 1, innerHeight >> 1, { type: THREE.HalfFloatType });
const mirrorCamera = new THREE.PerspectiveCamera(), waters = [];
const wetUniforms = { tReflect: { value: reflectTarget.texture }, reflectMatrix: { value: new THREE.Matrix4() }, uWet: { value: 0.5 }, uOn: { value: 1 }, uScroll: { value: 0 } };
roadMat.onBeforeCompile = shader => {
  Object.assign(shader.uniforms, wetUniforms);
  shader.vertexShader = 'uniform mat4 reflectMatrix; varying vec4 vReflect; varying vec3 vRoad;\n' + shader.vertexShader.replace('#include <project_vertex>',
    '#include <project_vertex>\n vec4 wp = modelMatrix * vec4(transformed, 1.0); vRoad = wp.xyz; vReflect = reflectMatrix * wp;');
  shader.fragmentShader = `uniform sampler2D tReflect; uniform float uWet, uOn, uScroll; varying vec4 vReflect; varying vec3 vRoad;
    float hash(vec2 p) { p = mod(p, 512.0); return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    float vnoise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y); }
  ` + shader.fragmentShader.replace('#include <opaque_fragment>', `
    vec2 q = vec2(vRoad.x * 0.6, vRoad.z * 0.35 - uScroll);
    float n = vnoise(q) * 0.7 + vnoise(q * 2.0) * 0.3;
    float puddle = smoothstep(0.74 - 0.3 * uWet, 0.8 - 0.3 * uWet, n);
    vec2 ruv = vReflect.xy / vReflect.w;
    float grain = fract(sin(dot(gl_FragCoord.xy, vec2(41.3, 289.1))) * 45758.5) - 0.5;
    ruv.x += grain * 0.006 * (1.0 - puddle);
    vec2 blur = mix(vec2(0.0035, 0.022), vec2(0.0003, 0.0006), puddle); // much longer vertically than sideways
    vec3 refl = vec3(0.0); float total = 0.0;
    for (int i = -6; i <= 6; i++) for (int j = -1; j <= 1; j++) {
      float fi = float(i) + grain, w = exp(-fi * fi / 14.0) * (j == 0 ? 2.0 : 1.0);
      refl += min(texture2D(tReflect, ruv + vec2(float(j), fi) * blur).rgb, vec3(6.0)) * w; total += w;
    }
    float fresnel = 0.05 + 0.95 * pow(1.0 - clamp(normalize(cameraPosition - vRoad).y, 0.0, 1.0), 4.0);
    float strength = uOn * smoothstep(0.0, 0.15, uWet) * mix(0.75, 1.8, puddle);
    outgoingLight = outgoingLight * (1.0 - 0.55 * puddle * uWet) + refl / total * min(1.0, fresnel * strength);
    outgoingLight *= 0.86 + 0.28 * vnoise(q + 37.0);
    #include <opaque_fragment>`);
};
const forwardDir = new THREE.Vector3(), upDir = new THREE.Vector3();
function renderReflection() {
  camera.updateMatrixWorld();
  camera.getWorldDirection(forwardDir); upDir.set(0, 1, 0).applyQuaternion(camera.quaternion);
  forwardDir.y *= -1; upDir.y *= -1;
  mirrorCamera.position.set(camera.position.x, -camera.position.y, camera.position.z);
  mirrorCamera.up.copy(upDir); mirrorCamera.lookAt(forwardDir.add(mirrorCamera.position));
  mirrorCamera.updateMatrixWorld(); mirrorCamera.projectionMatrix.copy(camera.projectionMatrix);
  wetUniforms.reflectMatrix.value.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
    .multiply(mirrorCamera.projectionMatrix).multiply(mirrorCamera.matrixWorldInverse);
  road.visible = false; waters.forEach(w => { w.visible = false; }); // water would block the view from below
  renderer.setRenderTarget(reflectTarget); renderer.clear(); renderer.render(scene, mirrorCamera); renderer.setRenderTarget(null);
  road.visible = true; waters.forEach(w => { w.visible = true; });
}
const railMat = new THREE.MeshStandardMaterial({ color: 0x8c949e, metalness: 0.9, roughness: 0.35 });
for (const x of [-8.5, 8.5]) {
  const rail = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.35, 600), railMat);
  rail.position.set(x, 0.95, -250); rail.scale.set(0.6, 0.25, 1);
  scene.add(rail);
}
const box = new THREE.BoxGeometry(1, 1, 1);
const concrete = new THREE.MeshStandardMaterial({ color: 0x8d8a86, roughness: 0.82, normalMap: noiseNormal(2.5, 0.6, 0.6) });
weather(concrete, 0.2, 0.6, 0.5);
const jersey = new THREE.ExtrudeGeometry(new THREE.Shape([[-0.32, 0], [0.32, 0], [0.24, 0.18], [0.1, 0.34], [0.08, 0.72], [-0.08, 0.72], [-0.1, 0.34], [-0.24, 0.18]].map(p => new THREE.Vector2(...p))), { depth: 600, bevelEnabled: false });
for (const x of [-8.5, 8.5]) { const b = new THREE.Mesh(jersey, concrete); b.position.set(x, 0, -550); scene.add(b); }
const lampMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffb060).multiplyScalar(4) });
const coneGeo = new THREE.ConeGeometry(2.6, 7.2, 48, 1, true);
const coneMat = new THREE.ShaderMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
  vertexShader: 'varying vec2 u; varying vec3 n, e; void main(){u=uv; n=normalMatrix*normal; vec4 p=modelViewMatrix*vec4(position,1.); e=-p.xyz; gl_Position=projectionMatrix*p;}',
  fragmentShader: 'varying vec2 u; varying vec3 n, e; void main(){ float edge=pow(abs(dot(normalize(n),normalize(e))),3.); float a=edge*u.y*u.y*smoothstep(0.,.35,u.y)*.22; gl_FragColor=vec4(1.,.66,.32,a); }' });
const glowCanvas = document.createElement('canvas'); glowCanvas.width = glowCanvas.height = 128;
{ const g = glowCanvas.getContext('2d'), f = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  f.addColorStop(0, '#fff'); f.addColorStop(1, '#0000'); g.fillStyle = f; g.fillRect(0, 0, 128, 128); }
const glowTex = new THREE.CanvasTexture(glowCanvas);
function glow(color, w, h, opacity) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: glowTex, color, opacity, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
  m.rotation.x = -Math.PI / 2; m.position.y = 0.025; return m;
}
const poles = Array.from({ length: 24 }, (_, i) => {
  const side = i % 2 ? 1 : -1, g = new THREE.Group();
  const post = new THREE.Mesh(box, railMat); post.scale.set(0.15, 7.4, 0.15); post.position.set(side * 9.2, 3.7, 0);
  const arm = new THREE.Mesh(box, railMat); arm.scale.set(2.6, 0.12, 0.12); arm.position.set(side * 8, 7.4, 0);
  const head = new THREE.Mesh(box, lampMat); head.scale.set(0.8, 0.12, 0.35); head.position.set(side * 6.8, 7.3, 0);
  const cone = new THREE.Mesh(coneGeo, coneMat); cone.position.set(side * 6.8, 3.7, 0);
  g.add(post, arm, head, cone);
  g.position.z = 20 - i * 16;
  scene.add(g);
  return g;
});

const bakedLight = canvasTexture(g => {
  g.fillStyle = '#000'; g.fillRect(0, 0, 512, 512);
  for (const [u, t] of [[0.845, 0.4375], [0.155, 0.9375]]) for (const wrap of [-512, 0, 512]) {
    g.save(); g.translate(u * 512, (1 - t) * 512 + wrap); g.scale(1, 0.75);
    const f = g.createRadialGradient(0, 0, 0, 0, 0, 130); f.addColorStop(0, '#8a521f'); f.addColorStop(1, 'rgba(0,0,0,0)');
    g.globalCompositeOperation = 'lighter'; g.fillStyle = f; g.fillRect(-130, -130, 260, 260); g.restore();
  }
});
bakedLight.repeat.set(1, 600 / 32);
roadMat.emissive.set(0xffffff); roadMat.emissiveMap = bakedLight; roadMat.emissiveIntensity = 0.55;
let lampDistance = 0;

/* ===== MIAMI SCENERY ===== */
const sky = new THREE.Mesh(new THREE.SphereGeometry(500, 32, 24), new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false,
  vertexShader: 'varying vec3 d; void main(){d=normalize(position); gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
  fragmentShader: `varying vec3 d; void main(){ float h=max(d.y,0.);
    vec3 c=mix(vec3(.2,.03,.14),vec3(.03,.012,.09),smoothstep(0.,.18,h)); c=mix(c,vec3(.003,.005,.025),smoothstep(.15,.6,h));
    float star=step(.997,fract(sin(dot(floor(d*260.),vec3(12.9,78.2,37.7)))*43758.5))*smoothstep(.15,.4,h);
    gl_FragColor=vec4(c+star*.7,1.); }` }));
scene.add(sky);
const scrollers = [], dummy = new THREE.Object3D();
function scroller(geo, mat, items, span, sway = 0) {
  const mesh = new THREE.InstancedMesh(geo, mat, items.length);
  mesh.frustumCulled = false; scene.add(mesh); scrollers.push({ mesh, items, span, sway });
}
const frustum = new THREE.Frustum(), viewProj = new THREE.Matrix4(), sphere = new THREE.Sphere();
let occluders = [];
function occlude() { // a tower fully covered by a nearer one on screen is skipped
  const seen = [];
  for (const t of [...occluders].sort((a, b) => b.z - a.z)) {
    const d = camera.position.z - t.z, u = (t.x - camera.position.x) / d, half = t.sx / 2 / d, top = (t.sy - 1 - camera.position.y) / d;
    t.hidden = d > 0 && seen.some(o => u - half > o.u - o.half && u + half < o.u + o.half && top < o.top);
    if (d > 10 && !t.hidden) seen.push({ u, half: half * 0.7, top });
  }
}
function scroll(travel, time) {
  frustum.setFromProjectionMatrix(viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  occlude();
  for (const { mesh, items, span, sway } of scrollers) {
    let n = 0;
    items.forEach((o, i) => {
      o.z += travel; if (o.z > 40) o.z -= span;
      sphere.center.set(o.x, 0, o.z); sphere.radius = Math.abs(o.y) + Math.max(o.sx || 1, o.sy || 1, o.sz || 1) + 4; // also covers reflections
      if ((o.tower || o).hidden || (!frustum.intersectsSphere(sphere) && Math.abs(o.z) > 90)) return;
      dummy.position.set(o.x, o.y, o.z); dummy.scale.set(o.sx || 1, o.sy || 1, o.sz || 1);
      dummy.rotation.set(0, 0, sway * Math.sin(time * 1.3 + i)); dummy.updateMatrix(); mesh.setMatrixAt(n++, dummy.matrix);
    });
    mesh.count = n; mesh.instanceMatrix.needsUpdate = true;
  }
}
const windows = canvasTexture(g => {
  g.fillStyle = '#0b0d1c'; g.fillRect(0, 0, 512, 512);
  for (let x = 8; x < 512; x += 32) for (let y = 8; y < 512; y += 24) if (Math.random() < 0.45) {
    g.fillStyle = ['#ffd89a', '#7fe8ff', '#ff86c8', '#8d93b8'][Math.floor(rand(0, 4))]; g.globalAlpha = Math.random() < 0.15 ? rand(0.85, 1) : rand(0.3, 0.65); g.fillRect(x, y, 18, 10); g.globalAlpha = 1;
  }
});
windows.repeat.set(1, 1);
const towers = Array.from({ length: 130 }, (_, i) => {
  const h = rand(18, 75);
  return { x: (i % 2 ? 1 : -1) * rand(45, 140), y: h / 2 - 1, z: rand(-520, 40), sx: rand(8, 18), sy: h, sz: rand(8, 18) };
});
const unit = new THREE.BoxGeometry(1, 1, 1);
occluders = towers;
const facade = new THREE.MeshStandardMaterial({ color: 0x000000, roughness: 1, envMapIntensity: 0, emissive: 0xffffff, emissiveMap: windows, emissiveIntensity: 2.2 });
scroller(new RoundedBoxGeometry(1, 1, 1, 3, 0.08), facade, towers.filter((_, i) => i % 3), 560);
scroller(new THREE.CylinderGeometry(0.5, 0.56, 1, 24), facade, towers.filter((_, i) => i % 3 === 0), 560);
[0x20e0ff, 0xff2fa8].forEach((c, k) => scroller(unit, new THREE.MeshBasicMaterial({ color: new THREE.Color(c).multiplyScalar(3) }),
  towers.filter((_, i) => i % 4 === k).map(t => ({ tower: t, x: t.x, y: t.sy - 0.5, z: t.z, sx: t.sx + 0.3, sy: 0.6, sz: t.sz + 0.3 })), 560));
const palms = Array.from({ length: 40 }, (_, i) => ({ x: (i % 2 ? 11 : -11), z: 30 - Math.floor(i / 2) * 22 }));
scroller(new THREE.CylinderGeometry(0.16, 0.3, 8, 8), new THREE.MeshStandardMaterial({ color: 0x8a7565, roughness: 0.9 }), palms.map(p => ({ ...p, y: 3.6 })), 440);
const fronds = Array.from({ length: 9 }, (_, i) => {
  const g = new THREE.PlaneGeometry(3.4, 0.8, 8, 1), p = g.attributes.position;
  for (let j = 0; j < p.count; j++) { const t = (p.getX(j) + 1.7) / 3.4; p.setXYZ(j, t * 3.4, t * 1.6 - t * t * 2.8, p.getY(j) * (1 - t)); }
  g.computeVertexNormals(); return g.rotateY(i * Math.PI * 2 / 9);
});
scroller(mergeGeometries(fronds), new THREE.MeshStandardMaterial({ color: 0x1f7a52, side: THREE.DoubleSide, emissive: 0x06281c }), palms.map(p => ({ ...p, y: 7.6 })), 440, 0.07);
const eyes = [];
for (let z = 30; z > -354; z -= 6) for (const x of [-7.7, -3.75, 0, 3.75, 7.7]) eyes.push({ x, y: 0.03, z, sx: 0.1, sy: 0.04, sz: 0.16 });
scroller(unit, new THREE.MeshBasicMaterial({ color: new THREE.Color(0x9fefff).multiplyScalar(1.6) }), eyes, 384);
const waterMat = new THREE.MeshStandardMaterial({ color: 0x07182b, metalness: 0.9, roughness: 0.18 });
for (const side of [-1, 1]) {
  const water = new THREE.Mesh(new THREE.PlaneGeometry(400, 1100), waterMat);
  water.rotation.x = -Math.PI / 2; water.position.set(side * 209, -0.6, -450); scene.add(water); waters.push(water);
}
const signTex = canvasTexture(g => {
  g.fillStyle = '#0a5c46'; g.fillRect(0, 0, 512, 512); g.fillStyle = '#fff'; g.textAlign = 'center';
  g.font = 'bold 76px sans-serif'; g.fillText('MacArthur Cswy', 256, 210); g.fillText('Miami Beach \u2191', 256, 350);
});
signTex.repeat.set(1, 1);
const gantries = [-140, -420].map(z => {
  const g = new THREE.Group(), steel = new THREE.MeshStandardMaterial({ color: 0x777f8a, metalness: 0.8, roughness: 0.4 });
  for (const x of [-9, 9, 0]) { const m = new THREE.Mesh(unit, steel); m.scale.set(x ? 0.3 : 18.3, x ? 7 : 0.3, 0.3); m.position.set(x, x ? 3.5 : 7, 0); g.add(m); }
  const sign = new THREE.Mesh(new THREE.PlaneGeometry(7, 2.2), new THREE.MeshBasicMaterial({ map: signTex }));
  sign.position.set(3.7, 6, 0.2); g.add(sign); g.position.z = z; scene.add(g); return g;
});

/* ===== NEON SIGNS ===== */
const NEON = [['OCEAN DRIVE', '#ff2fa8'], ['SOUTH BEACH', '#20e0ff'], ['CAFE CUBANO', '#ff9a20'], ['NIGHT SHIFT', '#a860ff'], ['SUNSET MOTEL', '#ff4a3d'], ['NEON TIDE', '#35ff9a']];
const boardMat = new THREE.MeshStandardMaterial({ color: 0x0a0a10, roughness: 0.6 });
const places = buildPlaces(NEON.map(n => n[1]));
const signMats = NEON.map(([text, color]) => {
  const c = document.createElement('canvas'); c.width = 512; c.height = 128;
  const g = c.getContext('2d'); g.font = 'bold 66px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.strokeStyle = color; g.lineWidth = 6; g.strokeRect(8, 8, 496, 112); g.fillStyle = color; g.fillText(text, 256, 68, 460);
  const map = new THREE.CanvasTexture(c); map.colorSpace = THREE.SRGBColorSpace; map.anisotropy = 8;
  return new THREE.MeshBasicMaterial({ map, color: new THREE.Color(1.8, 1.8, 1.8), transparent: true });
});
const signs = Array.from({ length: 24 }, (_, i) => {
  const side = i % 2 ? 1 : -1, g = new THREE.Group();
  const board = new THREE.Mesh(new THREE.PlaneGeometry(5.8, 1.6), boardMat); board.position.set(0, 4.3, -0.07);
  const face = new THREE.Mesh(new THREE.PlaneGeometry(5.6, 1.4), signMats[i % 6]); face.position.set(0, 4.3, 0);
  g.add(places[i % 6].clone(), board, face); g.position.set(side * 15, 0, 10 - i * 14); g.rotation.y = -side * 1.0; scene.add(g);
  return { g, side, color: new THREE.Color(NEON[i % 6][1]) };
});
const signLights = Array.from({ length: 9 }, () => { const l = new THREE.PointLight(0xffffff, 0, 26, 1.6); scene.add(l); return l; });
function updateSigns(travel) {
  for (const sign of signs) {
    sign.g.position.z += travel; if (sign.g.position.z > 26) sign.g.position.z -= 336;
    sign.distance = Math.abs(sign.g.position.z + 14);
  }
  const near = [...signs].sort((a, b) => a.distance - b.distance);
  signLights.forEach((light, i) => {
    const sign = near[i], fade = clamp((near[signLights.length].distance - sign.distance) / 20, 0, 1);
    light.color.copy(sign.color); light.intensity = 24 * fade; // fading avoids pops when lights change signs
    light.position.set(sign.side * 12.2, 4, sign.g.position.z + 1.5);
  });
}

for (const side of [-1, 1]) { // boardwalk the buildings stand on
  const deckSlab = new THREE.Mesh(new THREE.BoxGeometry(11, 0.4, 700), weather(new THREE.MeshStandardMaterial({ color: 0x3b3840, roughness: 0.9 }), 0.2, 0));
  deckSlab.position.set(side * 14.5, -0.45, -290); scene.add(deckSlab);
}

const tunnel = new THREE.Group(), shell = weather(new THREE.MeshStandardMaterial({ color: 0x4a4650, roughness: 0.9 }), 0.2, 0.4);
const strip = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xffa040).multiplyScalar(2.5) });
for (const [mat, w, h, d, x, y] of [[shell, 0.6, 6.4, 220, -9.6, 3.2], [shell, 0.6, 6.4, 220, 9.6, 3.2], [shell, 19.8, 0.5, 220, 0, 6.6], [strip, 0.08, 0.14, 220, -9.25, 4.6], [strip, 0.08, 0.14, 220, 9.25, 4.6]]) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat); m.position.set(x, y, 0); tunnel.add(m);
}
for (let z = -105; z <= 105; z += 15) { const m = new THREE.Mesh(new THREE.BoxGeometry(6, 0.08, 0.5), strip); m.position.set(0, 6.3, z); tunnel.add(m); }
tunnel.position.z = -700; scene.add(tunnel);

/* ===== CAR PREFABS ===== */
// Smooth loft: stations are [z, halfWidth, bottom, top], joined by splines with rounded cross-sections
function loft(stations, power, arches, roof, L = 56, N = 36) {
  const size = new THREE.CatmullRomCurve3(stations.map(p => new THREE.Vector3(p[1], p[2], p[3])));
  const along = new THREE.CatmullRomCurve3(stations.map(p => new THREE.Vector3(p[0], 0, 0)));
  const pos = [], uv = [], main = [], top = [], v = new THREE.Vector3();
  const round = c => Math.sign(c) * Math.abs(c) ** (2 / power);
  for (let i = 0; i <= L; i++) {
    const t = i / L, z = along.getPoint(t).x; size.getPoint(t, v);
    for (let j = 0; j < N; j++) {
      const a = j / N * Math.PI * 2, side = Math.abs(Math.cos(a));
      let x = v.x * round(Math.cos(a)) * (1 - 0.14 * Math.max(0, Math.sin(a)) ** 2);
      let y = (v.y + v.z) / 2 + (v.z - v.y) / 2 * round(Math.sin(a));
      if (arches) for (const axle of [-1.35, 1.35]) {
        const d = Math.abs(z - axle);
        if (d < 0.43 && side > 0.7) y = Math.max(y, 0.34 + Math.sqrt(0.43 ** 2 - d * d));
        x *= 1 + 0.045 * Math.exp(-((z - axle) ** 2) * 5);
      }
      pos.push(x, y, z); uv.push(j / N * 4, t * 4);
    }
  }
  for (let i = 0; i < L; i++) for (let j = 0; j < N; j++) {
    const p = i * N + j, q = i * N + (j + 1) % N, list = roof && i > L * 0.34 && i < L * 0.7 && Math.sin((j + 0.5) / N * Math.PI * 2) > 0.8 ? top : main;
    list.push(p, q, p + N, q, q + N, p + N);
  }
  for (const [i, k] of [[0, 0], [L, stations.length - 1]]) {
    const c = pos.length / 3, st = stations[k];
    pos.push(0, (st[2] + st[3]) / 2, st[0]); uv.push(0, 0);
    for (let j = 0; j < N; j++) { const p = i * N + j, q = i * N + (j + 1) % N; main.push(c, i ? p : q, i ? q : p); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(main.concat(top));
  g.addGroup(0, main.length, 0); g.addGroup(main.length, top.length, 1);
  g.computeVertexNormals();
  return g;
}
// hood and deck raise or lower the ends, roof sets cabin height, shift moves the cabin back
const bodyGeo = (hood = 0, deck = 0) => loft([[-2.34, 0.4, 0.36, 0.52], [-2.22, 0.78, 0.23, 0.63 + hood], [-1.85, 0.93, 0.2, 0.74 + hood], [-1.35, 0.98, 0.2, 0.85 + hood], [-0.55, 0.93, 0.22, 0.9],
  [0.4, 0.92, 0.22, 0.92], [1.35, 1, 0.2, 0.96 + deck], [1.95, 0.94, 0.24, 0.95 + deck], [2.22, 0.84, 0.3, 0.89 + deck], [2.32, 0.58, 0.44, 0.78]], 3.2, true);
const cabinGeo = (roof = 0, shift = 0) => loft([[-1.05, 0.6, 0.8, 0.88], [-0.55, 0.73, 0.78, 1.13 + roof / 2], [0, 0.74, 0.78, 1.32 + roof], [0.55, 0.71, 0.78, 1.31 + roof],
  [1.1, 0.66, 0.8, 1.14 + roof / 2], [1.65, 0.52, 0.84, 0.95]].map(p => [p[0] + shift, p[1], p[2], p[3]]), 2.6, false, true);
const trafficShapes = [[bodyGeo(), cabinGeo()], [bodyGeo(0.08, 0.04), cabinGeo(0.22, 0.25)], [bodyGeo(-0.05, -0.04), cabinGeo(-0.05, 0.1)]];
function tube(points, radius) { return new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points.map(p => new THREE.Vector3(...p))), 20, radius, 8); }
const tailGeo = tube([[-0.74, 0.74, 2.27], [-0.35, 0.76, 2.34], [0.35, 0.76, 2.34], [0.74, 0.74, 2.27]], 0.035);
const headGeos = [-1, 1].map(s => tube([[s * 0.34, 0.54, -2.36], [s * 0.6, 0.58, -2.32], [s * 0.78, 0.63, -2.2]], 0.04));
const glassMat = new THREE.MeshPhysicalMaterial({ color: 0x0a1018, roughness: 0.04, metalness: 0.6, clearcoat: 1 });
const tyreMat = new THREE.MeshStandardMaterial({ color: 0x0b0b0c, roughness: 0.9 });
const rimMat = new THREE.MeshStandardMaterial({ color: 0xc3c9d1, metalness: 1, roughness: 0.25 });
const headMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xdcebff).multiplyScalar(4) });
const tailMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xff1808).multiplyScalar(2) });
const blinkMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xff9a00).multiplyScalar(4) });
const tyreGeo = new THREE.LatheGeometry([[0.23, -0.13], [0.3, -0.145], [0.335, -0.11], [0.345, 0], [0.335, 0.11], [0.3, 0.145], [0.23, 0.13]].map(p => new THREE.Vector2(...p)), 40).rotateZ(Math.PI / 2);
const rimParts = [new THREE.TorusGeometry(0.235, 0.022, 10, 36).rotateY(Math.PI / 2).translate(0.13, 0, 0), new THREE.TorusGeometry(0.235, 0.022, 10, 36).rotateY(Math.PI / 2).translate(-0.13, 0, 0),
  new THREE.CylinderGeometry(0.06, 0.06, 0.28, 16).rotateZ(Math.PI / 2)];
for (let i = 0; i < 7; i++) for (const x of [-0.11, 0.11]) rimParts.push(new THREE.CylinderGeometry(0.016, 0.026, 0.23, 8).translate(0, 0.12, 0).rotateX(i * Math.PI * 2 / 7).translate(x, 0, 0));
const rimGeo = mergeGeometries(rimParts);
function part(parent, mat, sx, sy, sz, x, y, z) {
  const m = new THREE.Mesh(box, mat);
  m.scale.set(sx, sy, sz); m.position.set(x, y, z); parent.add(m);
  return m;
}
function makeCar(paint, brakeMat) {
  const root = new THREE.Group(), body = new THREE.Group();
  root.add(body);
  const [shellGeo, topGeo] = trafficShapes[Math.floor(rand(0, 3))];
  const shell = new THREE.Mesh(shellGeo, paint), cabin = new THREE.Mesh(topGeo, [glassMat, paint]);
  body.add(shell, cabin, new THREE.Mesh(tailGeo, brakeMat), ...headGeos.map(g => new THREE.Mesh(g, headMat)));
  const blinkers = [-1, 1].map(s => {
    const g = new THREE.Group();
    part(g, blinkMat, 0.14, 0.1, 0.1, s * 0.76, 0.64, 2.28);
    part(g, blinkMat, 0.14, 0.1, 0.1, s * 0.82, 0.54, -2.18);
    g.visible = false; body.add(g); return g;
  });
  const wheels = [[-1, -1.35], [1, -1.35], [-1, 1.35], [1, 1.35]].map(([s, z]) => {
    const hub = new THREE.Group(), spin = new THREE.Group();
    spin.add(new THREE.Mesh(tyreGeo, tyreMat), new THREE.Mesh(rimGeo, rimMat));
    hub.add(spin); hub.position.set(s * 0.82, 0.34, z); root.add(hub);
    return { hub, spin, s, front: z < 0 };
  });
  scene.add(root);
  return { root, body, wheels, blinkers, shell, cabin };
}
const paint = color => new THREE.MeshPhysicalMaterial({ color, metalness: 0.75, roughness: 0.34, normalMap: flakes, normalScale: new THREE.Vector2(0.12, 0.12), clearcoat: 1, clearcoatRoughness: 0.04, envMapIntensity: 1.8 });
const playerPaint = paint(0xb3121f), playerBrake = tailMat.clone();
const player = makeCar(playerPaint, playerBrake);
// Car paint: coloured flake base under a smooth clear lacquer, reflecting the live street
const paintCapture = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType });
const cubeCamera = new THREE.CubeCamera(0.5, 600, paintCapture);
Object.assign(playerPaint, { metalness: 0.5, roughness: 0.4, clearcoat: 1, clearcoatRoughness: 0.03, envMap: paintCapture.texture, envMapIntensity: 2 });
playerPaint.normalScale.set(0.16, 0.16);
let captureFrame = 0;
function captureStreet() {
  if (captureFrame++ % 6) return; // six scene renders, so not every frame
  player.root.visible = false; wetUniforms.uOn.value = 0; // the screen-space reflection lookup is only valid for the main camera
  cubeCamera.position.set(S.x, 0.85, 0);
  cubeCamera.update(renderer, scene);
  paintCapture.texture.needsPMREMUpdate = true;
  player.root.visible = true; wetUniforms.uOn.value = 1;
}

/* ===== TRAFFIC POOL ===== */
const trafficPaints = [0xd9dde2, 0x1d2430, 0x23508c, 0x6b7078, 0xc98a14].map(paint);
const traffic = Array.from({ length: 26 }, (_, i) => ({ car: makeCar(trafficPaints[i % 5], tailMat), x: 0, z: 0, lane: 0, speed: 0, cruise: 0, signal: 0, next: 0, passed: false }));
function spawn(t, z) {
  for (let tries = 0; tries < 12; tries++) {
    t.lane = t.next = Math.floor(rand(0, 4));
    t.z = z - tries * 14;
    if (!traffic.some(o => o !== t && o.lane === t.lane && Math.abs(o.z - t.z) < 18)) break;
  }
  t.x = LANES[t.lane];
  t.cruise = t.speed = (rand(20, 27) + (3 - t.lane) * 2) * (t.truck ? 0.75 : t.hot ? 1.45 : 1);
  t.signal = 0; t.passed = t.z > 0;
}
traffic.forEach((t, i) => {
  t.truck = i % 7 === 3; t.hot = i % 6 === 1; t.half = t.truck ? 6.8 : 4.5;
  if (t.truck) { const box = new THREE.Mesh(new THREE.BoxGeometry(2.1, 2.3, 6.2), new THREE.MeshStandardMaterial({ color: [0xb8bcc2, 0x7a2f2a, 0x2a4a6a][i % 3], roughness: 0.6 })); box.position.set(0, 1.75, 1.8); box.castShadow = true; box.userData.trailer = true; t.car.root.add(box); }
});
const resetTraffic = () => { traffic.forEach(t => { t.z = 999; t.lane = -1; }); traffic.forEach((t, i) => spawn(t, -35 - i * 15)); };
const laneClear = (t, lane) => !traffic.some(o => o !== t && (o.lane === lane || o.next === lane) && Math.abs(o.z - t.z) < 16)
  && !(Math.abs(S.x - LANES[lane]) < 2.5 && t.z > -35 - Math.max(0, S.vx - t.speed) && t.z < 12);

const tyreBatch = new THREE.InstancedMesh(tyreGeo, tyreMat, traffic.length * 4), rimBatch = new THREE.InstancedMesh(rimGeo, rimMat, traffic.length * 4);
for (const batch of [tyreBatch, rimBatch]) { batch.frustumCulled = false; scene.add(batch); }
const wheelDummy = new THREE.Object3D();
const shadowGeo = new THREE.PlaneGeometry(2.6, 5.4).rotateX(-Math.PI / 2);
function contactShadow(parent) {
  const m = new THREE.Mesh(shadowGeo, shadowMat); m.position.y = 0.015; parent.add(m);
}
let shadowMat = null;

/* ===== VEHICLE STATE AND TUNING ===== */
const tune = { camber: 2, track: 0, frontDF: 0.6, rearDF: 0.9, drag: 0.68, bias: 0.62, stiffness: 35000, damping: 3800, awd: 0.3, wet: 0.5, bloom: 0.45, rain: 0.6, camHeight: 3.9, exposure: 1, teal: 0.5, warm: 0.5, contrast: 1.08, vignette: 0.35, grain: 0.025 };
const S = {};
function reset() {
  Object.assign(S, { x: LANES[1], psi: 0, vx: 28, vy: 0, r: 0, steer: 0, y: 0, vyy: 0, pitch: 0, vp: 0, roll: 0, vr: 0,
    ax: 0, ay: 0, gear: 3, rpm: 4000, shift: 0, boost: 0, throttle: 0, damage: 0, shake: 0, stop: 0, safe: 3, chain: 0, waiting: true, lat: 0, score: 0, combo: 0, timer: 0, spin: 0 });
  resetTraffic();
}

/* ===== INPUT ===== */
const keys = {}, touch = { steer: 0, gas: 0, brake: 0 };
const mobile = !!globalThis.matchMedia?.('(pointer: coarse)').matches;
let paused = false, view = 0, muted = false, padShift = false;
addEventListener('keydown', e => {
  if (e.target?.matches?.('input[type=text], select')) return;
  if (e.code.startsWith('Arrow') || e.code === 'Space') e.preventDefault();
  keys[e.code] = true; startAudio();
  if (e.repeat) return;
  if (e.code === 'KeyR') reset();
  if (e.code === 'KeyC') view = (view + 1) % 4;
  if (e.code === 'KeyP') { if (photo) togglePhoto(); else togglePause(); }
  if (e.code === 'KeyV') togglePhoto();
  if (e.code === 'KeyB') gradeOn = !gradeOn;
  if (e.code === 'KeyG') $('garage').hidden = !$('garage').hidden;
  if (e.code === 'KeyN') toggleSound();
  if (e.code === 'KeyE') shift(1);
  if (e.code === 'KeyQ') shift(-1);
});
addEventListener('keyup', e => { keys[e.code] = false; });
addEventListener('blur', () => Object.keys(keys).forEach(k => { keys[k] = false; }));
addEventListener('pointerdown', () => startAudio());
function togglePause() { paused = !paused; $('pauseBtn').textContent = paused ? 'Resume (P)' : 'Pause (P)'; if (audio) paused ? audio.ctx.suspend() : audio.ctx.resume(); }
function togglePhoto() {
  photo = !photo; if (photo !== paused) togglePause();
  for (const id of ['score', 'dash', 'help']) $(id).style.visibility = photo ? 'hidden' : '';
}
function toggleSound() { muted = !muted; $('soundBtn').textContent = muted ? 'Sound off (N)' : 'Sound on (N)'; }
$('pauseBtn').onclick = togglePause;
$('soundBtn').onclick = toggleSound;
$('garageBtn').onclick = () => { $('garage').hidden = !$('garage').hidden; };
document.querySelectorAll('button').forEach(b => b.addEventListener('click', () => b.blur()));

/* ===== TOUCH CONTROLS ===== */
const pads = document.createElement('div');
pads.id = 'touch';
pads.innerHTML = `<div id="wheel" aria-label="Steering wheel"><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="43"/><path d="M8 50H38M62 50H92M50 62V92"/><circle cx="50" cy="50" r="12"/></svg></div>
  <button id="brakePedal">BRAKE</button><button id="gasPedal">GAS</button>`;
document.body.append(pads);
function hold(element, down, move, up) {
  element.onpointerdown = e => { e.preventDefault(); element.setPointerCapture(e.pointerId); startAudio(); down(e); };
  element.onpointermove = e => { if (element.hasPointerCapture(e.pointerId)) move?.(e); };
  element.onpointerup = element.onpointercancel = element.onlostpointercapture = up;
  element.oncontextmenu = e => e.preventDefault();
}
const wheel = pads.querySelector('#wheel');
function turnWheel(e) {
  const box = wheel.getBoundingClientRect();
  touch.steer = clamp((e.clientX - box.left - box.width / 2) / (box.width * 0.4), -1, 1);
  wheel.style.transform = `rotate(${touch.steer * 110}deg)`;
}
hold(wheel, turnWheel, turnWheel, () => { touch.steer = 0; wheel.style.transform = ''; });
for (const [id, key] of [['#gasPedal', 'gas'], ['#brakePedal', 'brake']]) hold(pads.querySelector(id), () => { touch[key] = 1; }, null, () => { touch[key] = 0; });
if (mobile) { document.body.classList.add('touch'); renderer.setPixelRatio(1); composer?.setPixelRatio(1); }
addEventListener('touchstart', () => document.body.classList.add('touch'), { once: true });

/* ===== GARAGE ===== */
[['camber', 'Negative camber (deg)', 0, 4, 0.1], ['track', 'Track offset (m)', -0.05, 0.15, 0.01], ['frontDF', 'Front downforce', 0, 2, 0.1],
 ['rearDF', 'Rear downforce', 0, 2.5, 0.1], ['drag', 'Drag area (CdA)', 0.4, 1.1, 0.02], ['bias', 'Front brake bias', 0.45, 0.75, 0.01],
 ['stiffness', 'Spring rate (N/m)', 25000, 60000, 1000], ['damping', 'Damping', 2000, 6000, 100], ['awd', 'Front torque share', 0, 0.5, 0.05],
 ['wet', 'Road wetness', 0, 1, 0.05], ['bloom', 'Neon glow', 0, 1.2, 0.05], ['rain', 'Rain', 0, 1, 0.05], ['camHeight', 'Camera height (m)', 2, 4.5, 0.05], ['exposure', 'Grade: exposure', 0.5, 1.8, 0.05],
 ['teal', 'Grade: teal shadows', 0, 1.5, 0.05], ['warm', 'Grade: warm highlights', 0, 1.5, 0.05], ['contrast', 'Grade: contrast', 0.9, 1.3, 0.01],
 ['vignette', 'Grade: vignette', 0, 0.8, 0.05], ['grain', 'Grade: film grain', 0, 0.08, 0.005]].forEach(([key, name, min, max, step]) => {
  const label = document.createElement('label');
  label.innerHTML = `<span>${name}</span><output>${tune[key]}</output><input type="range" min="${min}" max="${max}" step="${step}" value="${tune[key]}">`;
  label.querySelector('input').oninput = e => { tune[key] = +e.target.value; label.querySelector('output').textContent = e.target.value; e.target.blur(); };
  $('garage').append(label);
});
/* ===== CARS, ECONOMY, SAVE ===== */
// name, price, power, grip, front share, mass, final drive, sound pitch, turbo, paint, width, height, length, wing
const CARS = [
  ['BMW M4 CSL', 0, 1, 1, 0.2, 1500, 3.7, 1, 1, '#b7bd12', 1, 1, 1, 0],
  ['GT-R R35 Midnight', 2500, 1.2, 1.12, 0.42, 1650, 3.6, 0.85, 1.2, '#3d1763', 1.05, 1.03, 1, 1],
  ['Porsche 911 GT3', 6000, 1.15, 1.2, 0.05, 1380, 3.6, 1.45, 0.2, '#43b514', 1.02, 0.95, 0.93, 1],
  ['Supra MK4', 9500, 1.4, 1.08, 0.05, 1480, 3.4, 0.9, 2, '#f2f3f5', 1.03, 0.98, 0.98, 1],
  ['Lamborghini Revuelto', 16000, 1.75, 1.22, 0.3, 1400, 3.15, 1.7, 0.3, '#f56a05', 1.12, 0.86, 1.03, 1],
  ['CLS63 AMG 2012', 0, 1.45, 1.12, 0, 1795, 3.45, 0.65, 1, '#08080a', 1, 1, 1, 0]
].map(([name, price, power, grip, awd, mass, final, pitch, turbo, color, w, h, l, wing]) => ({ name, price, power, grip, awd, mass, final, pitch, turbo, color, w, h, l, wing }));
const save = { rims: {}, paints: {}, traffic: '', cash: 0, car: 0, owned: [0], engine: 1, grip: 1, paint: '', rim: '#c3c9d1', under: true, wing: true };
try { Object.assign(save, JSON.parse(localStorage.getItem('nightshift'))); } catch (e) { console.warn('Save unreadable', e); }
function persist() { try { localStorage.setItem('nightshift', JSON.stringify(save)); } catch (e) { console.warn('Save failed', e); } }
if (!save.cls) { save.cls = true; save.car = 5; save.owned.push(5); }
let M, FINAL;
let car = CARS[save.car];
const playerRim = rimMat.clone();
const beam = glow(0xbfd8ff, 6, 18, 0.3); beam.position.z = -11; player.root.add(beam);
const underglow = glow(0x20e0ff, 3.6, 6.2, 0.8); player.root.add(underglow);
player.wheels.forEach(w => {
  w.spin.children.forEach(m => { if (m.material === rimMat) m.material = playerRim; });
  part(w.hub, new THREE.MeshBasicMaterial({ color: 0xff2a3c }), 0.05, 0.1, 0.22, w.s * 0.15, 0.15, 0);
});
for (const x of [-1, 1]) part(player.body, playerPaint, 0.24, 0.12, 0.18, x * 1.05, 1.0, -0.6);
const wing = new THREE.Group();
wing.add(new THREE.Mesh(new RoundedBoxGeometry(1.85, 0.06, 0.36, 3, 0.03), playerPaint)); wing.children[0].position.set(0, 1.33, 2.05);
for (const x of [-0.6, 0.6]) part(wing, tyreMat, 0.07, 0.34, 0.12, x, 1.14, 2.05);
player.body.add(wing);
// key, width, length, nose height, hood height, deck height, cabin [start, roof front, roof rear, end, roof height]
const LOOKS = [
  ['m4', 1, 1, 0.7, 0.86, 1.0, [-0.8, 0, 0.7, 1.6, 1.38]],
  ['gtr', 1.06, 1, 0.74, 0.91, 1.08, [-0.9, -0.1, 0.65, 1.85, 1.38]],
  ['911', 1.02, 0.93, 0.6, 0.74, 0.92, [-1, -0.35, 0.2, 2.0, 1.31]],
  ['supra', 1.04, 0.97, 0.62, 0.8, 0.96, [-0.65, 0, 0.55, 1.8, 1.29]],
  ['v10', 1.12, 1, 0.5, 0.64, 0.94, [-1.5, -0.5, 0, 1.5, 1.14]],
  ['cls63', 1.02, 1.09, 0.76, 0.91, 0.94, [-0.65, 0.15, 0.9, 2.05, 1.42]]
];
const black = new THREE.MeshStandardMaterial({ color: 0x050607, roughness: 0.35, metalness: 0.6 });
const chrome = new THREE.MeshStandardMaterial({ color: 0xe8edf2, roughness: 0.12, metalness: 1 });
const detail = new THREE.Group(); player.body.add(detail);
player.body.children.forEach(m => { if (m.geometry === tailGeo || headGeos.includes(m.geometry)) m.visible = false; });
function piece(mat, w, h, d, x, y, z, tilt = 0) {
  const m = new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 3, Math.min(w, h, d) * 0.45), mat);
  m.position.set(x, y, z); m.rotation.z = tilt; detail.add(m);
}
function ring(mat, radius, thick, x, y, z) {
  const m = new THREE.Mesh(new THREE.TorusGeometry(radius, thick, 10, 32), mat);
  m.position.set(x, y, z); detail.add(m);
}
const RIMS = ['#17181b', '#141416', '#232528', '#9a6b32', '#111113', '#b9bec6'];
function spoiler(mat, width, y, z, post, chord) {
  piece(mat, width, 0.055, chord, 0, y, z);
  for (const side of [-1, 1]) { piece(black, 0.06, post, 0.11, side * width * 0.28, y - post / 2, z - 0.05); piece(mat, 0.05, 0.17, chord + 0.08, side * width / 2, y, z); }
}
function buildLook(i) {
  const [key, w, len, nose, hood, deck, c] = LOOKS[i], k = 1 + (len - 1) * 3, R = 1.35 + 0.97 * k, F = -R;
  player.shell.geometry.dispose(); player.cabin.geometry.dispose();
  player.shell.geometry = loft([[F, 0.7 * w, 0.3, nose - 0.08], [F + 0.14, 0.86 * w, 0.22, nose], [-1.35 - 0.5 * k, 0.95 * w, 0.2, (nose + hood) / 2], [-1.35, 0.99 * w, 0.2, hood],
    [-0.5, 0.93 * w, 0.22, 0.91], [0.5, 0.93 * w, 0.22, 0.92], [1.35, 1.01 * w, 0.2, deck - 0.02], [R - 0.35, 0.95 * w, 0.24, deck], [R - 0.08, 0.88 * w, 0.3, deck - 0.05], [R, 0.78 * w, 0.36, deck - 0.12]], 3.6, true, 120, 72);
  const [a, b, d, e, h] = c;
  player.cabin.geometry = loft([[a, 0.62, 0.8, 0.89], [(a + b) / 2, 0.73, 0.8, (0.9 + h) / 2 + 0.03], [b, 0.74, 0.8, h - 0.02], [d, 0.71, 0.8, h - 0.03], [(d + e) / 2, 0.66, 0.82, (h + deck) / 2 + 0.03], [e, 0.55, 0.84, deck]], 2.7, false, true, 96, 56);
  detail.traverse(m => m.geometry?.dispose()); detail.clear();
  const back = R + 0.015, front = F - 0.015, ty = deck - 0.24, hy = nose - 0.19;
  piece(black, 1.35 * w, 0.2, 0.12, 0, 0.4, R - 0.02); piece(black, 1.3 * w, 0.14, 0.1, 0, 0.34, F + 0.03);
  for (const side of [-1, 1]) {
    piece(black, 0.08, 0.13, 2.0, side * 0.93 * w, 0.27, 0);
    if (i === 3) { if (side > 0) ring(chrome, 0.12, 0.028, 0.55, 0.36, back + 0.05); }
    else for (const x of i === 4 ? [0.1] : [0.43, 0.66]) {
      if (i === 5) { piece(chrome, 0.2, 0.12, 0.05, side * x, 0.37, back + 0.03); piece(black, 0.15, 0.075, 0.05, side * x, 0.37, back + 0.045); }
      else ring(chrome, 0.075, 0.022, side * x, i === 4 ? 0.56 : 0.36, back + 0.04);
    }
    if (i === 2 || i === 4) piece(black, 0.04, 0.24, 0.55, side * 0.99 * w, 0.62, 0.72);
    if (i === 1 || i === 2) piece(black, 0.2, 0.025, 0.42, side * 0.34, hood + 0.005, -1.55);
    if (i === 1) { for (const x of [0.36, 0.63]) ring(playerBrake, 0.095, 0.028, side * x, ty, back); piece(headMat, 0.16, 0.2, 0.04, side * 0.62, hy + 0.02, front, side * -0.5); }
    else if (i === 3) { piece(black, 0.56, 0.22, 0.03, side * 0.48, ty, R); for (const x of [0.3, 0.49, 0.67]) ring(playerBrake, 0.055, 0.025, side * x, ty, back + 0.01); ring(headMat, 0.08, 0.035, side * 0.52, hy, front); }
    else if (i === 2) { ring(headMat, 0.11, 0.03, side * 0.55, hy + 0.04, front); }
    else if (i === 5) { piece(playerBrake, 0.46, 0.14, 0.05, side * 0.52 * w, ty + 0.02, back, side * 0.08); piece(headMat, 0.4, 0.11, 0.05, side * 0.55, hy + 0.04, front, side * 0.18); }
    else if (i === 4) { // Y-shaped lamps
      for (const [dx, dy, tilt] of [[0.1, 0, 0], [-0.07, 0.04, -0.6], [-0.07, -0.04, 0.6]]) { piece(playerBrake, 0.2, 0.035, 0.04, side * (0.56 + dx), ty + dy, back, side * tilt); piece(headMat, 0.2, 0.03, 0.04, side * (0.5 + dx), hy + 0.05 + dy, front, side * tilt); } }
    else { piece(playerBrake, 0.5, 0.075, 0.04, side * 0.52, ty, back); piece(playerBrake, 0.08, 0.17, 0.04, side * 0.73, ty - 0.04, back);
      piece(headMat, 0.4, 0.055, 0.04, side * 0.55, hy + 0.06, front, side * 0.22);
      piece(chrome, 0.27, 0.32, 0.03, side * 0.15, hy - 0.08, front); piece(black, 0.22, 0.27, 0.03, side * 0.15, hy - 0.08, front - 0.02); }
  }
  if (i === 2) piece(playerBrake, 1.45, 0.05, 0.04, 0, ty, back);
  if (i === 1) piece(black, 0.62, 0.3, 0.03, 0, hy - 0.08, front);
  if (i === 5) {
    piece(black, 0.62, 0.27, 0.03, 0, hy - 0.02, front);
    for (const y of [-0.06, 0.06]) piece(chrome, 0.58, 0.025, 0.03, 0, hy - 0.02 + y, front - 0.02);
    ring(chrome, 0.085, 0.014, 0, hy - 0.02, front - 0.045); ring(chrome, 0.07, 0.012, 0, ty + 0.03, back + 0.02);
    piece(chrome, 1.05, 0.025, 0.03, 0, ty - 0.06, back);
  }
  wing.visible = false;
  player.cabin.material = [glassMat, i === 0 ? black : playerPaint];
  if (i === 4) { piece(black, 0.34, 0.14, 0.7, 0, c[4] + 0.04, 0.15); piece(black, 1.9, 0.04, 0.3, 0, 0.25, F + 0.05); }
  if (!save.wing) { /* spoiler removed in the garage */ }
  else if (i === 1) spoiler(playerPaint, 1.75, deck + 0.24, R - 0.25, 0.27, 0.34);
  else if (i === 2) spoiler(black, 1.95, deck + 0.52, R - 0.15, 0.55, 0.44);
  else if (i === 3) { const hoop = new THREE.Mesh(tube([[-0.8, deck - 0.1, R - 0.45], [-0.72, deck + 0.3, R - 0.28], [0, deck + 0.37, R - 0.22], [0.72, deck + 0.3, R - 0.28], [0.8, deck - 0.1, R - 0.45]], 0.07), playerPaint); hoop.geometry.userData.own = true; detail.add(hoop); }
  else if (i === 4) spoiler(black, 1.85, deck + 0.3, R - 0.18, 0.36, 0.38);
  else piece(i === 0 ? black : playerPaint, 1.3 * w, 0.055, 0.17, 0, deck - 0.09, R - 0.1);
  const groups = new Map();
  for (const m of detail.children) {
    m.updateMatrix();
    const g = (m.geometry.index ? m.geometry.toNonIndexed() : m.geometry.clone()).applyMatrix4(m.matrix);
    m.geometry.dispose(); if (!groups.has(m.material)) groups.set(m.material, []); groups.get(m.material).push(g);
  }
  detail.clear();
  for (const [mat, list] of groups) { detail.add(new THREE.Mesh(mergeGeometries(list), mat)); list.forEach(g => g.dispose()); }
  tryModel(key, i);
}
// Real models from models/*.glb; the generated car stands in while one loads or if it is missing
let model = null;
// Local traffic uses its own light models; the generated cars remain until they arrive
let trafficLoaded = 0;
const trafficModels = TRAFFIC.map(info => {
  const slot = { info };
  new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).load(`models/${info.file}.glb`, gltf => {
    slot.template = prepare(gltf.scene, info, trafficPaints[0]); dressTraffic(slot);
  }, undefined, err => { console.warn(info.file, err); feed(`Could not load models/${info.file}.glb`); });
  return slot;
});
function dressTraffic(slot) {
  const sedans = TRAFFIC.length - 1, which = TRAFFIC.indexOf(slot.info);
  traffic.forEach((t, i) => {
    if (slot.info.truck ? !t.truck : t.truck || i % sedans !== which) return;
    const car = slot.template.group.clone(), own = trafficPaints[i % trafficPaints.length];
    car.traverse(o => { if (o.material === trafficPaints[0]) o.material = own; });
    const hide = o => { o.visible = false; o.userData.off = true; };
    t.car.body.children.filter(c => !t.car.blinkers.includes(c)).forEach(hide);
    t.car.wheels.forEach(w => hide(w.hub));
    t.car.root.children.filter(c => c.userData.trailer).forEach(c => { c.scale.set(1.05, 0.85, 0.78); c.position.set(0, 2.0, 1.45); });
    if (slot.info.truck) t.half = 5.9;
    t.car.root.add(car); t.modeled = true;
  });
  if (++trafficLoaded === TRAFFIC.length) bakeImpostors();
}
const loaded = new Map(), ray = new THREE.Raycaster();
function showProcedural(on) { player.body.children.forEach(c => { if (c !== plates) { c.userData.shown ??= c.visible; c.visible = on && c.userData.shown; } }); player.wheels.forEach(w => { w.hub.visible = on; }); }
function mount(next) {
  model = next; player.root.add(next.group); showProcedural(false); placePlates();
}
function tryModel(key, i) {
  if (model) { player.root.remove(model.group); model = null; }
  player.body.children.forEach(c => { delete c.userData.shown; }); player.wheels.forEach(w => { w.hub.visible = true; });
  if (loaded.has(i)) { mount(loaded.get(i)); return; }
  $('feed').textContent = `Loading ${CARS[i].name}...`;
  new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).load(`models/${MODELS[i].file}.glb`, gltf => {
    loaded.set(i, prepare(gltf.scene, MODELS[i], playerPaint));
    if (save.car === i && !model) { mount(loaded.get(i)); feed(`${CARS[i].name} ready`); }
  }, undefined, err => { console.warn(MODELS[i].file, err); feed(`Could not load models/${MODELS[i].file}.glb: ${err.message || err}`); });
}
const fill = new THREE.PointLight(0xaebfff, 14, 14); fill.position.set(1.5, 2.8, 4.5); player.root.add(fill);
// Billboard impostors: each traffic car is photographed once from behind
function bakeImpostors() {
  const studio = new THREE.Scene(); studio.environment = scene.environment; studio.add(new THREE.HemisphereLight(0x8fa8d8, 0x20160e, 1.5));
  const lens = new THREE.OrthographicCamera(-1.3, 1.3, 0.9, -0.9, 0.1, 20); lens.position.set(0, 0.8, 8);
  renderer.setClearColor(0x000000, 0);
  for (const t of traffic) {
    const copy = t.car.root.clone(); copy.position.set(0, 0, 0); copy.visible = true; copy.children.forEach(c => { c.visible = !c.userData.off; c.traverse(m => { m.visible = m.material !== blinkMat && !m.userData.off; }); }); studio.add(copy);
    if (!t.target) {
      t.target = new THREE.WebGLRenderTarget(128, 96);
      t.impostor = new THREE.Sprite(new THREE.SpriteMaterial({ map: t.target.texture, alphaTest: 0.3 }));
      t.impostor.scale.set(2.6, 1.8, 1); t.impostor.visible = false; scene.add(t.impostor);
    }
    renderer.setRenderTarget(t.target); renderer.clear(); renderer.render(studio, lens); studio.remove(copy);
  }
  renderer.setRenderTarget(null);
}
const PLATES = {
  'Miami Sunset': { bg: ['#ff8a2a', '#e0248c'], ink: '#fff', top: 'MIAMI' },
  'Florida Classic': { bg: ['#f7f7f2', '#e4e6dc'], ink: '#0d5c3a', top: 'FLORIDA' },
  'Euro Blackout': { bg: ['#101012', '#050506'], ink: '#f2f2f2', top: '', band: '#1746b8' },
  'JP Kansai': { bg: ['#f4f6f1', '#e6eae2'], ink: '#14503a', top: '大阪 330' }
};
const cleanPlate = text => String(text).toUpperCase().replace(/[^A-Z0-9 -]/g, '').slice(0, 10);
save.plate = { text: 'NOHESI', style: 'Miami Sunset', neon: true, front: true, ...save.plate };
const plateCanvas = document.createElement('canvas'); plateCanvas.width = 512; plateCanvas.height = 160;
const plateTexture = new THREE.CanvasTexture(plateCanvas); plateTexture.colorSpace = THREE.SRGBColorSpace; plateTexture.anisotropy = 8;
const plateFace = new THREE.MeshBasicMaterial({ map: plateTexture, color: 0xcccccc }); // below 1 so bloom never washes out the text
const plateNeon = new THREE.MeshBasicMaterial({ color: new THREE.Color(0x20e0ff).multiplyScalar(2) });
function drawPlate() {
  const g = plateCanvas.getContext('2d'), p = PLATES[save.plate.style] || PLATES['Miami Sunset'], fill = g.createLinearGradient(0, 0, 0, 160);
  fill.addColorStop(0, p.bg[0]); fill.addColorStop(1, p.bg[1]); g.fillStyle = fill; g.fillRect(0, 0, 512, 160);
  if (p.band) { g.fillStyle = p.band; g.fillRect(0, 0, 54, 160); }
  g.fillStyle = p.ink; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = 'bold 30px sans-serif'; g.fillText(p.top, 256, 24);
  g.font = 'bold 96px sans-serif'; g.fillText(cleanPlate(save.plate.text), p.band ? 283 : 256, p.top ? 101 : 84, p.band ? 430 : 470);
  g.strokeStyle = p.ink; g.lineWidth = 6; g.strokeRect(3, 3, 506, 154);
  plateTexture.needsUpdate = true;
}
const plates = new THREE.Group(); player.root.add(plates);
const plateGeo = new THREE.PlaneGeometry(0.56, 0.175);
const [rearPlate, frontPlate] = [0, Math.PI].map(turn => {
  const g = new THREE.Group(), frame = new THREE.Group();
  g.add(new THREE.Mesh(plateGeo, plateFace), frame);
  for (const [w, h, x, y] of [[0.6, 0.016, 0, 0.096], [0.6, 0.016, 0, -0.096], [0.016, 0.2, 0.292, 0], [0.016, 0.2, -0.292, 0]]) {
    const bar = new THREE.Mesh(box, plateNeon); bar.scale.set(w, h, 0.012); bar.position.set(x, y, 0); frame.add(bar);
  }
  g.rotation.y = turn; g.userData.frame = frame; plates.add(g); return g;
});
function placePlates() {
  const [, , len, nose, , deck] = LOOKS[save.car], end = 1.35 + 0.97 * (1 + (len - 1) * 3), mid = save.car === 4;
  rearPlate.position.set(0, mid ? 0.36 : deck - 0.4, mid ? 2.345 : end + 0.075);
  frontPlate.position.set(0, mid ? 0.32 : nose - 0.39, mid ? -2.375 : -end - 0.085);
  if (model) {
    player.root.updateMatrixWorld(true);
    const inverse = player.root.matrixWorld.clone().invert(), meshes = model.group.children.filter(o => o.isMesh);
    for (const [plate, dir, y] of [[rearPlate, -1, 0.62], [frontPlate, 1, 0.42]]) {
      ray.set(new THREE.Vector3(0, y, -dir * 6).applyMatrix4(player.root.matrixWorld), new THREE.Vector3(0, 0, dir).transformDirection(player.root.matrixWorld));
      const hit = ray.intersectObjects(meshes, false)[0];
      if (hit) plate.position.set(0, y, hit.point.applyMatrix4(inverse).z - dir * 0.02);
    }
  }
  frontPlate.visible = save.plate.front;
  for (const p of [rearPlate, frontPlate]) p.userData.frame.visible = save.plate.neon;
}
function plateControls() {
  const section = document.createElement('div');
  section.innerHTML = `<p style="margin:10px 0 4px;font-weight:700">Numberplate</p>
    <label><span>Text</span><input type="text" maxlength="10" autocomplete="off" spellcheck="false" style="grid-column:1/-1;width:100%;background:#101725;color:inherit;font:inherit;padding:4px 8px"></label>
    <label><span>Style</span><select>${Object.keys(PLATES).map(n => `<option>${n}</option>`).join('')}</select></label>`;
  const text = section.querySelector('input'), style = section.querySelector('select');
  text.value = save.plate.text; style.value = save.plate.style;
  const update = () => { drawPlate(); placePlates(); persist(); };
  text.oninput = () => { text.value = cleanPlate(text.value); save.plate.text = text.value; update(); };
  text.onkeydown = e => { if (e.key === 'Enter' || e.key === 'Escape') text.blur(); };
  style.onchange = () => { save.plate.style = style.value; update(); style.blur(); };
  for (const [key, name] of [['neon', 'Neon frame'], ['front', 'Front plate']]) {
    const b = document.createElement('button'); b.style.cssText = 'display:block;width:100%;margin-bottom:6px';
    const label = () => { b.textContent = `${name}: ${save.plate[key] ? 'on' : 'off'}`; };
    label(); b.onclick = () => { save.plate[key] = !save.plate[key]; label(); update(); b.blur(); };
    section.append(b);
  }
  shop.append(section);
}
drawPlate();
function applyCar() {
  car = CARS[save.car]; M = car.mass; FINAL = car.final; tune.awd = car.awd;
  playerPaint.color.set(save.paints[save.car] || car.color); playerRim.color.set(save.rims[save.car] || RIMS[save.car]);
  if (save.traffic) trafficPaints.forEach(p => p.color.set(save.traffic));
  wing.visible = !!car.wing && save.wing; underglow.visible = save.under;
  buildLook(save.car);
  placePlates();
  bakeImpostors();
}
const shop = document.createElement('div');
$('garage').prepend(shop);
function renderShop() {
  shop.innerHTML = '';
  const add = (text, fn, off) => {
    const b = document.createElement('button'); b.textContent = text; b.disabled = off; b.style.cssText = 'display:block;width:100%;margin-bottom:6px';
    b.onclick = () => { fn(); persist(); renderShop(); }; shop.append(b);
  };
  CARS.forEach((c, i) => {
    const owned = save.owned.includes(i);
    add(`${c.name}: ${save.car === i ? 'driving' : owned ? 'select' : '$' + c.price}`, () => {
      if (!owned) { save.cash -= c.price; save.owned.push(i); }
      save.car = i; save.paint = ''; applyCar(); reset();
    }, !owned && save.cash < c.price);
  });
  [['engine', 'Engine and turbo'], ['grip', 'Tyres and suspension']].forEach(([key, name]) => {
    const cost = save[key] * 800, max = save[key] >= 5;
    add(`${name} Lv ${save[key]}${max ? ' (max)' : ': upgrade $' + cost}`, () => { save.cash -= cost; save[key]++; }, max || save.cash < cost);
  });
  add(`Neon underglow: ${save.under ? 'on' : 'off'}`, () => { save.under = !save.under; applyCar(); });
  add(`Rear wing: ${save.wing ? 'on' : 'off'}`, () => { save.wing = !save.wing; applyCar(); });
  [['Paint for this car', save.paints[save.car] || car.color, v => { save.paints[save.car] = v; }],
   ['Rim colour for this car', save.rims[save.car] || RIMS[save.car], v => { save.rims[save.car] = v; }],
   ['Traffic colour', save.traffic || '#6b7078', v => { save.traffic = v; }]].forEach(([name, value, set]) => {
    const label = document.createElement('label');
    label.innerHTML = `<span>${name}</span><input type="color" value="${value}">`;
    label.querySelector('input').onchange = e => { set(e.target.value); applyCar(); persist(); e.target.blur(); };
    shop.append(label);
  });
  plateControls();
}
$('garageBtn').addEventListener('click', renderShop);
addEventListener('keydown', e => { if (e.code === 'KeyG' && !e.target?.matches?.('input[type=text], select')) renderShop(); });
$('score').insertAdjacentHTML('afterbegin', '<div id="cash"></div>');
$('score').insertAdjacentHTML('beforeend', '<div id="mission" style="max-width:34ch;margin-top:6px"></div>');
addEventListener('pagehide', persist);
shadowMat = new THREE.MeshBasicMaterial({ map: glowTex, color: 0x000000, transparent: true, opacity: 0.85, depthWrite: false });
contactShadow(player.root); traffic.forEach(t => { contactShadow(t.car.root); t.car.wheels.forEach(w => { w.hub.visible = false; }); });
applyCar(); renderShop();

/* ===== AUDIO SYNTH ===== */
let audio = null;
function startAudio() {
  if (audio) return;
  const ctx = new AudioContext(), master = ctx.createGain(), filter = ctx.createBiquadFilter(), engine = ctx.createGain();
  master.connect(ctx.destination); filter.connect(engine).connect(master);
  const osc = (type, out) => { const o = ctx.createOscillator(); o.type = type; o.connect(out); o.start(); return o; };
  const oscs = [osc('sawtooth', filter), osc('square', filter), osc('sawtooth', filter)];
  const whineGain = ctx.createGain(); whineGain.gain.value = 0; whineGain.connect(master);
  const noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate), d = noise.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  const loop = (type, freq) => {
    const src = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
    src.buffer = noise; src.loop = true; f.type = type; f.frequency.value = freq; g.gain.value = 0; src.connect(f).connect(g).connect(master); src.start(); return g;
  };
  audio = { wind: loop('lowpass', 500), scrub: loop('bandpass', 1300), ctx, master, filter, engine, oscs, whine: osc('sine', whineGain), whineGain, noise };
}
function burst(freq, length, volume, flutter = 0) {
  if (!audio) return;
  const { ctx, noise, master } = audio, src = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain(), t = ctx.currentTime;
  src.buffer = noise; f.type = 'bandpass'; f.frequency.value = freq;
  g.gain.setValueAtTime(volume, t);
  for (let i = 1; i <= flutter; i++) { g.gain.setValueAtTime(volume * 0.15, t + i * 0.045); g.gain.setValueAtTime(volume * (1 - i / (flutter + 1)), t + i * 0.045 + 0.022); }
  g.gain.exponentialRampToValueAtTime(0.001, t + length);
  src.connect(f).connect(g).connect(master); src.start(t); src.stop(t + length);
}

/* ===== PARTICLE POOL ===== */
const sparkMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0xff8a20).multiplyScalar(5) });
const sparks = Array.from({ length: 120 }, () => {
  const m = new THREE.Mesh(box, sparkMat); m.scale.set(0.05, 0.05, 0.22); m.visible = false; scene.add(m);
  return { m, v: new THREE.Vector3(), life: 0 };
});
let sparkIndex = 0;
function emit(x, y, z, count, spread) {
  for (let i = 0; i < count; i++) {
    const p = sparks[sparkIndex++ % sparks.length];
    p.m.position.set(x, y, z); p.m.visible = true;
    p.v.set(rand(-spread, spread), rand(0, spread), rand(1, spread + 2));
    p.life = rand(0.15, 0.6);
  }
}

/* ===== POWERTRAIN ===== */
const RATIOS = [3.3, 2.19, 1.61, 1.24, 1.0, 0.83], RADIUS = 0.34;
const TORQUE = [[900, 220], [2000, 330], [3500, 450], [5000, 480], [6500, 440], [7800, 360]];
function torqueAt(rpm) {
  for (let i = 1; i < TORQUE.length; i++) {
    const [a, ta] = TORQUE[i - 1], [b, tb] = TORQUE[i];
    if (rpm <= b) return lerp(ta, tb, clamp((rpm - a) / (b - a), 0, 1));
  }
  return 0;
}
function shift(dir) {
  const gear = clamp(S.gear + dir, 1, 6);
  if (gear === S.gear || S.shift > 0) return;
  if (dir < 0 && S.vx / (2 * Math.PI * RADIUS) * 60 * RATIOS[gear - 1] * FINAL > 7800) return;
  S.gear = gear; S.shift = 0.16;
}

/* ===== PHYSICS (fixed 120 Hz) ===== */
const DT = 1 / 120, G = 9.81, CGH = 0.48, AXLE = 1.35;
// Magic Formula: D sin(C atan(Bx - E(Bx - atan Bx)))
const pacejka = (slip, peak) => { const bx = 11 * slip; return peak * Math.sin(1.4 * Math.atan(bx - 0.2 * (bx - Math.atan(bx)))); };
const ground = (x, z) => Math.abs(x) > 7.35 ? Math.sin((S.spin + z) * 11) * 0.015 : 0;

function step() {
  const pad = navigator.getGamepads?.()[0];
  let target = (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0);
  let gas = keys.KeyW || keys.ArrowUp ? 1 : 0, brake = keys.KeyS || keys.ArrowDown || touch.brake ? 1 : 0;
  target = clamp(target + touch.steer, -1, 1); gas = Math.max(gas, touch.gas); brake = Math.max(brake, touch.brake);
  if (pad) {
    const axis = Math.abs(pad.axes[0]) > 0.08 ? pad.axes[0] : 0;
    target = clamp(target + axis, -1, 1);
    gas = Math.max(gas, pad.buttons[7]?.value || 0); brake = Math.max(brake, pad.buttons[6]?.value || 0);
    const up = pad.buttons[5]?.pressed, down = pad.buttons[4]?.pressed;
    if (!padShift && up) shift(1);
    if (!padShift && down) shift(-1);
    padShift = up || down;
  }
  if (S.waiting) { if (gas || brake || target) S.waiting = false; else return; }
  S.damage = Math.max(0, S.damage - DT * 3);

  // Fast return and counter-steer, damped turn-in
  const fast = target === 0 || target * S.steer < 0;
  S.steer += clamp(target - S.steer, -DT * (fast ? 40 : 28), DT * (fast ? 40 : 28));
  const delta = Math.sign(S.steer) * Math.abs(S.steer) ** 1.15 * 0.5 / (1 + (S.vx / 19) ** 2);

  // Engine, turbo and automatic gearbox
  const wheelRpm = S.vx / (2 * Math.PI * RADIUS) * 60 * RATIOS[S.gear - 1] * FINAL;
  S.rpm = lerp(S.rpm, clamp(Math.max(wheelRpm, S.gear === 1 ? 900 + gas * 2800 : 900), 900, 7900), 0.2);
  if (S.throttle > 0.5 && gas < 0.2 && S.boost > 0.45) { burst(2600, 0.45, 0.18 + 0.05 * save.engine, 6); S.boost = 0.1; }
  S.boost += ((gas && S.rpm > 2800 ? gas : 0) - S.boost) * DT * (1.8 + 0.35 * save.engine);
  S.throttle = gas;
  S.shift -= DT;
  if (S.shift <= 0 && S.rpm > 7300 && gas) shift(1);
  else if (S.shift <= 0 && S.rpm < 3000 && S.gear > 1) shift(-1);
  let drive = S.shift > 0 || S.rpm >= 7800 ? 0 : gas * torqueAt(S.rpm) * car.power * (1 + 0.08 * (save.engine - 1)) * (1 + 0.35 * car.turbo * S.boost) * RATIOS[S.gear - 1] * FINAL * 0.9 / RADIUS;
  if (gas < 0.1 && S.rpm > 4500 && Math.random() < DT * 3) {
    burst(rand(150, 400), 0.12, 0.4 + 0.1 * save.engine);
    emit(player.root.position.x + 0.5, 0.45, 2.35, 5, 1.2);
  }

  // Suspension: one vertical ray per wheel against the road height
  const v2 = S.vx * S.vx, track = 0.82 + tune.track, mu = lerp(1.25, 0.82, tune.wet) * (1 - 0.008 * (tune.camber - 2) ** 2);
  let force = 0, pitchM = M * S.ax * CGH, rollM = M * S.ay * CGH, moment = 0, fx = 0, fy = 0;
  player.wheels.forEach(w => {
    const a = w.front ? AXLE : -AXLE, s = w.s * track;
    const road = ground(S.x + s, -a), corner = S.y + S.pitch * a + S.roll * s;
    const cornerSpeed = S.vyy + S.vp * a + S.vr * s;
    const spring = Math.max(0, M * G / 4 + tune.stiffness * clamp(road - corner, -0.12, 0.12) - tune.damping * cornerSpeed);
    w.hub.position.set(s, 0.34 + road, -a);
    force += spring; pitchM += spring * a; rollM += spring * s;

    const load = spring + (w.front ? tune.frontDF : tune.rearDF) * v2 / 2;
    const grip = mu * load * (1 - load / 60000) * (w.front ? 1.04 : 1.14) * car.grip * (1 + 0.045 * (save.grip - 1)); // load sensitivity
    const steer = w.front ? delta : 0;
    const slip = Math.atan2(S.vy + S.r * a, Math.max(Math.abs(S.vx), 6)) - steer;
    let long = drive * (w.front ? tune.awd : 1 - tune.awd) / 2
      - (S.vx > 0.3 ? brake * 17000 * (w.front ? tune.bias : 1 - tune.bias) / 2 : 0);
    long = clamp(long, -grip, grip);
    const lat = -pacejka(slip, grip) * Math.sqrt(Math.max(0.15, 1 - (long / (grip || 1)) ** 2)); // friction circle
    const wx = long * Math.cos(steer) - lat * Math.sin(steer);
    const wy = lat * Math.cos(steer) + long * Math.sin(steer);
    fx += wx; fy += wy; moment += wy * a - wx * s;
    w.hub.rotation.set(0, -steer, w.s * tune.camber * Math.PI / 180);
  });
  S.vyy += (force / M - G) * DT; S.y += S.vyy * DT;
  S.vp += pitchM / 2400 * DT; S.pitch += S.vp * DT;
  S.vr += rollM / 800 * DT; S.roll += S.vr * DT;

  fx -= 0.6125 * tune.drag * v2 + (S.vx > 0.3 ? 220 : 0);
  S.ax = fx / M; S.ay = fy / M;
  S.vx = Math.max(0, S.vx + (S.ax + S.vy * S.r) * DT);
  // Arcade lateral control: fast lane changes with almost no body yaw
  const wanted = S.steer * Math.min(9.5, S.vx * 0.45) * car.grip * (1 + 0.04 * (save.grip - 1));
  S.ay = clamp((wanted - S.lat) * 3, -7, 7);
  const grip = 52 * car.grip * (1 - 0.3 * tune.wet) * (brake ? 0.75 : 1); // tyres can only change direction so fast
  S.lat += clamp((wanted - S.lat) * 22, -grip, grip) * DT;
  S.vy = 0; S.r = 0;
  S.psi = S.lat / Math.max(S.vx, 20) * 0.38;
  S.x += S.lat * DT;
  const forward = S.vx * Math.cos(S.psi) - S.vy * Math.sin(S.psi);
  S.spin += forward * DT;
  if (Math.abs(S.x) > 7.45) {
    const side = Math.sign(S.x);
    if (Math.abs(S.vx * S.psi) > 3 && S.safe <= 0) crash(side * 8.3, 0, Math.abs(S.vx * S.psi));
    S.x = side * 7.45; S.lat = 0; S.psi = 0; S.vy *= -0.25; S.r *= 0.3;
    emit(side * 8.3, 0.7, 0, 1, 2);
  }
  updateTraffic(forward);
  S.safe -= DT; S.timer -= DT;
  S.score += forward * DT * (forward > 25 ? Math.max(1, S.combo) : 0);
}

function crash(x, z, impact) {
  S.damage = Math.min(100, S.damage + impact * 0.8);
  S.combo = 0; S.timer = 0; S.safe = 0.8; S.chain = 0; S.stop = 0.08;
  S.shake = Math.min(1, 0.3 + impact / 25);
  S.score = 0;
  const repair = Math.min(save.cash, 50); save.cash -= repair; persist();
  emit(x, 0.7, z, 45, 7); burst(180, 0.6, 0.9);
  feed(`Crash! Score and multiplier reset. Repairs -$${repair}`);
}
function feed(text) { $('feed').textContent = text; clearTimeout(feed.id); feed.id = setTimeout(() => { $('feed').textContent = ''; }, 2000); }

const MISSIONS = [['Near misses', 'misses', 8, 800], ['Seconds above 220 km/h', 'fast', 15, 1000], ['Reach combo x', 'combo', 10, 1500], ['Metres without a crash', 'clean', 3000, 1200]];
const mission = { misses: 0, fast: 0, combo: 1, clean: 0 };
function updateMission(dt) {
  save.mission ??= 0; save.best ??= { score: 0, speed: 0, clean: 0 };
  const [name, key, goal, pay] = MISSIONS[save.mission % MISSIONS.length];
  mission.combo = S.combo; if (S.vx > 61) mission.fast += dt;
  mission.clean = S.safe > 0 ? 0 : mission.clean + S.vx * dt;
  for (const [k, v] of [['score', S.score], ['speed', S.vx * 3.6], ['clean', mission.clean]]) save.best[k] = Math.max(save.best[k], Math.floor(v));
  if (mission[key] >= goal) { save.cash += pay; save.mission++; Object.assign(mission, { misses: 0, fast: 0, clean: 0 }); feed(`Mission complete +$${pay}`); persist(); }
  $('mission').textContent = `${name} ${key === 'combo' ? goal : `${Math.floor(mission[key])}/${goal}`} for $${pay}. Best ${save.best.score.toLocaleString('en')} pts, ${save.best.speed} km/h, ${save.best.clean} m clean`;
}
function updateTraffic(forward) {
  for (const t of traffic) {
    let want = t.cruise;
    for (const o of traffic) if (o !== t && (o.lane === t.lane || o.next === t.lane) && o.z < t.z && t.z - o.z < 20) want = Math.min(want, o.speed - (t.z - o.z < 9 ? 4 : 0));
    const dx = S.x - t.x, ahead = -t.z; // positive: traffic is ahead of the player
    if (Math.abs(dx) < 2.2) {
      if (ahead < 0 && ahead > -20 && forward > t.speed) want += 3;
      if (ahead < 0 && ahead > -28 && forward < t.speed) want = Math.min(want, forward - 2);
      if (ahead > 0 && ahead < 14 && forward < t.speed) want = Math.min(want, forward - 1);
    }
    t.speed += clamp(want - t.speed, -18 * DT, 3 * DT);
    if (t.signal > 0) {
      t.signal -= DT;
      if (t.signal <= 0) { if (laneClear(t, t.next)) t.lane = t.next; else t.next = t.lane; }
    } else if (t.lane === t.next && Math.abs(t.x - LANES[t.lane]) < 0.05 && Math.random() < DT * (t.truck ? 0.01 : t.hot ? 0.45 : want < t.cruise ? 0.5 : 0.04)) {
      const lane = t.lane + (Math.random() < 0.5 ? -1 : 1);
      if (lane >= 0 && lane < 4 && laneClear(t, lane)) { t.next = lane; t.signal = 1.3; }
    }
    t.x += clamp(LANES[t.lane] - t.x, -2.2 * DT, 2.2 * DT);
    const before = t.z;
    t.z += (forward - t.speed) * DT;
    const gapX = Math.abs(S.x - t.x);
    if (gapX < 1.85 && Math.abs(t.z) < t.half) {
      const side = Math.sign(S.x - t.x) || 1, impact = Math.abs(forward - t.speed) + Math.abs(S.vy) + 4;
      if (S.safe <= 0) {
        crash((S.x + t.x) / 2, t.z / 2, impact);
        S.vx = lerp(S.vx, t.speed, 0.6); S.r += side * 0.5;
      }
      if (Math.abs(t.z) > t.half - 1.1) { const dir = Math.sign(t.z) || -1; t.z = dir * (t.half + 0.05); if (dir < 0) S.vx = Math.min(S.vx, t.speed); else t.speed = Math.min(t.speed, forward); }
      else S.x = t.x + side * 1.86;
    }
    // Swept near miss: the car crossed the player's position during this step
    if (!t.passed && before <= 0 && t.z > 0) {
      t.passed = true;
      const clear = gapX - 1.8;
      if (clear > 0 && clear < 1.6 && forward - t.speed > 6 && S.safe <= 0) {
        const [label, cash] = clear < 0.5 ? ['INSANE', 600] : clear < 1 ? ['CLOSE CALL', 300] : ['NEAR MISS', 150];
        S.chain++;
        const before2 = S.combo;
        S.combo = Math.min(10, S.chain);
        const bonus = forward > 55 ? 2 : 1; S.score += cash * Math.max(1, S.combo) * bonus; save.cash += cash * bonus; mission.misses++; S.timer = 4; persist();
        feed(`${label} +$${cash * bonus}` + (S.combo > before2 ? `  COMBO x${S.combo}!` : ''));
        burst(700, 0.25, 0.3);
      }
    }
    if (t.z > 45) spawn(t, rand(-330, -260));
    if (t.z < -520) { spawn(t, rand(30, 45)); t.speed = t.cruise = Math.min(t.cruise, forward - 2); }
  }
}

/* ===== VISUALS, CAMERA, HUD ===== */
let fps = 60, slowFor = 0, lowRes = false;
let photo = false, photoAngle = 0.6, lean = 0, gradeOn = true;
const camVel = { x: 0, z: 0 };
const camPos = new THREE.Vector3(0, 3, 8), goal = new THREE.Vector3(), look = new THREE.Vector3();
function render(dt) {
  player.root.position.x = S.x; player.root.rotation.y = -S.psi;
  player.body.position.y = S.y; player.body.rotation.set(S.pitch * 1.5, 0, S.roll * 1.5);
  player.wheels.forEach(w => { w.spin.rotation.x = -S.spin / RADIUS; });
  playerBrake.color.setRGB(keys.KeyS || keys.ArrowDown || touch.brake ? 7 : 2.2, 0, 0.004);
  const blink = performance.now() % 600 < 300;
  let wheelCount = 0;
  for (const t of traffic) {
    const far = t.z < -85 && !t.truck;
    t.car.root.position.set(t.x, 0, t.z); t.car.root.visible = !far && t.z < 30 && t.z > -300;
    if (t.impostor) { t.impostor.visible = far; t.impostor.position.set(t.x, 0.8, t.z); }
    t.car.blinkers.forEach((b, i) => { b.visible = blink && t.signal > 0 && (t.next > t.lane) === (i === 1); });
    t.spin = (t.spin || 0) - (paused ? 0 : t.speed * dt / RADIUS);
    if (t.car.root.visible && !t.modeled) for (const w of t.car.wheels) {
      wheelDummy.position.set(t.x + w.hub.position.x, 0.34, t.z + w.hub.position.z); wheelDummy.rotation.set(t.spin, 0, 0); wheelDummy.updateMatrix();
      tyreBatch.setMatrixAt(wheelCount, wheelDummy.matrix); rimBatch.setMatrixAt(wheelCount++, wheelDummy.matrix);
    }
  }
  tyreBatch.count = rimBatch.count = wheelCount;
  tyreBatch.instanceMatrix.needsUpdate = rimBatch.instanceMatrix.needsUpdate = true;
  lampDistance += paused || S.waiting ? 0 : S.vx * dt; bakedLight.offset.y = (lampDistance / 32) % 1;
  roadMap.offset.y = roughMap.offset.y = (S.spin / 12) % 1;
  asphaltNormal.offset.y = (S.spin / 4) % 1;
  roadMat.roughness = lerp(1, 0.75, tune.wet); roadMat.envMapIntensity = 0.25;
  model?.wheels.forEach(w => { w.spin.rotation.x = -S.spin / w.radius; w.hub.rotation.y = w.front ? player.wheels[0].hub.rotation.y : 0; });
  model?.lamps.forEach(m => { m.emissiveIntensity = keys.KeyS || keys.ArrowDown || touch.brake ? 5 : 1.6; });
  if (!paused && !S.waiting) updateMission(dt);
  tunnel.position.z += paused || S.waiting ? 0 : S.vx * dt; if (tunnel.position.z > 320) tunnel.position.z = -1600;
  const travel = paused || S.waiting ? 0 : S.vx * dt;
  scroll(travel, performance.now() / 1000);
  updateSigns(travel);
  if (bloomPass) bloomPass.strength = tune.bloom;
  gantries.forEach(g => { g.position.z += travel; if (g.position.z > 20) g.position.z -= 560; });
  wetUniforms.uWet.value = tune.wet; wetUniforms.uScroll.value = (S.spin * 0.35) % 512; sky.position.copy(camera.position);
  poles.forEach(p => { p.position.z += travel; if (p.position.z > 25) p.position.z -= 384; });
  for (const p of sparks) {
    if (p.life <= 0) continue;
    p.life -= dt; p.v.y -= 9.8 * dt;
    p.m.position.addScaledVector(p.v, dt); p.m.visible = p.life > 0;
  }

  S.shake = Math.max(0, S.shake - dt * 1.8);
  const rumble = Math.abs(S.x) > 6.6 ? 0.025 : 0, amp = S.shake * S.shake * 0.5 + rumble;
  const offsets = [[0, tune.camHeight, 8.3, 1], [0, 1.45, -0.9, -20], [0, 0.65, -2.75, -20], [-0.35, 1.18, 0.1, -20]][view];
  const step = Math.min(dt, 1 / 30), spring = (p, v, to, freq, damp) => { camVel[v] += ((to - p) * freq * freq - camVel[v] * 2 * damp * freq) * step; return p + camVel[v] * step; };
  if (photo) { // orbit the parked car
    photoAngle += ((keys.KeyD ? 1 : 0) - (keys.KeyA ? 1 : 0)) * 0.02;
    camera.position.set(S.x + Math.sin(photoAngle) * 6, 1.3, Math.cos(photoAngle) * 6);
    camera.lookAt(S.x, 0.7, 0);
  } else if (view === 0) {
    if (Math.abs(camPos.x - S.x) > 5) { camPos.x = S.x; camVel.x = 0; }
    camPos.x = clamp(spring(camPos.x, 'x', S.x, 5, 0.85), S.x - 1.7, S.x + 1.7); // lags, then swings through
    camPos.z = spring(camPos.z, 'z', offsets[2] + clamp(S.ax * 0.09, -0.5, 0.6) + clamp(S.vx / 90, 0, 1) * 0.3, 4, 0.9);
    camPos.y = offsets[1];
    const t = performance.now() / 1000, hand = paused ? 0 : 0.008; // slight handheld drift
    camera.position.set(camPos.x + Math.sin(t * 1.7) * hand + rand(-amp, amp), camPos.y + Math.sin(t * 2.3) * hand + rand(-amp, amp), camPos.z);
    camera.lookAt(camPos.x + (S.x - camPos.x) * 0.35, 0.6, -12);
  } else {
    camPos.set(S.x + offsets[0], offsets[1], offsets[2]);
    camera.position.set(camPos.x + rand(-amp, amp), camPos.y + rand(-amp, amp), camPos.z);
    camera.lookAt(camPos.x + Math.sin(S.psi) * 20, camPos.y - 0.2, offsets[3]);
  }
  lean = lerp(lean, photo ? 0 : -clamp(S.lat / 9.5, -1, 1) * THREE.MathUtils.degToRad(2.5), Math.min(1, dt * 5));
  camera.rotateZ(lean + rand(-amp, amp) * 0.15);
  const topSpeed = 7800 / 60 * 2 * Math.PI * RADIUS / (RATIOS[5] * FINAL), pace = clamp(S.vx / topSpeed, 0, 1);
  camera.fov = lerp(camera.fov, view === 0 ? 58 + 14 * pace : 60 + 20 * pace, 0.1);
  if (!paused && !S.waiting && pace > 0.8) { const buzz = (pace - 0.8) * 0.06; camera.position.x += rand(-buzz, buzz); camera.position.y += rand(-buzz, buzz); }
  camera.updateProjectionMatrix();
  player.body.visible = plates.visible = view !== 3;
  if (model) model.group.visible = view !== 3; // cockpit view has no modelled interior

  if (audio) {
    const t = audio.ctx.currentTime, base = S.rpm / 30 * car.pitch; // four-cylinder firing frequency
    audio.oscs.forEach((o, i) => o.frequency.setTargetAtTime(base * [1, 0.5, 1.505][i], t, 0.02));
    audio.filter.frequency.setTargetAtTime(300 + S.rpm * 0.25 + S.throttle * 1200, t, 0.05);
    audio.engine.gain.setTargetAtTime(0.06 + S.throttle * 0.07, t, 0.05);
    audio.whine.frequency.setTargetAtTime(1500 + S.boost * 4500, t, 0.05);
    audio.whineGain.gain.setTargetAtTime(S.boost * 0.018, t, 0.05);
    audio.wind.gain.setTargetAtTime(Math.min(0.2, S.vx / 450), t, 0.1);
    audio.scrub.gain.setTargetAtTime(Math.abs(S.ay) / 130, t, 0.03);
    audio.master.gain.setTargetAtTime(muted ? 0 : 0.8, t, 0.05);
  }
  $('cash').textContent = `$${save.cash.toLocaleString('en')}`;
  $('speed').textContent = Math.round(S.vx * 3.6);
  $('gear').textContent = `Gear ${S.gear}`;
  const bar = $('rpm').firstElementChild;
  bar.style.width = `${S.rpm / 78}%`; bar.style.background = S.rpm > 6900 ? '#ff4b3e' : '#eef2f7';
  $('rpm').style.boxShadow = S.rpm > 6900 ? '0 0 16px 4px #ff4b3e' : 'none';
  $('points').textContent = Math.floor(S.score).toLocaleString('en');
  $('combo').textContent = `x${S.combo}`;
  $('timer').style.width = `${Math.max(0, S.timer) * 30}px`;
  $('status').textContent = `${Math.round(S.rpm)} rpm, boost ${Math.round(S.boost * 100)}%, damage ${Math.round(S.damage)}%`;
  $('vignette').style.opacity = 0.35 + Math.min(0.55, S.vx / 140);
  captureStreet();
  renderer.info.autoReset = false; renderer.info.reset();
  const travelled = paused || S.waiting ? 0 : S.vx * dt;
  effects?.update({ dt: paused ? 0 : dt, speed: S.waiting ? 0 : S.vx, travel: travelled, wheelTurn: travelled / RADIUS, rainAmount: tune.rain });
  moon.position.set(S.x - 5, 14, 4); moon.target.position.set(S.x, 0, -8); renderer.shadowMap.needsUpdate = true;
  if (finalPass) {
    const u = finalPass.uniforms; u.uOn.value = gradeOn ? 1 : 0; u.time.value = paused ? 0 : (performance.now() * 0.37) % 1000;
    for (const k of ['exposure', 'teal', 'warm', 'contrast', 'vignette', 'grain']) u[k].value = tune[k];
  }
  if (effects) effects.focus.enabled = photo || paused || (S.waiting && !$('garage').hidden); // depth of field never while driving
  renderReflection();
  composer ? composer.render() : renderer.render(scene, camera);
  if (dt > 0) fps = lerp(fps, 1 / dt, 0.05);
  if (fps < 45 && !lowRes && (slowFor += dt) > 4) { lowRes = true; renderer.setPixelRatio(1); composer?.setPixelRatio(1); }
  $('help').textContent = `W/S drive, A/D steer, C camera, G garage, V photo mode, B grade ${gradeOn ? 'on' : 'off'}, R reset. ${Math.round(fps)} fps, ${renderer.info.render.calls} draw calls`;
}

[player, ...traffic.map(t => t.car)].forEach(c => c.wheels.forEach(w => { w.spin.userData.wheel = true; }));
const effects = composer && !mobile ? createEffects({ renderer, scene, camera, player, traffic, poles, signLights }) : null;
if (effects) { composer.insertPass(effects.occlusion, 1); composer.insertPass(effects.volume, 2); composer.insertPass(effects.blur, 3); composer.insertPass(effects.focus, 3); addEventListener('resize', () => effects.resize()); }

road.receiveShadow = true;
[player.root, ...traffic.map(t => t.car.root)].forEach(root => root.traverse(o => { if (o.isMesh && !o.material.transparent) o.castShadow = o.receiveShadow = true; }));
tyreBatch.castShadow = true;
weather(playerPaint, 0.04, 0.3, 0.55); trafficPaints.forEach(p => weather(p, 0.07, 0.4, 0.6));

$('vignette').style.display = 'none'; // the grade pass draws it now

/* ===== MAIN LOOP ===== */
reset();
let last = performance.now(), acc = 0;
renderer.setAnimationLoop(now => {
  const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
  last = now;
  if (!paused) {
    if (S.stop > 0) S.stop -= dt; else acc += dt;
    while (acc >= DT) { step(); acc -= DT; }
  }
  render(paused ? 0 : dt);
});
