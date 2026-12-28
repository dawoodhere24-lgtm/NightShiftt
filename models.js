// Loads the .glb cars: orient, scale, merge by material (few draw calls), split out spinning wheels
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// yaw turns the nose to -z. paint / wheel are matched against "material|node names".
export const MODELS = [
  { file: 'bmw_m4_csl', yaw: 0, length: 4.8, paint: /^Metal1Mtl\|/, wheel: /^(Tire1|Rim1|Rotors1|InnerRotor1)Mtl\|/ },
  { file: 'nissan_gtr_r35_nismo', yaw: Math.PI, length: 4.7, paint: /^nismo_gtr_paint\|/, wheel: /^(generic_tire|nismo_gtr_rim)/ },
  { file: '2022_porsche_911_gt3_992', yaw: Math.PI, length: 4.57, paint: /^[^|]*2022Paint/, wheel: /Wheel1A/i },
  { file: 'toyota_supra_mk4', yaw: Math.PI, length: 4.52, paint: /^esta80\|/, wheel: /wheel(?!.*steer)|1disk/i },
  { file: 'free_lamborghini_revuelto', yaw: Math.PI, length: 4.95, paint: /^Body\|/, wheel: /^(Tire|material|Brake_rotor)\|/ },
  { file: 'mersedes_cls63', yaw: 0, length: 5.0, paint: /^PAINT\|/, wheel: /^(WHEELS_|TIRES)/ }
];
const LAMP = /tail|light|RED_GLASS|^Ln\d|fanali|faro|fari/i;
const flat = new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.45, roughness: 0.45 }); // all plain traffic parts
// Traffic: wheels stay part of the body, so each car is only a few draw calls
const still = /$^/;
export const TRAFFIC = [
  { file: 'ac_-_bmw_1m_free', yaw: Math.PI, length: 4.4, paint: /^LIVREA\|/, wheel: still, flat: true, skip: /^(INT_|Chassis)/ },
  { file: 'bmw_i8', yaw: Math.PI, length: 4.7, paint: /^paint\|/, wheel: still, flat: true },
  { file: 'mercedes_190e_evo_1982_3d_model_free', yaw: Math.PI, length: 4.45, paint: /^Car_body_color/, wheel: still, flat: true },
  { file: 'cliffs_mercedes_v8_biturbo', yaw: Math.PI, length: 4.6, paint: /^body\|/, wheel: still, flat: true },
  { file: 'old_truck', yaw: Math.PI, length: 7.6, paint: still, wheel: still, truck: true }
];
const tint = new THREE.MeshStandardMaterial({ name: 'tint', color: 0x030406, roughness: 0.04, metalness: 0.9, envMapIntensity: 1.4 });
const headLamp = new THREE.MeshStandardMaterial({ name: 'headLamp', color: 0xffffff, emissive: 0xeaf2ff, emissiveIntensity: 2.2, roughness: 0.1 });
const tailLamp = () => new THREE.MeshStandardMaterial({ name: 'tailLamp', color: 0x330000, emissive: 0xff0500, emissiveIntensity: 1.6, roughness: 0.2 });
// The CLS file ships with every material plain grey, so give each one its real finish by name
const finish = (color, metalness, roughness) => new THREE.MeshStandardMaterial({ color, metalness, roughness });
const gloss = finish(0x050506, 0.5, 0.25), rubber = finish(0x0a0a0b, 0, 0.9), chromed = finish(0xe4e8ee, 1, 0.12), silver = finish(0x8a9098, 0.9, 0.35);
const CLS_FINISH = { PLASTIC: gloss, SOLID_BLACK: gloss, GRILLE: gloss, CARBON: gloss, METAL_PIANO: gloss, Material_44: gloss, WHEELS_BLACK: gloss, RUBBER: rubber, TIRES: rubber,
  METAL_CHROME: chromed, WHEELS_CHROME: chromed, METAL_SATIN: silver, METAL_GREY: silver, Gar_alu: silver, WHEELS_FACE: silver, WHEELS_METAL: silver };

export function prepare(scene, info, paint) {
  scene.rotation.y = info.yaw; scene.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(scene), size = bounds.getSize(new THREE.Vector3()), mid = bounds.getCenter(new THREE.Vector3());
  const scale = info.length / size.z, height = size.y * scale;
  const fit = new THREE.Matrix4().makeScale(scale, scale, scale).multiply(new THREE.Matrix4().makeTranslation(-mid.x, -bounds.min.y, -mid.z));
  const bins = new Map(), brake = tailLamp();
  let usedBrake = false;
  scene.traverse(mesh => {
    if (!mesh.isMesh || info.skip?.test(mesh.material.name)) return;
    mesh.geometry.computeBoundingBox();
    const extent = mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld).getSize(new THREE.Vector3());
    if (extent.y < size.y * 0.004 && extent.x > size.x * 0.7 && extent.z > size.z * 0.7) return; // ground plane shipped with a model
    let chain = mesh.material.name || ''; chain += '|';
    for (let o = mesh; o && o !== scene; o = o.parent) chain += o.name + ' ';
    // compressed models store packed integers: unpack to floats before transforming
    const unpacked = new THREE.BufferGeometry();
    for (const name of ['position', 'normal', 'uv']) {
      const a = mesh.geometry.attributes[name]; if (!a) continue;
      const data = new Float32Array(a.count * a.itemSize);
      for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) data[i * a.itemSize + k] = [a.getX, a.getY, a.getZ][k].call(a, i);
      unpacked.setAttribute(name, new THREE.BufferAttribute(data, a.itemSize));
    }
    unpacked.setIndex(mesh.geometry.index);
    const source = unpacked.index ? unpacked.toNonIndexed() : unpacked;
    source.applyMatrix4(new THREE.Matrix4().multiplyMatrices(fit, mesh.matrixWorld));
    const pos = source.attributes.position, nor = source.attributes.normal || (source.computeVertexNormals(), source.attributes.normal), uv = source.attributes.uv;
    const isPaint = info.paint.test(chain), isWheel = info.wheel.test(chain) && !/caliper|tormoz|steering/i.test(chain), isLamp = LAMP.test(mesh.material.name), name = mesh.material.name;
    const isGlass = /glass|window|vetri/i.test(name) && !/gauge/i.test(name);
    const own = info.file === 'mersedes_cls63' ? CLS_FINISH[name] : null;
    for (let i = 0; i + 2 < pos.count; i += 3) {
      const x = (pos.getX(i) + pos.getX(i + 1) + pos.getX(i + 2)) / 3, y = (pos.getY(i) + pos.getY(i + 1) + pos.getY(i + 2)) / 3, z = (pos.getZ(i) + pos.getZ(i + 1) + pos.getZ(i + 2)) / 3;
      const spin = isWheel && y < height * 0.65 && Math.abs(z) > info.length * 0.15;
      const part = spin ? `${x < 0 ? 0 : 1}${z < 0 ? 0 : 1}` : 'body';
      let material = isPaint ? paint : own || mesh.material;
      // lamps and lamp lenses: red at the back, white at the front; every other window is black tint
      const end = Math.abs(z) > info.length * 0.34 && y > 0.3 && y < height * 0.72;
      if (!isPaint && !spin && !info.truck && end && (isLamp || isGlass)) { material = z > 0 ? brake : headLamp; usedBrake ||= z > 0; }
      else if (isGlass && !isPaint) material = tint;
      let shade = null;
      if (info.flat && !isPaint && material === mesh.material) { shade = material.map ? new THREE.Color(0x151518) : material.color || new THREE.Color(0x151518); material = flat; }
      const key = part + material.uuid;
      if (!bins.has(key)) bins.set(key, { part, material, p: [], n: [], u: [], c: [] });
      const bin = bins.get(key);
      for (let v = i; v < i + 3; v++) {
        bin.p.push(pos.getX(v), pos.getY(v), pos.getZ(v)); bin.n.push(nor.getX(v), nor.getY(v), nor.getZ(v));
        if (shade) bin.c.push(shade.r, shade.g, shade.b);
        if (isPaint) bin.u.push(pos.getX(v) + pos.getZ(v), pos.getY(v) + pos.getZ(v)); else bin.u.push(uv ? uv.getX(v) : 0, uv ? uv.getY(v) : 0);
      }
    }
    source.dispose();
  });
  const group = new THREE.Group(), parts = {};
  for (const bin of bins.values()) {
    const g = new THREE.BufferGeometry();
    for (const [name, data, n] of [['position', bin.p, 3], ['normal', bin.n, 3], ['uv', bin.u, 2]]) g.setAttribute(name, new THREE.Float32BufferAttribute(data, n));
    if (bin.c.length) g.setAttribute('color', new THREE.Float32BufferAttribute(bin.c, 3));
    (parts[bin.part] ??= []).push(new THREE.Mesh(g, bin.material));
  }
  const wheels = [];
  for (const [part, meshes] of Object.entries(parts)) {
    if (part === 'body') { group.add(...meshes); continue; }
    const box = new THREE.Box3(); meshes.forEach(m => { m.geometry.computeBoundingBox(); box.union(m.geometry.boundingBox); });
    const centre = box.getCenter(new THREE.Vector3()), hub = new THREE.Group(), spin = new THREE.Group();
    meshes.forEach(m => m.geometry.translate(-centre.x, -centre.y, -centre.z));
    spin.add(...meshes); spin.userData.wheel = true; hub.add(spin); hub.position.copy(centre); group.add(hub);
    wheels.push({ hub, spin, front: centre.z < 0, radius: (box.max.y - box.min.y) / 2 || 0.34 });
  }
  group.traverse(o => { if (o.isMesh && !o.material.transparent) o.castShadow = o.receiveShadow = true; });
  return { group, wheels, lamps: usedBrake ? [brake] : [], height };
}
