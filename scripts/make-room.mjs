// Create a built-in room: generate (or take) a photo, run the four Nano Banana 3
// perception calls, and save everything under public/rooms/<slug>/.
//
// Usage:
//   GEMINI_API_KEY=... node scripts/make-room.mjs <slug> "<Name>" "<blurb>" "<text prompt | path/to/photo>"
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateImage, perceive, TASKS } from "../server/nb3.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [slug, name, blurb, source] = process.argv.slice(2);
if (!slug || !name || !source) {
  console.error('Usage: node scripts/make-room.mjs <slug> "<Name>" "<blurb>" "<prompt | photo path>"');
  process.exit(1);
}
const dir = path.join(ROOT, "public", "rooms", slug);
await mkdir(dir, { recursive: true });
// The full-size lossless original stays out of public/ (it is ~8 MB).
await mkdir(path.join(ROOT, ".cache", "room-sources"), { recursive: true });
const original = path.join(ROOT, ".cache", "room-sources", `${slug}.png`);

const RATIOS = { "1:1": 1, "3:2": 3 / 2, "2:3": 2 / 3, "4:3": 4 / 3, "3:4": 3 / 4, "16:9": 16 / 9, "9:16": 9 / 16, "21:9": 21 / 9 };
let aspectRatio = "16:9";
const isFile = await stat(source).then((s) => s.isFile(), () => false);
if (isFile) {
  // A real photo: center-crop it to the nearest aspect ratio the model supports
  // (so every map lines up with the photo), and convert it to PNG with macOS sips.
  const dims = execFileSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", source]).toString();
  const w = +/pixelWidth: (\d+)/.exec(dims)[1];
  const h = +/pixelHeight: (\d+)/.exec(dims)[1];
  const [ratio, value] = Object.entries(RATIOS).sort((a, b) => Math.abs(Math.log(a[1] / (w / h))) - Math.abs(Math.log(b[1] / (w / h))))[0];
  aspectRatio = ratio;
  const cw = w / h > value ? Math.round(h * value) : w;
  const ch = w / h > value ? h : Math.round(w / value);
  execFileSync("sips", ["-s", "format", "png", "-c", String(ch), String(cw), source, "--out", original], { stdio: "ignore" });
} else if (!(await stat(original).then(() => true, () => false))) {
  console.log(`[${slug}] generating the room...`);
  const t = Date.now();
  await writeFile(original, await generateImage(source, { aspectRatio: "16:9", imageSize: "2K" }));
  console.log(`[${slug}] image in ${((Date.now() - t) / 1000).toFixed(1)}s`);
}

// A lighter JPEG for display; the lossless PNG goes to the model.
execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "88", "-Z", "1920", original, "--out", path.join(dir, "photo.jpg")], { stdio: "ignore" });
const png = (await readFile(original)).toString("base64");

await Promise.all(
  Object.keys(TASKS).map(async (task) => {
    // The empty room is only ever looked at, so it ships as a small JPEG. The rest stay lossless.
    const out = path.join(dir, task === "empty" ? "empty.jpg" : `${task}.png`);
    if (await stat(out).then(() => true, () => false)) return console.log(`[${slug}] ${task}: cached`);
    const t = Date.now();
    const result = await perceive(task, png, { aspectRatio });
    if (result.png && task === "empty") {
      const full = path.join(ROOT, ".cache", "room-sources", `${slug}-empty.png`);
      await writeFile(full, result.png);
      execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "88", "-Z", "1920", full, "--out", out], { stdio: "ignore" });
    } else if (result.png) await writeFile(out, result.png);
    console.log(`[${slug}] ${task}: ${result.png ? "ok" : "abstained"} in ${((Date.now() - t) / 1000).toFixed(1)}s${result.text ? ` (text: ${result.text.slice(0, 80)})` : ""}`);
  }),
);

const indexPath = path.join(ROOT, "public", "rooms", "index.json");
const all = JSON.parse(await readFile(indexPath, "utf8").catch(() => "[]"));
const previous = all.find((r) => r.slug === slug);
const index = all.filter((r) => r.slug !== slug);
index.push({ slug, name, blurb, ...(previous?.difficulty ? { difficulty: previous.difficulty } : {}), photo: "photo.jpg" });
await writeFile(indexPath, JSON.stringify(index, null, 2) + "\n");
console.log(`[${slug}] done -> public/rooms/${slug}/`);
