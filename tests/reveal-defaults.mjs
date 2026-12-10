// The reveal only plays when asked for (uploads, the home-screen button, or a ?reveal deep link),
// never when picking a built-in room, and it cleans up when you leave mid-way.
import puppeteer from "puppeteer-core";
const base = process.env.BASE || "http://localhost:5173";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: "new" });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const res = {};
await page.goto(`${base}/?room=greenhouse`, { waitUntil: "networkidle0" });
await page.waitForFunction(() => window.__hs?.game, { timeout: 15000 });
res.plainRoom = await page.evaluate(() => window.__hs.game.phase);
await page.goto(`${base}/?room=attic&reveal`, { waitUntil: "networkidle0" });
await page.waitForFunction(() => window.__hs?.game, { timeout: 15000 });
res.deepLinkReveal = await page.evaluate(() => window.__hs.game.phase);
await page.keyboard.press("Escape");
await sleep(300);
res.afterExit = await page.evaluate(() => ({ body: document.body.className || "(none)", pill: !document.querySelector("#reveal").hidden }));
const cards = await page.$$("#rooms .room");
await cards[2].click();
await page.waitForFunction(() => window.__hs?.game?.name === "Antique shop", { timeout: 15000 });
res.menuPickAfterRevealLink = await page.evaluate(() => window.__hs.game.phase);
console.log(JSON.stringify(res), errors.length ? errors.join("|") : "no errors");
await browser.close();
