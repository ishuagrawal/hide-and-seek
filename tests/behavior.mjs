// Checks the hard-mode rules: a brief touch of light makes her bolt fast, eyes never glow,
// knocks rattle her by distance. Usage: node tests/behavior.mjs [room]
import puppeteer from "puppeteer-core";
const room = process.argv[2] || "attic";
const browser = await puppeteer.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: "new", args: ["--autoplay-policy=no-user-gesture-required"] });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(`${process.env.BASE || "http://localhost:5173"}/?room=${room}`, { waitUntil: "networkidle0" });
await page.waitForFunction(() => window.__hs?.game?.phase === "play", { timeout: 20000, polling: 100 });
const res = await page.evaluate(() => {
  const g = window.__hs.game, b = g.brain, nav = g.data.nav, dt = 1 / 60;
  const out = {};
  const step = (n) => { for (let i = 0; i < n; i++) g.update(dt); };
  // Put her somewhere visible in the open (and not in an object's shadow) and aim away.
  let best = -1, bs = -1e9;
  const probe = new window.__hs.THREE.Vector3();
  for (let i = 0; i < nav.walk.length; i++) {
    if (nav.region[i] !== nav.mainRegion || nav.exposure[i] < 0.9 || nav.N[i * 3 + 1] < 0.75) continue;
    probe.fromArray(nav.C, i * 3);
    if (!nav.lightReaches(g.flash.position, probe)) continue;
    const { u, v } = nav.uvOf(i); const s = -Math.abs(u - 0.5) - Math.abs(v - 0.75);
    if (s > bs) [best, bs] = [i, s];
  }
  const place = (cell) => { const p = nav.uvOf(cell); b.u = p.u; b.v = p.v; b.pathPts = null; b.speed = 0; b.setState("hide"); b.peekTimer = 99; b.wanderTimer = 99; };
  place(best);
  g.pointer(0.95, 0.05); step(30);
  const c = b.screenCircle();
  // Beam parked just beside her (not touching), then a quick sweep across her.
  g.pointer(c.u + 0.14, c.v); step(40);
  out.stateBeforeLight = b.state;
  g.pointer(c.u - 0.14, c.v);
  let maxLit = 0, firstLitFrame = -1;
  for (let i = 0; i < 12; i++) { step(1); if (b.lit > maxLit) maxLit = b.lit; if (firstLitFrame < 0 && b.state !== "hide") firstLitFrame = i; }
  out.litDuringFlash = +maxLit.toFixed(2);
  out.reactedAtFrame = firstLitFrame;
  g.pointer(0.05, 0.1);
  out.stateRightAfter = b.state;
  const u0 = b.u, v0 = b.v;
  step(30);
  out.stateHalfSecondLater = b.state;
  out.speedMs = +b.speed.toFixed(2);
  out.runSpeed = +b.runSpeed.toFixed(2);
  out.eyeEmissive = b.spider.eyeMat.emissiveIntensity;
  out.movedUv = +Math.hypot(b.u - u0, b.v - v0).toFixed(3);
  // Knock tests.
  const knockAt = (cell, objId, touching, off = 0.05) => {
    place(cell); step(5);
    const p = new window.__hs.THREE.Vector3(); nav.point(cell, p);
    return b.knock(objId, { touching, point: p.clone().add(new window.__hs.THREE.Vector3(off, 0, 0)) });
  };
  const farPoint = new window.__hs.THREE.Vector3(0, 0, -50);
  out.knockTouching = knockAt(best, 1, true);
  out.knockNear = knockAt(best, 1, false);
  out.knockSameObjectFarEnd = knockAt(best, 1, true, 2.0);
  place(best); step(5);
  out.knockFar = b.knock(1, { touching: false, point: farPoint });
  out.beamAngle = g.flash.angle;
  out.radius = g.data.r;
  return out;
});
console.log(room, JSON.stringify(res), errors.length ? "ERRORS " + errors.join(" | ") : "no errors");
await browser.close();
