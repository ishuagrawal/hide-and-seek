// Studio portraits of Itsy: one hero shot and every expression.
// Usage: node scripts/portrait.mjs [outDir]   (dev server must be running)
import puppeteer from "puppeteer-core";
import { writeFile, mkdir } from "node:fs/promises";
const out = process.argv[2] || "./.cache/portraits";
await mkdir(out, { recursive: true });
const browser = await puppeteer.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: "new" });
const page = await browser.newPage();
await page.goto(`${process.env.BASE || "http://localhost:5173"}/`, { waitUntil: "networkidle0" });
const shots = await page.evaluate(async () => {
  const THREE = window.__THREE;
  const { Spider } = await import("/src/creature/spider.js");
  const size = 900;
  const canvas = document.createElement("canvas");
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(size, size, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.shadowMap.enabled = true;
  const scene = new THREE.Scene();
  scene.add(new THREE.AmbientLight(0xc8b8ff, 0.7));
  const key = new THREE.SpotLight(0xffe6c4, 11, 0, 0.5, 0.7, 2);
  key.position.set(0.35, 0.75, 0.9);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0x9fb4ff, 2.2);
  rim.position.set(-1, 0.8, -1.2);
  scene.add(rim);
  const floor = new THREE.Mesh(new THREE.CircleGeometry(0.6, 64).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x2a2030, roughness: 1 }));
  floor.receiveShadow = true;
  scene.add(floor);
  const cam = new THREE.PerspectiveCamera(30, 1, 0.01, 10);
  const spider = new Spider(0.1);
  scene.add(spider.object);
  const origin = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);

  const shoot = (mood, { yaw = 0.35, camPos = [0.22, 0.3, 0.95], look = [0, 0.07, -0.03], wave = false, label = mood, lookAt = [0.2, 0.1] } = {}) => {
    spider.face.set(mood);
    spider.face.nextBlink = 1e9;
    spider.face.blink = 0;
    spider.waving = wave;
    spider.face.lookTarget.x = lookAt[0];
    spider.face.lookTarget.y = lookAt[1];
    spider.setPose(origin, up, new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw)), 0);
    spider.resetFeet();
    for (let i = 0; i < 90; i++) spider.update(1 / 60);
    cam.position.set(...camPos);
    cam.lookAt(...look);
    cam.updateMatrixWorld();
    spider.setLight(key.position.clone().applyMatrix4(cam.matrixWorldInverse), 1);
    renderer.render(scene, cam);
    const c2 = document.createElement("canvas");
    c2.width = c2.height = size;
    const g = c2.getContext("2d");
    const bg = g.createRadialGradient(size / 2, size * 0.42, 40, size / 2, size / 2, size * 0.75);
    bg.addColorStop(0, "#3a2b47");
    bg.addColorStop(1, "#0d0a12");
    g.fillStyle = bg;
    g.fillRect(0, 0, size, size);
    g.drawImage(canvas, 0, 0);
    if (label) {
      g.font = "600 44px Fredoka, Inter, sans-serif";
      g.fillStyle = "#ffd79a";
      g.textAlign = "center";
      g.fillText(label, size / 2, size - 40);
    }
    return c2.toDataURL("image/png");
  };

  const res = {};
  res.hero = shoot("curious", { yaw: 0.5, camPos: [0.32, 0.3, 0.95], look: [0, 0.07, -0.03], label: "", lookAt: [0.4, 0.2] });
  res.side = shoot("neutral", { yaw: 1.4, camPos: [0.05, 0.25, 1.0], look: [0, 0.07, -0.03], label: "" });
  res.above = shoot("neutral", { yaw: 0.3, camPos: [0.0, 0.95, 0.35], look: [0, 0.02, -0.03], label: "", lookAt: [0, -0.6] });
  for (const m of ["neutral", "curious", "sneaky", "nervous", "scared", "squint", "shy", "happy", "sleepy"]) res[m] = shoot(m);
  return res;
});
for (const [name, url] of Object.entries(shots)) await writeFile(`${out}/itsy-${name}.png`, Buffer.from(url.split(",")[1], "base64"));
console.log("saved", Object.keys(shots).length, "portraits to", out);
await browser.close();
