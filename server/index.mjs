// Hide and Seek server: serves the game (Vite in dev, dist/ in production) and
// proxies Nano Banana 3 perception calls so the API key never reaches the browser.
import "./env.mjs";
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { perceive, hasKey, TASKS } from "./nb3.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCANS = path.join(ROOT, ".cache", "scans");
const PORT = Number(process.env.PORT || 5173);
// Local only by default: the scan endpoints spend your Gemini credits.
const HOST = process.env.HOST || "127.0.0.1";
const PROD = process.env.NODE_ENV === "production";
const MAX_BODY = 30 * 1024 * 1024;
const ASPECTS = new Set(["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"]);
const inflight = new Map();

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

function send(res, status, body, type = "application/json") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error("Image too large"), { status: 413 });
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const exists = (p) => stat(p).then(() => true, () => false);
const validId = (id) => typeof id === "string" && /^[a-f0-9]{16,40}$/.test(id);

async function handleApi(req, res, url) {
  if (url.pathname === "/api/status") {
    return send(res, 200, { hasKey: hasKey(), tasks: Object.keys(TASKS) });
  }

  if (url.pathname === "/api/upload" && req.method === "POST") {
    const { image, aspectRatio } = await readJson(req);
    const match = /^data:image\/png;base64,(.+)$/.exec(image || "");
    if (!match) return send(res, 400, { error: "Expected a PNG data URL" });
    if (!ASPECTS.has(aspectRatio)) return send(res, 400, { error: "Unsupported aspect ratio" });
    const png = Buffer.from(match[1], "base64");
    const id = createHash("sha1").update(png).digest("hex").slice(0, 24);
    const dir = path.join(SCANS, id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "photo.png"), png);
    await writeFile(path.join(dir, "meta.json"), JSON.stringify({ aspectRatio }));
    const done = {};
    for (const task of Object.keys(TASKS)) {
      done[task] = (await exists(path.join(dir, `${task}.png`))) || (await exists(path.join(dir, `${task}.none`)));
    }
    return send(res, 200, { id, done });
  }

  if (url.pathname === "/api/perceive" && req.method === "POST") {
    const { id, task } = await readJson(req);
    if (!validId(id) || !TASKS[task]) return send(res, 400, { error: "Bad request" });
    const dir = path.join(SCANS, id);
    const out = path.join(dir, `${task}.png`);
    const none = path.join(dir, `${task}.none`);
    if (await exists(out)) return send(res, 200, { url: `/scans/${id}/${task}.png` });
    if (await exists(none)) return send(res, 200, { url: null, abstained: true });
    if (!hasKey()) return send(res, 503, { error: "GEMINI_API_KEY is not set on the server" });

    const key = `${id}:${task}`;
    if (!inflight.has(key)) {
      inflight.set(
        key,
        (async () => {
          const photo = (await readFile(path.join(dir, "photo.png"))).toString("base64");
          const { aspectRatio } = JSON.parse(await readFile(path.join(dir, "meta.json"), "utf8"));
          const started = Date.now();
          const result = await perceive(task, photo, { aspectRatio });
          console.log(`[nb3] ${task} for ${id} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
          if (result.png) await writeFile(out, result.png);
          else await writeFile(none, result.text || "abstained");
          return result;
        })().finally(() => inflight.delete(key)),
      );
    }
    const result = await inflight.get(key);
    return send(res, 200, result.png ? { url: `/scans/${id}/${task}.png` } : { url: null, abstained: true });
  }

  return send(res, 404, { error: "Not found" });
}

async function serveFile(res, file) {
  try {
    const data = await readFile(file);
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

let vite = null;
if (!PROD) {
  const { createServer } = await import("vite");
  vite = await createServer({
    root: ROOT,
    appType: "spa",
    // Scans and logs are written under .cache/; watching them makes Vite reload the page mid-game.
    server: { middlewareMode: true, watch: { ignored: ["**/.cache/**", "**/scripts/**", "**/tests/**"] } },
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
    if (url.pathname.startsWith("/scans/")) {
      const [, , id, file] = url.pathname.split("/");
      if (validId(id) && /^[a-z]+\.png$/.test(file || "") && (await serveFile(res, path.join(SCANS, id, file)))) return;
      return send(res, 404, { error: "Not found" });
    }
    if (vite) return vite.middlewares(req, res);
    const safe = path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, "");
    const file = path.join(ROOT, "dist", safe === "/" ? "index.html" : safe);
    if (file.startsWith(path.join(ROOT, "dist")) && (await serveFile(res, file))) return;
    if (await serveFile(res, path.join(ROOT, "dist", "index.html"))) return;
    send(res, 404, "Not found", "text/plain");
  } catch (err) {
    console.error(err);
    send(res, err.status || 500, { error: err.message || "Server error" });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Hide and Seek running at http://localhost:${PORT}`);
  console.log(hasKey() ? "Nano Banana 3: key found, photo scanning enabled." : "Nano Banana 3: no GEMINI_API_KEY, only built-in rooms are playable.");
});
