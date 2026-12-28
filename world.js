// Storefronts, surface wear and contact-hardening shadows
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// Soft shadows that blur more the further they are from whatever casts them (PCSS). Must run before compiling.
THREE.ShaderChunk.shadowmap_pars_fragment = THREE.ShaderChunk.shadowmap_pars_fragment
  .replace('float getShadow( sampler2D', `float pcss(sampler2D map, vec2 uv, float z) {
    float turn = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) * 6.283, blocker = 0.0, count = 0.0, lit = 0.0;
    for (int i = 0; i < 12; i++) { float a = float(i) * 2.39996 + turn; float d = unpackRGBAToDepth(texture2D(map, uv + vec2(cos(a), sin(a)) * sqrt((float(i) + 0.5) / 12.0) * 0.008));
      if (d < z) { blocker += d; count += 1.0; } }
    if (count < 0.5) return 1.0;
    float radius = clamp((z - blocker / count) * 0.16, 0.0006, 0.009);
    for (int i = 0; i < 16; i++) { float a = float(i) * 2.39996 + turn;
      lit += step(z, unpackRGBAToDepth(texture2D(map, uv + vec2(cos(a), sin(a)) * sqrt((float(i) + 0.5) / 16.0) * radius))); }
    return lit / 16.0;
  }
  float getShadow( sampler2D`)
  .replace('if ( frustumTest ) {', 'if ( frustumTest ) { return pcss(shadowMap, shadowCoord.xy, shadowCoord.z); }\n if ( false ) {');

// Surface wear: patchy colour and roughness, plus dirt rising from the ground
export function weather(material, patch = 0.14, dirt = 0.35, dirtHeight = 1.1) {
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, { uPatch: { value: patch }, uDirt: { value: dirt }, uHeight: { value: dirtHeight } });
    shader.vertexShader = 'varying vec3 vWear;\n' + shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n vWear = position;');
    shader.fragmentShader = `uniform float uPatch, uDirt, uHeight; varying vec3 vWear;
      float wearHash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
      float wearNoise(vec3 p) { vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
        return mix(mix(mix(wearHash(i), wearHash(i + vec3(1,0,0)), f.x), mix(wearHash(i + vec3(0,1,0)), wearHash(i + vec3(1,1,0)), f.x), f.y),
                   mix(mix(wearHash(i + vec3(0,0,1)), wearHash(i + vec3(1,0,1)), f.x), mix(wearHash(i + vec3(0,1,1)), wearHash(i + vec3(1,1,1)), f.x), f.y), f.z); }
    ` + shader.fragmentShader
      .replace('#include <color_fragment>', `#include <color_fragment>
        float wear = wearNoise(vWear * 0.9) * 0.65 + wearNoise(vWear * 3.7) * 0.35;
        float grime = smoothstep(uHeight, 0.0, vWear.y) * (0.5 + wearNoise(vWear * 6.0));
        diffuseColor.rgb *= 1.0 + (wear - 0.5) * uPatch * 2.0;
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.045, 0.035, 0.025), clamp(grime * uDirt, 0.0, 0.8));`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n roughnessFactor = clamp(roughnessFactor + (wear - 0.5) * uPatch + grime * uDirt * 0.5, 0.03, 1.0);');
  };
  material.needsUpdate = true;
  return material;
}

const std = (color, extra) => new THREE.MeshStandardMaterial({ color, roughness: 0.8, ...extra });
function shopTexture() {
  const c = document.createElement('canvas'); c.width = 256; c.height = 128;
  const g = c.getContext('2d'), f = g.createLinearGradient(0, 0, 0, 128);
  f.addColorStop(0, '#ffd9a0'); f.addColorStop(1, '#5a3418'); g.fillStyle = f; g.fillRect(0, 0, 256, 128);
  for (let y = 34; y < 90; y += 24) for (let x = 6; x < 250; x += 11) { g.fillStyle = `hsl(${Math.random() * 360},45%,${25 + Math.random() * 30}%)`; g.fillRect(x, y - 12 - Math.random() * 6, 8, 16); }
  g.fillStyle = '#1c100a';
  for (const x of [60, 175]) { g.beginPath(); g.arc(x, 66, 11, 0, 7); g.fill(); g.fillRect(x - 15, 76, 30, 52); }
  for (let x = 0; x <= 256; x += 64) g.fillRect(x - 2, 0, 4, 128);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

// One building per sign, front facing +z. Parts are merged by material to keep draw calls low.
export function buildPlaces(colors) {
  const shop = shopTexture();
  const trim = weather(std(0xd9cfc0)), dark = std(0x15141a, { roughness: 0.45, metalness: 0.5 });
  const paving = weather(std(0x57535a), 0.2, 0);
  const inside = std(0x000000, { emissive: 0xffffff, emissiveMap: shop, emissiveIntensity: 1.1, roughness: 0.15 });
  const rooms = [[0xffc878, 1.3], [0x9fd8ff, 0.55], [0x14131c, 1]].map(([c, i]) => std(0x05050a, { emissive: c, emissiveIntensity: i, roughness: 0.2 }));
  const walls = [0xc97f86, 0xd8c7a8, 0x4f8f8b, 0x3d3552, 0xc9855a, 0x7a9cb8];
  return walls.map((color, type) => {
    const wall = weather(std(color), 0.16, 0.5, 1.6), accent = std(colors[type], { roughness: 0.55 }), bins = new Map();
    const put = (mat, geo, x, y, z) => { if (!bins.has(mat)) bins.set(mat, []); bins.get(mat).push(geo.translate(x, y, z)); };
    const block = (mat, w, h, d, x, y, z) => put(mat, new THREE.BoxGeometry(w, h, d), x, y, z);
    const pole = (mat, r, h, x, y, z) => put(mat, new THREE.CylinderGeometry(r, r, h, 10), x, y, z);
    const high = [7.6, 6, 6.2, 6.8, 6.4, 7][type];
    block(paving, 10.4, 0.4, 7, 0, -0.2, -0.8);
    block(wall, 9, high, 3.6, 0, high / 2, -2.2);
    for (const y of [3.45, 5.15, high]) block(trim, 9.25, 0.14, 3.85, 0, y, -2.2); // ledges and parapet
    for (const x of [-4.45, -1.5, 1.5, 4.45]) block(trim, 0.22, high, 0.16, x, high / 2, -0.38);
    block(dark, 6.1, 1.65, 0.12, 0, 4.3, -0.14); // sign box
    for (let y = 5.95; y < high - 0.4; y += 1.4) for (let x = -3.6; x <= 3.7; x += 1.45) {
      block(dark, 0.92, 1.02, 0.06, x, y, -0.39); block(rooms[Math.floor(Math.random() * 3)], 0.76, 0.86, 0.05, x, y, -0.36); block(trim, 1.02, 0.09, 0.2, x, y - 0.56, -0.34);
    }
    for (const x of [-2.9, 2.9]) { block(dark, 2.75, 2.45, 0.1, x, 1.45, -0.4); block(inside, 2.55, 2.25, 0.06, x, 1.45, -0.34); }
    block(dark, 1.4, 2.7, 0.12, 0, 1.35, -0.4); block(inside, 1.05, 2.3, 0.05, 0, 1.2, -0.32); pole(trim, 0.035, 0.5, 0.38, 1.25, -0.25);
    block(dark, 1.1, 0.6, 0.9, -2.6, high + 0.35, -2.4); pole(dark, 0.45, 1.1, 2.7, high + 0.6, -2.6); // roof plant
    const awning = (x, w) => { for (let i = 0; i < w / 0.4; i++) put(i % 2 ? trim : accent, new THREE.BoxGeometry(0.4, 0.07, 1.25).rotateX(0.38), x - w / 2 + 0.2 + i * 0.4, 2.95, 0.12); };
    if (type === 0) { awning(0, 8.8); block(trim, 1.6, 1.4, 0.5, 0, high + 0.7, -0.6); block(accent, 0.3, 2.4, 0.4, 0, high + 1.1, -0.5); } // diner frontage
    if (type === 1) { for (const [w, y] of [[5, 0.5], [3, 1.3], [1.2, 2.1]]) block(wall, w, y, 0.8, 0, high + y / 2, -0.9); // art deco hotel
      for (const x of [-0.45, 0, 0.45]) block(accent, 0.14, 2.6, 0.14, x, high + 1.3, -0.4); awning(0, 2.4); }
    if (type === 2) { awning(-2.9, 2.8); awning(2.9, 2.8); // cafe with terrace
      for (const x of [-3.2, 3.2]) { pole(dark, 0.04, 2.1, x, 1.05, 1.5); put(accent, new THREE.ConeGeometry(0.95, 0.4, 16), x, 2.2, 1.5); pole(trim, 0.45, 0.06, x, 0.75, 1.5);
        for (const s of [-0.7, 0.7]) { block(dark, 0.38, 0.08, 0.38, x + s, 0.45, 1.5); block(dark, 0.06, 0.55, 0.38, x + s * 1.27, 0.7, 1.5); pole(dark, 0.03, 0.45, x + s, 0.22, 1.5); } } }
    if (type === 3) { block(dark, 2.6, 0.18, 1.8, 0, 2.95, 0.5); block(accent, 2.6, 0.06, 0.06, 0, 2.95, 1.42); // club entrance with rope line
      for (const x of [-1.25, 1.25]) { pole(trim, 0.05, 2.9, x, 1.45, 1.3); for (const z of [0.4, 2.3]) pole(trim, 0.045, 1, x * 1.5, 0.5, z); block(accent, 0.05, 0.05, 1.9, x * 1.5, 0.95, 1.35); } }
    if (type === 4) { block(trim, 9.2, 0.14, 1.3, 0, 3.4, 0.2); for (let x = -4.4; x <= 4.4; x += 0.4) pole(dark, 0.022, 0.85, x, 3.9, 0.78); // motel walkway
      block(accent, 9.2, 0.07, 0.07, 0, 4.35, 0.78); for (const x of [-4.4, -1.5, 1.5, 4.4]) pole(trim, 0.07, 3.4, x, 1.7, 0.72); }
    if (type === 5) { awning(0, 8.8); for (let i = 0; i < 4; i++) put(i % 2 ? trim : accent, new THREE.SphereGeometry(0.5, 16, 12).scale(0.55, 2.3, 0.1).rotateZ((i - 1.5) * 0.07), 3.0 + i * 0.45, 1.15, 0.25); } // surf shop
    const group = new THREE.Group();
    for (const [mat, list] of bins) { const mesh = new THREE.Mesh(mergeGeometries(list), mat); mesh.receiveShadow = true; group.add(mesh); list.forEach(g => g.dispose()); }
    return group;
  });
}
