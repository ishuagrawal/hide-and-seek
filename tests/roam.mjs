// Makes Itsy run between hiding spots for a while in each room and records where she goes.
// Draws her trail over the photo (white = in view, magenta = tucked behind something) and
// reports how deep behind an object she ever got (in nav cells from its outline).
// Usage: node tests/roam.mjs [outDir] [seconds] [rooms...]
import puppeteer from "puppeteer-core";
import { mkdir, writeFile } from "node:fs/promises";

const out = process.argv[2] || "./.cache/roam";
const seconds = +(process.argv[3] || 90);
const rooms = process.argv.slice(4).length ? process.argv.slice(4) : ["attic", "greenhouse", "antiques"];
const base = process.env.BASE || "http://localhost:5173";
await mkdir(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  headless: "new",
  args: ["--autoplay-policy=no-user-gesture-required"],
  dumpio: !!process.env.DUMPIO,
  defaultViewport: { width: 1280, height: 800 },
});

for (const room of rooms) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("error", (e) => console.log("PAGE CRASHED", room, e.message));
  page.on("framenavigated", (f) => f === page.mainFrame() && console.log("navigated", f.url()));
  await page.goto(`${base}/?room=${room}`, { waitUntil: "networkidle0" });
  await page.waitForFunction(() => window.__hs?.game?.phase === "play", { timeout: 60000, polling: 200 });

  // Start sampling inside the page so it isn't limited by round trips.
  await page.evaluate(() => {
    const g = window.__hs.game;
    window.__trail = [];
    window.__sample = () => {
      const b = g.brain, nav = g.data.nav;
      const cell = nav.cellAt(b.u, b.v);
      window.__trail.push({ u: b.u, v: b.v, cell, walk: nav.walk[cell], exp: b.exposure, state: b.state });
    };
  });

  // Simulate the game faster than real time (no rendering): the beam chases her around.
  await page.evaluate((seconds) => {
    const g = window.__hs.game;
    g.brain.catchIt = () => {};
    const dt = 1 / 60;
    let aim = { u: 0.5, v: 0.6 };
    for (let f = 0; f < seconds * 60; f++) {
      if (f % 50 === 0) {
        const c = g.brain.screenCircle();
        const wild = Math.random() < 0.3;
        aim = { u: wild ? Math.random() : c.u + (Math.random() - 0.5) * 0.12, v: wild ? Math.random() : c.v + (Math.random() - 0.5) * 0.12 };
      }
      g.pointer(Math.min(1, Math.max(0, aim.u)), Math.min(1, Math.max(0, aim.v)));
      g.update(dt);
      if (f % 3 === 0) window.__sample();
      if (g.phase !== "play") break;
    }
  }, seconds);

  const res = await page.evaluate(() => {
    const g = window.__hs.game, nav = g.data.nav;
    const { labels, W, H } = g.data;
    // Distance (in nav cells) from each nav cell to the nearest cell whose visible label differs.
    const n = nav.walk.length, nw = nav.navW, nh = nav.navH;
    const lab = new Int32Array(n);
    for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) lab[y * nw + x] = labels[Math.min(H - 1, Math.floor(((y + 0.5) / nh) * H)) * W + Math.min(W - 1, Math.floor(((x + 0.5) / nw) * W))];
    const dist = new Float32Array(n).fill(1e9);
    const q = [];
    for (let i = 0; i < n; i++) {
      const x = i % nw, y = (i / nw) | 0;
      const edge = lab[i] === 0 || [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => {
        const xx = x + dx, yy = y + dy;
        return xx < 0 || yy < 0 || xx >= nw || yy >= nh || lab[yy * nw + xx] !== lab[i];
      });
      if (edge) { dist[i] = 0; q.push(i); }
    }
    for (let h = 0; h < q.length; h++) {
      const i = q[h], x = i % nw, y = (i / nw) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= nw || yy >= nh) continue;
        const j = yy * nw + xx;
        if (lab[j] === lab[i] && dist[j] > dist[i] + 1) { dist[j] = dist[i] + 1; q.push(j); }
      }
    }
    const trail = window.__trail;
    let offGrid = 0, maxDeep = 0, deepSamples = 0;
    const deepBy = {};
    for (const t of trail) {
      if (!t.walk) offGrid++;
      const d = lab[t.cell] > 0 ? dist[t.cell] : 0;
      if (d > maxDeep) maxDeep = d;
      if (d > 3) { deepSamples++; deepBy[lab[t.cell]] = (deepBy[lab[t.cell]] || 0) + 1; }
    }
    // Picture: photo, blocked cells tinted red, trail on top.
    const img = g.data.photo;
    const c = document.createElement("canvas");
    c.width = 1024; c.height = Math.round((1024 * img.height) / img.width);
    const ctx = c.getContext("2d");
    ctx.drawImage(img, 0, 0, c.width, c.height);
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.fillRect(0, 0, c.width, c.height);
    const cw = c.width / nw, ch = c.height / nh;
    for (let i = 0; i < n; i++) {
      if (nav.walk[i]) continue;
      ctx.fillStyle = "rgba(230,40,60,0.28)";
      ctx.fillRect((i % nw) * cw, ((i / nw) | 0) * ch, cw + 0.5, ch + 0.5);
    }
    for (const t of trail) {
      ctx.fillStyle = t.exp < 0.15 ? "rgba(255,60,220,0.9)" : "rgba(255,255,255,0.8)";
      ctx.beginPath();
      ctx.arc(t.u * c.width, t.v * c.height, 2.4, 0, Math.PI * 2);
      ctx.fill();
    }
    const states = {};
    for (const t of trail) states[t.state] = (states[t.state] || 0) + 1;
    return { samples: trail.length, offGrid, maxDeep, deepSamples, deepBy, states, png: c.toDataURL("image/png") };
  });
  await writeFile(`${out}/trail-${room}.png`, Buffer.from(res.png.split(",")[1], "base64"));
  delete res.png;
  console.log(room, JSON.stringify(res), errors.length ? "ERRORS: " + errors.join(" | ") : "no errors");
  await page.close();
}
await browser.close();
