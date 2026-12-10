// End-to-end test of "Your own photo": upload, six NB3 calls, then play (spends API credits).
// Usage: node tests/upload.mjs <photo> [outDir]
import puppeteer from "puppeteer-core";
import { mkdir } from "node:fs/promises";
const [file, out = "./.cache/upload"] = process.argv.slice(2);
if (!file) throw new Error("Usage: node tests/upload.mjs <photo> [outDir]");
await mkdir(out, { recursive: true });
const browser = await puppeteer.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: "new" });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
page.on("console", (m) => m.type() !== "debug" && console.log("[console]", m.text().slice(0, 300)));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
await page.goto(`${process.env.BASE || "http://localhost:5173"}/`, { waitUntil: "networkidle0" });
await new Promise((r) => setTimeout(r, 1000));
await page.screenshot({ path: `${out}/upload-0-title.png` });
const input = await page.$("#file");
await input.uploadFile(file);
const t0 = Date.now();
await new Promise((r) => setTimeout(r, 4000));
await page.screenshot({ path: `${out}/upload-1-scanning.png` });
await page.waitForFunction(() => window.__hs?.game, { timeout: 240000 });
console.log(`scan finished in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(JSON.stringify(await page.evaluate(() => window.__hs.game.data.info)));
await new Promise((r) => setTimeout(r, 4500));
await page.screenshot({ path: `${out}/upload-2-intro.png` });
await browser.close();
