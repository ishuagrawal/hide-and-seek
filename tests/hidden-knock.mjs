// Can a player get Itsy out when she's fully hidden behind something?
// For many fully hidden spots: knock right where she is (as seen from the camera),
// then a bit to the side, then far away. Reports how often each works and how deep
// behind the knocked surface she was.
// Usage: node tests/hidden-knock.mjs [room]
import puppeteer from "puppeteer-core";
const room = process.argv[2] || "antiques";
const browser = await puppeteer.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: "new" });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(`${process.env.BASE || "http://localhost:5173"}/?room=${room}`, { waitUntil: "networkidle0" });
await page.waitForFunction(() => window.__hs?.game?.phase === "play", { timeout: 20000, polling: 100 });
const res = await page.evaluate(() => {
  const g = window.__hs.game, b = g.brain, nav = g.data.nav;
  const T = window.__hs.THREE;
  const cam = g.data.cam;
  b.catchIt = () => {};
  g.pointer(0.01, 0.01); // beam out of the way
  for (let i = 0; i < 30; i++) g.update(1 / 60);
  const cells = nav.hidingCells.filter((c) => nav.behind[c] > 0 && nav.exposure[c] === 0);
  const pick = [];
  for (let k = 0; k < 40 && cells.length; k++) pick.push(cells[Math.floor((k / 40) * cells.length)]);
  let rustles = 0;
  const orig = b.onRustle;
  b.onRustle = (...a) => { rustles++; orig(...a); };
  const place = (cell) => {
    const p = nav.uvOf(cell);
    Object.assign(b, { u: p.u, v: p.v, pathPts: null, speed: 0, jumpy: 0 });
    b.setState("hide");
    b.peekTimer = b.wanderTimer = 99;
    for (let i = 0; i < 4; i++) g.update(1 / 60);
  };
  const out = { spots: pick.length, contact: { direct: {}, side: {} }, openAir: { direct: {}, side: {} }, far: {}, sideRustled: 0, lightCanReach: 0, hidden: 0 };
  const tally = (o, r) => (o[r] = (o[r] || 0) + 1);
  for (const cell of pick) {
    place(cell);
    if (b.exposure > 0.15) continue;
    const c = b.screenCircle();
    // How far behind the visible surface she is.
    const d = cam.unproject(c.u, c.v, 1).normalize();
    const vis = window.__hs.game.data.depth;
    const zVis = vis[Math.min(g.data.H - 1, Math.floor(c.v * g.data.H)) * g.data.W + Math.min(g.data.W - 1, Math.floor(c.u * g.data.W))];
    const center = b.spider.center(new T.Vector3());
    const gap = nav.gapBehindFront(center);
    const kind = gap < 0.85 ? out.contact : out.openAir;
    out.hidden++;
    // Can a flashlight beam reach her from some aim near her (the light rides the pointer ray)?
    let reached = false;
    for (const du of [0, -0.06, 0.06, -0.12, 0.12]) {
      for (const dv of [0, -0.08, 0.08]) {
        g.flash.setPointer(c.u + du, c.v + dv);
        for (let i = 0; i < 40; i++) g.flash.update(1 / 60);
        if (g.flash.coneFactor(center) > 0.02 && nav.lightReaches(g.flash.position, center)) reached = true;
      }
    }
    if (reached) out.lightCanReach++;
    g.pointer(0.01, 0.01);
    for (let i = 0; i < 40; i++) g.flash.update(1 / 60);
    g.click(c.u, c.v);
    tally(kind.direct, b.state === "flee" ? "flushed" : b.jumpy > 0 ? "flinch" : "none");
    // ~0.6 m to the side (from the camera's view).
    place(cell);
    const metersPerU = 2 * -center.z * cam.tanX;
    const before = rustles;
    g.click(Math.min(0.99, Math.max(0.01, c.u + (c.u < 0.5 ? 1 : -1) * 0.6 / metersPerU)), c.v);
    tally(kind.side, b.state === "flee" ? "flushed" : b.jumpy > 0 ? "flinch" : "none");
    if (rustles > before) out.sideRustled++;
    // Far away.
    place(cell);
    g.click(c.u < 0.5 ? 0.97 : 0.03, c.v < 0.5 ? 0.95 : 0.05);
    tally(out.far, b.state === "flee" ? "flushed" : b.jumpy > 0 ? "flinch" : "none");
  }
  return out;
});
console.log(room, JSON.stringify(res), errors.length ? errors.join("|") : "no errors");
await browser.close();
