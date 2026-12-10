// A procedurally built bedroom that emits the exact same five images Nano
// Banana 3 returns (photo, depth, normals, instance map, hiding mask), encoded
// the same way. It lets the whole game run, and be tested, without an API key.
import * as THREE from "three";

const W = 1280;
const H = 720;
export const TEST_HFOV_DEG = 66;

function canvasTexture(w, h, draw, repeat = [1, 1]) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  draw(c.getContext("2d"), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(...repeat);
  t.anisotropy = 8;
  return t;
}

const floorTex = () =>
  canvasTexture(512, 512, (g, w, h) => {
    for (let i = 0; i < 8; i++) {
      const base = 120 + Math.random() * 30;
      g.fillStyle = `rgb(${base + 40},${base},${base - 40})`;
      g.fillRect(0, (i * h) / 8, w, h / 8);
      g.fillStyle = "rgba(40,20,10,0.5)";
      g.fillRect(0, (i * h) / 8, w, 2);
      g.fillRect(((i * 197) % w), (i * h) / 8, 2, h / 8);
      for (let k = 0; k < 40; k++) {
        g.fillStyle = `rgba(60,30,10,${Math.random() * 0.08})`;
        g.fillRect(Math.random() * w, (i * h) / 8 + Math.random() * (h / 8), 40 + Math.random() * 120, 1);
      }
    }
  }, [3, 4]);

const wallTex = () =>
  canvasTexture(256, 256, (g, w, h) => {
    g.fillStyle = "#b9a98f";
    g.fillRect(0, 0, w, h);
    g.fillStyle = "rgba(120,96,70,0.25)";
    for (let x = 0; x < w; x += 32) g.fillRect(x, 0, 10, h);
    g.fillStyle = "rgba(255,240,210,0.25)";
    for (let y = 16; y < h; y += 64) for (let x = 21; x < w; x += 64) {
      g.beginPath();
      g.arc(x, y, 5, 0, Math.PI * 2);
      g.fill();
    }
  }, [6, 3]);

const blanketTex = () =>
  canvasTexture(256, 256, (g, w, h) => {
    g.fillStyle = "#7a4a5e";
    g.fillRect(0, 0, w, h);
    g.strokeStyle = "rgba(255,220,180,0.35)";
    g.lineWidth = 6;
    for (let i = -w; i < w * 2; i += 40) {
      g.beginPath();
      g.moveTo(i, 0);
      g.lineTo(i + h, h);
      g.stroke();
    }
  }, [2, 2]);

export function buildTestRoom() {
  const scene = new THREE.Scene();
  const parts = [];
  const add = (geo, mat, pos, { inst = 0, hide = false, rot = null } = {}) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(...pos);
    if (rot) m.rotation.set(...rot);
    m.userData = { inst, hide };
    m.castShadow = true;
    m.receiveShadow = true;
    scene.add(m);
    parts.push(m);
    return m;
  };
  const box = (x0, x1, y0, y1, z0, z1, mat, opts) =>
    add(new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0), mat, [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2], opts);
  const std = (color, extra = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.85, ...extra });

  // Room shell (instance 0): floor, walls, ceiling, window.
  const floorY = -1.5, ceilY = 1.25, back = -5.4, left = -2.8, right = 2.8;
  box(left, right, floorY - 0.1, floorY, back, 1, std(0xffffff, { map: floorTex() }));
  box(left, right, floorY, ceilY, back - 0.1, back, std(0xffffff, { map: wallTex() }));
  box(left - 0.1, left, floorY, ceilY, back, 1, std(0xffffff, { map: wallTex() }));
  box(right, right + 0.1, floorY, ceilY, back, 1, std(0xffffff, { map: wallTex() }));
  box(left, right, ceilY, ceilY + 0.1, back, 1, std(0xd9cfc0));
  box(left, right, floorY, floorY + 0.09, back + 0.01, back + 0.04, std(0x5b4636));
  // Window on the right wall: glass is a solid first surface (depth steering).
  box(right - 0.02, right, -0.3, 0.75, -3.9, -2.6, std(0x2a3550, { emissive: 0x334466, emissiveIntensity: 0.6, roughness: 0.15 }));
  for (const z of [-3.9, -3.25, -2.6]) box(right - 0.06, right, -0.32, 0.77, z - 0.03, z + 0.03, std(0xe8e0d0));
  for (const y of [-0.3, 0.225, 0.75]) box(right - 0.06, right, y - 0.03, y + 0.03, -3.93, -2.57, std(0xe8e0d0));

  // 1. Bed, raised on legs so there is a dark gap underneath.
  const wood = std(0x6b4a33);
  for (const [x, z] of [[-2.7, -5.3], [-0.9, -5.3], [-2.7, -3.15], [-0.9, -3.15]]) box(x - 0.04, x + 0.04, floorY, -1.27, z - 0.04, z + 0.04, wood, { inst: 1, hide: true });
  box(-2.75, -0.85, -1.27, -1.05, -5.35, -3.1, wood, { inst: 1, hide: true });
  box(-2.72, -0.88, -1.05, -0.82, -5.3, -3.14, std(0xeae4da), { inst: 1, hide: true });
  box(-2.76, -0.84, -0.86, -0.78, -4.6, -3.06, std(0xffffff, { map: blanketTex() }), { inst: 1, hide: true });
  box(-2.5, -1.95, -0.82, -0.66, -5.25, -4.85, std(0xf4efe6), { inst: 1, hide: true });
  box(-1.75, -1.15, -0.82, -0.66, -5.25, -4.85, std(0xf4efe6), { inst: 1, hide: true });
  box(-2.78, -0.82, -1.27, -0.15, -5.39, -5.3, wood, { inst: 1, hide: true });

  // 2-3. Nightstand + lamp.
  box(-0.75, -0.25, floorY, -0.95, -5.35, -4.85, std(0x7a5a40), { inst: 2 });
  add(new THREE.CylinderGeometry(0.05, 0.08, 0.3, 16), std(0xc9b48a, { metalness: 0.6, roughness: 0.35 }), [-0.5, -0.8, -5.1], { inst: 3 });
  add(new THREE.ConeGeometry(0.2, 0.25, 24, 1, true), std(0xf6e7c8, { emissive: 0xffd9a0, emissiveIntensity: 0.45, side: THREE.DoubleSide }), [-0.5, -0.55, -5.1], { inst: 3 });

  // 4. Wardrobe.
  const wardrobe = std(0x8a6a4c);
  box(1.5, 2.75, floorY, 0.95, -5.35, -4.7, wardrobe, { inst: 4, hide: true });
  box(2.11, 2.14, -1.35, 0.85, -4.7, -4.68, std(0x4a3626), { inst: 4, hide: true });
  for (const x of [2.03, 2.22]) box(x - 0.02, x + 0.02, -0.3, -0.1, -4.68, -4.64, std(0xd8c08a, { metalness: 0.7, roughness: 0.3 }), { inst: 4, hide: true });

  // 5. Armchair.
  const fabric = std(0x3f6b6a);
  box(0.95, 2.15, -1.38, -1.05, -3.3, -2.35, fabric, { inst: 5, hide: true });
  box(0.95, 2.15, -1.05, -0.35, -3.35, -3.05, fabric, { inst: 5, hide: true });
  box(0.9, 1.1, -1.05, -0.75, -3.3, -2.3, fabric, { inst: 5, hide: true });
  box(2.0, 2.2, -1.05, -0.75, -3.3, -2.3, fabric, { inst: 5, hide: true });
  for (const [x, z] of [[1.0, -3.25], [2.1, -3.25], [1.0, -2.4], [2.1, -2.4]]) box(x - 0.04, x + 0.04, floorY, -1.38, z - 0.04, z + 0.04, wood, { inst: 5, hide: true });

  // 6. Plant.
  add(new THREE.CylinderGeometry(0.2, 0.15, 0.4, 20), std(0xb5643c), [0.95, -1.3, -4.75], { inst: 6 });
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2;
    add(new THREE.SphereGeometry(0.17 + Math.random() * 0.06, 16, 12), std(0x3f7a3a), [0.95 + Math.cos(a) * 0.17, -0.95 + Math.random() * 0.25, -4.75 + Math.sin(a) * 0.17], { inst: 6 });
  }

  // 7. Bookshelf on the left wall.
  box(-2.8, -2.42, floorY, 0.3, -2.7, -1.55, std(0x5e4330), { inst: 7, hide: true });
  const bookColors = [0x9b3d3d, 0x3d5c9b, 0xd1a845, 0x4f8a5b, 0x7a4f8a, 0xc96f3b];
  for (const y of [-1.35, -0.75, -0.15]) {
    let z = -2.65;
    while (z < -1.62) {
      const t = 0.05 + Math.random() * 0.05;
      box(-2.78, -2.45, y, y + 0.3 + Math.random() * 0.12, z, Math.min(z + t, -1.6), std(bookColors[Math.floor(Math.random() * 6)]), { inst: 7, hide: true });
      z += t + 0.005;
    }
  }

  // 8. Rug, 9. picture frame, 10. toy basket.
  box(-1.3, 0.9, floorY, floorY + 0.012, -4.1, -2.0, std(0x9c5b3f), { inst: 8 });
  box(-0.1, 1.05, -0.15, 0.65, back, back + 0.04, std(0x2b2b2b), { inst: 9 });
  box(-0.03, 0.98, -0.08, 0.58, back + 0.04, back + 0.05, std(0x8fb0c9, { emissive: 0x223344, emissiveIntensity: 0.3 }), { inst: 9 });
  box(-2.0, -1.2, floorY, -1.05, -1.95, -1.35, std(0xc49a6c), { inst: 10, hide: true });

  // Lighting for the "photo".
  scene.add(new THREE.HemisphereLight(0xbfd2ff, 0x3a2a1c, 0.55));
  const lamp = new THREE.PointLight(0xffc888, 3.2, 0, 2);
  lamp.position.set(-0.5, -0.45, -4.9);
  lamp.castShadow = true;
  lamp.shadow.mapSize.set(1024, 1024);
  scene.add(lamp);
  const windowLight = new THREE.DirectionalLight(0xa8bfff, 0.9);
  windowLight.position.set(6, 1.5, -2.5);
  windowLight.target.position.set(0, -1.5, -3);
  windowLight.castShadow = true;
  windowLight.shadow.mapSize.set(2048, 2048);
  Object.assign(windowLight.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6, near: 0.1, far: 20 });
  scene.add(windowLight, windowLight.target);

  const camera = new THREE.PerspectiveCamera(1, W / H, 0.05, 100);
  const tanX = Math.tan(THREE.MathUtils.degToRad(TEST_HFOV_DEG) / 2);
  camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(tanX * (H / W)));
  camera.updateProjectionMatrix();

  const grab = (renderer) => {
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    c.getContext("2d").drawImage(renderer.domElement, 0, 0);
    return c;
  };

  // Photo pass.
  const r1 = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  r1.setPixelRatio(1);
  r1.setSize(W, H, false);
  r1.shadowMap.enabled = true;
  r1.toneMapping = THREE.ACESFilmicToneMapping;
  r1.toneMappingExposure = 1.1;
  r1.render(scene, camera);
  const photo = grab(r1);
  r1.dispose();
  r1.forceContextLoss();

  // Perception passes, encoded exactly like the model's outputs.
  const r2 = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  r2.setPixelRatio(1);
  r2.setSize(W, H, false);
  const originals = parts.map((m) => m.material);
  const vs = /* glsl */ `
    varying float vDepth;
    varying vec3 vN;
    void main() {
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      vDepth = -mv.z;
      vN = normalize(normalMatrix * normal);
      gl_Position = projectionMatrix * mv;
    }`;
  const depthMat = new THREE.ShaderMaterial({
    vertexShader: vs,
    fragmentShader: /* glsl */ `
      varying float vDepth;
      vec3 ctrl(int i) {
        if (i == 0) return vec3(0.0); if (i == 1) return vec3(1.0, 0.0, 0.0);
        if (i == 2) return vec3(1.0, 1.0, 0.0); if (i == 3) return vec3(0.0, 1.0, 0.0);
        if (i == 4) return vec3(0.0, 1.0, 1.0); if (i == 5) return vec3(0.0, 0.0, 1.0);
        if (i == 6) return vec3(1.0, 0.0, 1.0); return vec3(1.0);
      }
      void main() {
        float w = 1.0 - pow(1.0 + vDepth / 10.0, -2.0);
        float p = min(w * 7.0, 6.99999);
        int i = int(floor(p));
        gl_FragColor = vec4(mix(ctrl(i), ctrl(i + 1), p - floor(p)), 1.0);
      }`,
  });
  const normalMat = new THREE.ShaderMaterial({
    vertexShader: vs,
    side: THREE.DoubleSide,
    fragmentShader: /* glsl */ `
      varying vec3 vN;
      void main() {
        vec3 n = normalize(vN);
        if (!gl_FrontFacing) n = -n;
        gl_FragColor = vec4((1.0 - n.x) * 0.5, (1.0 + n.y) * 0.5, (1.0 + n.z) * 0.5, 1.0);
      }`,
  });
  const flat = (rgb) =>
    new THREE.ShaderMaterial({
      uniforms: { uColor: { value: new THREE.Vector3(...rgb) } },
      vertexShader: vs,
      fragmentShader: "uniform vec3 uColor; void main() { gl_FragColor = vec4(uColor, 1.0); }",
    });
  const instColors = {};
  const palette = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [1, 0, 1], [0, 1, 1], [1, 0.5, 0], [0.5, 0, 1], [0, 0.6, 0.3], [1, 1, 1]];
  const pass = (matFor) => {
    parts.forEach((m) => (m.material = matFor(m)));
    r2.render(scene, camera);
    return grab(r2);
  };
  const depth = pass(() => depthMat);
  const normals = pass(() => normalMat);
  const objects = pass((m) => {
    if (!m.userData.inst) return flat([0, 0, 0]);
    instColors[m.userData.inst] ||= flat(palette[(m.userData.inst - 1) % palette.length]);
    return instColors[m.userData.inst];
  });
  const white = flat([1, 1, 1]);
  const black = flat([0, 0, 0]);
  const hiding = pass((m) => (m.userData.hide ? white : black));
  parts.forEach((m, i) => (m.material = originals[i]));
  r2.dispose();
  r2.forceContextLoss();

  return { name: "Test bedroom", photo, depth, normals, objects, hiding };
}
