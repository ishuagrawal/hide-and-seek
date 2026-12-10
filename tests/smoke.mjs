// Headless smoke test: plays the built-in test room and saves screenshots.
// Usage: node tests/smoke.mjs [baseUrl] [outDir] [room]
import puppeteer from "puppeteer-core";
import { mkdir } from "node:fs/promises";

const base = process.argv[2] || "http://localhost:5173";
const out = process.argv[3] || "./.cache/smoke";
const room = process.argv[4] || "test";
await mkdir(out, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: "new",
  args: ["--autoplay-policy=no-user-gesture-required"],
  defaultViewport: { width: 1280, height: 800 },
  dumpio: !!process.env.DUMPIO,
});
const page = await browser.newPage();
const logs = [];
page.on("console", (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on("pageerror", (e) => logs.push(`[pageerror] ${e.message}`));
page.on("error", (e) => { console.log("PAGE CRASHED", e.message); console.log(logs.join("\n")); });

const shot = (name) => page.screenshot({ path: `${out}/${name}.png` });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = () =>
  page.evaluate(() => {
    const g = window.__hs?.game;
    if (!g) return null;
    const c = g.brain.screenCircle();
    return { phase: g.phase, brain: g.brain.state, exposure: +g.brain.exposure.toFixed(2), lit: +g.brain.lit.toFixed(2), spider: c, info: g.data.info };
  });
const toClient = async (u, v) => {
  const rect = await page.evaluate(() => {
    const r = document.querySelector("#view").getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  });
  return { x: rect.x + u * rect.w, y: rect.y + v * rect.h };
};

await page.goto(`${base}/`, { waitUntil: "networkidle0" });
await sleep(1500);
await shot("01-title");

await page.goto(`${base}/?room=${room}`, { waitUntil: "networkidle0" });
await sleep(1200);
await shot("02-intro-depth");
await sleep(1700);
await shot("03-intro-normals");
await sleep(1600);
await shot("04-intro-objects");
await sleep(2200);
console.log("state after intro:", JSON.stringify(await state()));

// Sweep the flashlight across the room.
for (const [i, [u, v]] of [[0.2, 0.7], [0.5, 0.5], [0.8, 0.6]].entries()) {
  const p = await toClient(u, v);
  await page.mouse.move(p.x, p.y, { steps: 8 });
  await sleep(700);
  await shot(`05-sweep-${i}`);
}

// Force a peek so the spider is in view, then shine the light on her.
await page.evaluate(() => {
  const b = window.__hs.game.brain;
  b.peekTimer = 0;
  b.giggleOnPeek = true;
});
await sleep(2200);
let s = await state();
console.log("after forced peek:", JSON.stringify(s));
let p = await toClient(s.spider.u, s.spider.v);
await page.mouse.move(p.x, p.y, { steps: 10 });
await sleep(250);
await shot("06-spider-lit");
console.log("lit:", JSON.stringify(await state()));
await sleep(500);
await shot("07-spider-startled");

// Knock on the biggest object.
const obj = await page.evaluate(() => {
  const g = window.__hs.game;
  const { labels, W, H } = g.data;
  for (let y = Math.floor(H * 0.5); y < H; y += 7) for (let x = 0; x < W; x += 7) if (labels[y * W + x] === 1) return { u: x / W, v: y / H };
  return null;
});
if (obj) {
  p = await toClient(obj.u, obj.v);
  await page.mouse.click(p.x, p.y);
  await sleep(150);
  await shot("08-knock");
}

// Teleport her into the open and catch her.
await page.evaluate(() => {
  const g = window.__hs.game;
  const nav = g.data.nav;
  // Out in the open on the floor, in the lower middle of the picture.
  let best = -1, bestScore = -Infinity;
  for (let i = 0; i < nav.exposure.length; i++) {
    if (nav.region[i] !== nav.mainRegion || nav.exposure[i] < 0.8 || nav.N[i * 3 + 1] < 0.75) continue;
    const { u, v } = nav.uvOf(i);
    const score = -Math.abs(u - 0.5) - Math.abs(v - 0.72);
    if (score > bestScore) [best, bestScore] = [i, score];
  }
  const { u, v } = nav.uvOf(best);
  g.brain.u = u;
  g.brain.v = v;
  g.brain.pathPts = null;
  g.brain.setState("hide");
  g.brain.peekTimer = 99;
  g.brain.wanderTimer = 99;
});
await sleep(600);
s = await state();
console.log("teleported:", JSON.stringify(s));
p = await toClient(s.spider.u, s.spider.v);
await page.mouse.move(p.x + 120, p.y - 60, { steps: 4 });
await sleep(300);
await shot("09a-beam-near");
await page.evaluate(() => {
  const b = window.__hs.game.brain;
  b.startle = () => {}; // hold still for the portrait
});
await page.mouse.move(p.x + 30, p.y - 10, { steps: 4 });
await sleep(400);
await shot("09-before-catch");
await page.mouse.click(p.x, p.y);
await sleep(2600);
await shot("10-caught");
console.log("final:", JSON.stringify(await state()));

console.log("---- browser log ----");
console.log(logs.join("\n"));
await browser.close();
