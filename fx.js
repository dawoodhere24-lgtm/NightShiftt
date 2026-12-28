// Volumetric light, rain and velocity-buffer motion blur
import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

const quadVertex = 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
// Light reaching a point from headlights, street lamps and signs (shared by fog and rain)
const BEAMS = `
uniform vec3 uHead[2], uLamp[6], uSign[4], uSignColor[4];
vec3 beams(vec3 p) {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < 2; i++) { vec3 d = p - uHead[i]; float ahead = -d.z, spread = length(d.xy + vec2(0.0, ahead * 0.04));
    if (ahead > 0.0) sum += vec3(0.6, 0.75, 1.0) * smoothstep(0.25 + ahead * 0.13, 0.0, spread) * exp(-ahead * 0.07) * 1.6; }
  for (int i = 0; i < 6; i++) { vec3 d = p - uLamp[i]; float below = -d.y;
    if (below > 0.0) sum += vec3(1.0, 0.6, 0.25) * smoothstep(0.3 + below * 0.38, 0.0, length(d.xz)) * (1.2 / (1.0 + below * below * 0.05)); }
  for (int i = 0; i < 4; i++) { vec3 d = p - uSign[i]; sum += uSignColor[i] * 1.6 / (1.0 + dot(d, d) * 0.45); }
  return sum;
}`;

export function createEffects({ renderer, scene, camera, player, traffic, poles, signLights }) {
  const target = (w, h, extra) => new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, ...extra });
  const w = innerWidth >> 1, h = innerHeight >> 1;
  const depthTarget = target(w, h, { depthTexture: new THREE.DepthTexture(w, h) }), velocityTarget = target(w, h), fogTarget = target(w, h);
  const depth = { value: depthTarget.depthTexture }, time = { value: 0 }, scroll = { value: 0 };
  const lights = { uHead: { value: [new THREE.Vector3(), new THREE.Vector3()] }, uLamp: { value: Array.from({ length: 6 }, () => new THREE.Vector3()) },
    uSign: { value: Array.from({ length: 4 }, () => new THREE.Vector3()) }, uSignColor: { value: Array.from({ length: 4 }, () => new THREE.Color()) } };
  const shader = (fragmentShader, uniforms) => new THREE.ShaderMaterial({ vertexShader: quadVertex, fragmentShader, uniforms, depthTest: false, depthWrite: false });
  const inverse = new THREE.Matrix4(), viewProj = new THREE.Matrix4(), previous = new THREE.Matrix4(), shift = new THREE.Matrix4();

  const march = new FullScreenQuad(shader(`
    uniform sampler2D tDepth; uniform mat4 uInverse; uniform vec3 uCamera; uniform float uTime, uScroll; varying vec2 vUv;
    ${BEAMS}
    float hash(vec3 p) { return fract(sin(dot(p, vec3(17.1, 113.5, 71.7))) * 43758.5453); }
    float noise(vec3 p) { vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f); float r = 0.0;
      for (int k = 0; k < 8; k++) { vec3 o = vec3(float(k & 1), float((k >> 1) & 1), float((k >> 2) & 1)); vec3 m = mix(1.0 - f, f, o); r += hash(i + o) * m.x * m.y * m.z; }
      return r; }
    void main() {
      vec4 world = uInverse * vec4(vUv * 2.0 - 1.0, texture2D(tDepth, vUv).x * 2.0 - 1.0, 1.0);
      vec3 ray = world.xyz / world.w - uCamera; float len = min(length(ray), 70.0); vec3 dir = normalize(ray);
      float stepSize = len / 24.0, start = hash(vec3(gl_FragCoord.xy, fract(uTime)));
      vec3 sum = vec3(0.0);
      for (int i = 0; i < 24; i++) {
        vec3 p = uCamera + dir * (float(i) + start) * stepSize;
        float fog = 0.35 + 1.3 * noise(vec3(p.x, p.y * 1.6, p.z - uScroll) * 0.18 + vec3(uTime * 0.12, 0.0, 0.0));
        sum += beams(p) * fog * exp(-max(p.y - 6.0, 0.0) * 0.4) * stepSize;
      }
      gl_FragColor = vec4(sum * 0.022, 1.0);
    }`, { tDepth: depth, uInverse: { value: inverse }, uCamera: { value: camera.position }, uTime: time, uScroll: scroll, ...lights }));

  const combine = new FullScreenQuad(shader(`
    uniform sampler2D tDiffuse, tFog; uniform vec2 texel; uniform float amount; varying vec2 vUv;
    void main() { vec3 fog = vec3(0.0);
      for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) fog += texture2D(tFog, vUv + vec2(float(x), float(y)) * texel * 1.5).rgb;
      gl_FragColor = vec4(texture2D(tDiffuse, vUv).rgb + fog / 9.0 * amount, 1.0); }`,
    { tDiffuse: { value: null }, tFog: { value: fogTarget.texture }, texel: { value: new THREE.Vector2(1 / w, 1 / h) }, amount: { value: 1 } }));

  // Velocity of the scrolling world: rebuild each pixel's position, then project it with last frame's matrices
  const worldVelocity = new FullScreenQuad(shader(`
    uniform sampler2D tDepth; uniform mat4 uInverse, uPrevious; varying vec2 vUv;
    void main() { vec4 world = uInverse * vec4(vUv * 2.0 - 1.0, texture2D(tDepth, vUv).x * 2.0 - 1.0, 1.0);
      vec4 prev = uPrevious * vec4(world.xyz / world.w, 1.0);
      gl_FragColor = vec4(vUv - (prev.xy / prev.w * 0.5 + 0.5), 0.0, 1.0); }`, { tDepth: depth, uInverse: { value: inverse }, uPrevious: { value: previous.clone() } }));

  // Moving objects are drawn over it with their own previous matrices
  const moving = new THREE.Scene(), proxies = new Map(), spinStep = new THREE.Matrix4();
  moving.matrixWorldAutoUpdate = false;
  const velocityMaterial = new THREE.ShaderMaterial({ depthTest: false, depthWrite: false, side: THREE.DoubleSide,
    uniforms: { tDepth: { value: null }, uPrevious: { value: new THREE.Matrix4() }, uSharp: { value: 0 }, size: { value: new THREE.Vector2(w, h) } },
    vertexShader: 'uniform mat4 uPrevious; varying vec4 vNow, vThen; void main() { vNow = projectionMatrix * modelViewMatrix * vec4(position, 1.0); vThen = uPrevious * vec4(position, 1.0); gl_Position = vNow; }',
    fragmentShader: `uniform sampler2D tDepth; uniform float uSharp; uniform vec2 size; varying vec4 vNow, vThen;
      void main() { if (gl_FragCoord.z > texture2D(tDepth, gl_FragCoord.xy / size).x + 0.0004) discard;
        vec2 v = (vNow.xy / vNow.w - vThen.xy / vThen.w) * 0.5; gl_FragColor = vec4(v * (1.0 - uSharp), uSharp, 1.0); }` });
  function track(source, followed, spin) {
    let p = proxies.get(source);
    if (!p) {
      p = new THREE.Mesh(source.geometry, velocityMaterial.clone());
      p.material.uniforms.tDepth = depth; p.matrixAutoUpdate = false; p.last = null; p.frustumCulled = false;
      moving.add(p); proxies.set(source, p);
    }
    p.visible = true; p.geometry = source.geometry; p.matrix.copy(source.matrixWorld); p.matrixWorld.copy(source.matrixWorld);
    const u = p.material.uniforms, now = new THREE.Matrix4().multiplyMatrices(viewProj, source.matrixWorld);
    u.uSharp.value = followed && !spin ? 1 : 0;
    u.uPrevious.value.copy(spin ? now.clone().multiply(spinStep.makeRotationX(spin)) : p.last || now);
    p.last = now;
  }

  // Screen-space ambient occlusion with a 0.5 m radius, computed at half size and blurred
  const aoTarget = target(w, h);
  const ssao = new FullScreenQuad(shader(`
    uniform sampler2D tDepth; uniform mat4 uProj, uUnproj; varying vec2 vUv;
    vec3 at(vec2 uv) { vec4 p = uUnproj * vec4(uv * 2.0 - 1.0, texture2D(tDepth, uv).x * 2.0 - 1.0, 1.0); return p.xyz / p.w; }
    void main() { vec3 p = at(vUv); if (p.z < -60.0) { gl_FragColor = vec4(1.0); return; }
      vec3 n = normalize(cross(dFdx(p), dFdy(p)));
      float turn = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) * 6.283, occ = 0.0;
      for (int i = 0; i < 12; i++) { float a = float(i) * 2.39996 + turn, r = (float(i) + 0.5) / 12.0;
        vec3 dir = normalize(n + vec3(cos(a), sin(a), sin(a * 1.7)) * 0.9); if (dot(dir, n) < 0.0) dir = -dir;
        vec3 s = p + dir * 0.5 * r; vec4 c = uProj * vec4(s, 1.0); vec3 hit = at(c.xy / c.w * 0.5 + 0.5);
        occ += step(s.z + 0.03, hit.z) * smoothstep(1.0, 0.0, abs(p.z - hit.z) / 0.5); }
      gl_FragColor = vec4(vec3(1.0 - occ / 12.0 * smoothstep(60.0, 30.0, -p.z)), 1.0); }`,
    { tDepth: depth, uProj: { value: camera.projectionMatrix }, uUnproj: { value: camera.projectionMatrixInverse } }));
  const shade = new FullScreenQuad(shader(`
    uniform sampler2D tDiffuse, tAo; uniform vec2 texel; varying vec2 vUv;
    void main() { float ao = 0.0; for (int x = -2; x <= 1; x++) for (int y = -2; y <= 1; y++) ao += texture2D(tAo, vUv + (vec2(float(x), float(y)) + 0.5) * texel).r;
      gl_FragColor = vec4(texture2D(tDiffuse, vUv).rgb * mix(1.0, ao / 16.0, 0.85), 1.0); }`,
    { tDiffuse: { value: null }, tAo: { value: aoTarget.texture }, texel: combine.material.uniforms.texel }));
  const occlusion = new Pass();
  occlusion.render = (r, write, read) => {
    r.setRenderTarget(aoTarget); ssao.render(r);
    shade.material.uniforms.tDiffuse.value = read.texture;
    r.setRenderTarget(occlusion.renderToScreen ? null : write); shade.render(r);
  };
  // Depth of field for pause and photo mode: blur grows with distance from the car
  const lensBlur = new FullScreenQuad(shader(`
    uniform sampler2D tDiffuse, tDepth; uniform mat4 uUnproj; uniform float focusAt, aspect; varying vec2 vUv;
    float coc(vec2 uv) { vec4 p = uUnproj * vec4(uv * 2.0 - 1.0, texture2D(tDepth, uv).x * 2.0 - 1.0, 1.0); return clamp(abs(-p.z / p.w - focusAt) / max(-p.z / p.w, 0.1) - 0.12, 0.0, 1.0); }
    void main() { float radius = coc(vUv) * 0.011; vec3 sum = vec3(0.0);
      for (int i = 0; i < 24; i++) { float a = float(i) * 2.39996, d = sqrt((float(i) + 0.5) / 24.0) * radius;
        sum += texture2D(tDiffuse, vUv + vec2(cos(a) / aspect, sin(a)) * d).rgb; }
      gl_FragColor = vec4(sum / 24.0, 1.0); }`,
    { tDiffuse: { value: null }, tDepth: depth, uUnproj: { value: camera.projectionMatrixInverse }, focusAt: { value: 6 }, aspect: { value: 1.7 } }));
  const focus = new Pass(); focus.enabled = false;
  focus.render = (r, write, read) => {
    const u = lensBlur.material.uniforms; u.tDiffuse.value = read.texture; u.aspect.value = camera.aspect;
    u.focusAt.value = Math.hypot(camera.position.x - player.root.position.x, camera.position.y - 0.7, camera.position.z);
    r.setRenderTarget(focus.renderToScreen ? null : write); lensBlur.render(r);
  };
  const volume = new Pass();
  volume.render = (r, write, read) => {
    r.setRenderTarget(fogTarget); march.render(r);
    combine.material.uniforms.tDiffuse.value = read.texture;
    r.setRenderTarget(volume.renderToScreen ? null : write); combine.render(r);
  };
  const smear = new FullScreenQuad(shader(`
    uniform sampler2D tDiffuse, tVelocity; uniform float amount; varying vec2 vUv;
    void main() { vec4 v = texture2D(tVelocity, vUv); vec3 base = texture2D(tDiffuse, vUv).rgb;
      if (v.z > 0.5) { gl_FragColor = vec4(base, 1.0); return; }
      vec2 d = v.xy * amount; d *= min(1.0, 0.06 / max(length(d), 1e-5));
      vec3 sum = vec3(0.0); float total = 0.0;
      for (int i = 0; i < 12; i++) { vec2 at = vUv + d * (float(i) / 11.0 - 0.5);
        float ok = 1.0 - step(0.5, texture2D(tVelocity, at).z); // never smear the followed car into the street
        sum += texture2D(tDiffuse, at).rgb * ok; total += ok; }
      gl_FragColor = vec4(total > 0.0 ? sum / total : base, 1.0); }`,
    { tDiffuse: { value: null }, tVelocity: { value: velocityTarget.texture }, amount: { value: 0 } }));
  const blur = new Pass();
  blur.render = (r, write, read) => {
    smear.material.uniforms.tDiffuse.value = read.texture;
    r.setRenderTarget(blur.renderToScreen ? null : write); smear.render(r);
  };

  // Rain: streaks wrapped in a box ahead of the camera, lit by the same beams
  const drops = new Float32Array(2400 * 6), ends = new Float32Array(2400 * 2);
  for (let i = 0; i < 2400; i++) { const p = [Math.random() * 30 - 15, Math.random() * 12, Math.random() * 45]; drops.set([...p, ...p], i * 6); ends[i * 2 + 1] = 1; }
  const rainGeo = new THREE.BufferGeometry();
  rainGeo.setAttribute('position', new THREE.BufferAttribute(drops, 3)); rainGeo.setAttribute('end', new THREE.BufferAttribute(ends, 1));
  const rain = new THREE.LineSegments(rainGeo, new THREE.ShaderMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    uniforms: { uTime: time, uScroll: scroll, uSpeed: { value: 0 }, amount: { value: 0.6 }, ...lights },
    vertexShader: `attribute float end; uniform float uTime, uScroll, uSpeed, amount; varying vec3 vColor; ${BEAMS}
      void main() { vec3 p = vec3(position.x, mod(position.y - uTime * 14.0, 12.0), mod(position.z + uScroll, 45.0) - 38.0);
        p += vec3(0.0, 0.45, -uSpeed * 0.016) * end;
        vColor = (vec3(0.035, 0.045, 0.07) + beams(p) * 0.6) * amount; gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0); }`,
    fragmentShader: 'varying vec3 vColor; void main() { gl_FragColor = vec4(vColor, 1.0); }' }));
  rain.frustumCulled = false; scene.add(rain);

  const depthOnly = new THREE.MeshBasicMaterial({ colorWrite: false }), hidden = [];
  function update({ dt, speed, travel, wheelTurn, rainAmount }) {
    time.value += dt; scroll.value = (scroll.value + travel) % 900;
    rain.material.uniforms.uSpeed.value = speed; rain.material.uniforms.amount.value = rainAmount;
    camera.updateMatrixWorld(); scene.updateMatrixWorld();
    viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse); inverse.copy(viewProj).invert();
    lights.uHead.value.forEach((v, i) => v.set(player.root.position.x + (i ? 0.6 : -0.6), 0.6, -2.3));
    poles.filter(p => p.position.z < 8).sort((a, b) => b.position.z - a.position.z).slice(0, 6)
      .forEach((p, i) => { const head = p.children[2]; lights.uLamp.value[i].set(head.position.x, 7.3, p.position.z); });
    signLights.slice(0, 4).forEach((l, i) => { lights.uSign.value[i].copy(l.position); lights.uSignColor.value[i].copy(l.color).multiplyScalar(l.intensity / 45); });

    // depth of solid objects only
    scene.traverse(o => { if (o.visible && (o.isSprite || o.isLineSegments || o.material?.transparent)) { o.visible = false; hidden.push(o); } });
    scene.overrideMaterial = depthOnly; renderer.setRenderTarget(depthTarget); renderer.clear(); renderer.render(scene, camera);
    scene.overrideMaterial = null; hidden.forEach(o => { o.visible = true; }); hidden.length = 0;

    if (dt > 0) { // velocity buffer: previous world position = current one minus this frame's scroll
      worldVelocity.material.uniforms.uPrevious.value.copy(previous).multiply(shift.makeTranslation(0, 0, -travel));
      renderer.setRenderTarget(velocityTarget); renderer.clear(); worldVelocity.render(renderer);
      for (const p of proxies.values()) p.visible = false;
      const turn = Math.min(0.3, wheelTurn * 0.5); // half-open shutter, capped so spokes do not alias
      const visit = (o, followed, spinning) => {
        if (!o.visible && !spinning) return;
        if (o.isMesh && !o.material.transparent) track(o, followed, spinning ? turn : 0);
        o.children.forEach(c => visit(c, followed, spinning || c.userData.wheel));
      };
      visit(player.root, true, false);
      for (const t of traffic) if (t.car.root.visible) { visit(t.car.root, false, false); t.car.wheels.forEach(x => visit(x.spin, false, true)); }
      const autoClear = renderer.autoClear; renderer.autoClear = false; renderer.render(moving, camera); renderer.autoClear = autoClear;
    }
    renderer.setRenderTarget(null);
    smear.material.uniforms.amount.value = dt > 0 ? THREE.MathUtils.smoothstep(speed, 20, 85) * 0.35 : 0;
    previous.copy(viewProj);
  }
  function resize() {
    const x = innerWidth >> 1, y = innerHeight >> 1;
    [depthTarget, velocityTarget, fogTarget, aoTarget].forEach(t => t.setSize(x, y));
    combine.material.uniforms.texel.value.set(1 / x, 1 / y);
    velocityMaterial.uniforms.size.value.set(x, y);
    for (const p of proxies.values()) p.material.uniforms.size.value.set(x, y);
  }
  return { focus, occlusion, volume, blur, update, resize };
}
