// Nano Banana 3 perception calls.
//
// Every map is produced by the standard Interactions endpoint with a plain
// natural-language prompt (no special perception mode), and requested as a
// lossless PNG so flat mask colors and depth colors survive intact. Prompts are
// taken from Google's "Promptable visual perception with Nano Banana 3" guide
// and cookbook, plus the steering sentences it documents.
import "./env.mjs";
import { GoogleGenAI } from "@google/genai";

export const MODEL = "gemini-nano-banana-3";

// Depth: the guide's calibrated rainbow colormap. Colors walk the edges of the
// RGB cube (black -> red -> yellow -> green -> cyan -> blue -> magenta -> white)
// after a power transform, so the image decodes back to meters.
const DEPTH_PROMPT =
  "[TASK: MONOCULAR_METRIC_DEPTH] Produce a metric depth visualization for this image using strictly this continuous rainbow color gradient in meters (do not use any other colormap): black at 0m, dark red at 0.38m, red at 0.80m, orange at 1.28m, yellow at 1.83m, yellow-green at 2.47m, green at 3.23m, aquamarine at 4.14m, cyan at 5.28m, sky blue at 6.73m, blue at 8.71m, violet at 11.6m, magenta at 16.5m, pink at 27.4m, pale pink at 50m, and white at infinity. Along receding ground planes, start at the true physical distance of the bottom image border (~1m on close-ups, ~2m in rooms, ~5-7m cyan/sky blue in street scenes) and blend smoothly without original colors, textures, or shadows." +
  // Steering: the spider walks on glass and mirrors, so both must be solid surfaces.
  " In the case of transparent surfaces (e.g. glass, window), you will predict the depth of the first surface, even if it is transparent." +
  " In the case of reflective surfaces (e.g. mirror), you will predict the depth of the mirror surface itself, not the reflected scene.";

const NORMALS_PROMPT =
  "[TASK: SURFACE_NORMAL_ESTIMATION] Generate a camera-space 3D surface normal map aligned 1:1 with every pixel of this image (+x right, +y up, +z toward viewer; R = (1 - nx)/2 * 255, G = (1 + ny)/2 * 255, B = (1 + nz)/2 * 255): camera-facing (+Z) is light blue (128, 128, 255), left-facing (-X) is pinkish red (255, 128, 128), right-facing (+X) is teal (0, 128, 128), upward-facing (+Y) is light green (128, 255, 128), downward-facing (-Y) is purple (128, 0, 128), tilted up+camera is pale cyan (128, 218, 218), tilted down+camera is indigo-violet (128, 37, 218), tilted left+camera is orchid pink (218, 128, 218), and tilted right+camera is medium blue (37, 128, 218). Preserve flat planes, smooth curved surfaces, thin structures, and sharp orientation boundaries while stripping away all lighting, shadows, and textures." +
  " In the case of reflective surfaces (e.g. mirror, water surface), you will predict the surface normals of the first surface, even if it is reflective.";

// Instance segmentation: one class phrase, the model picks a distinct color per instance.
const OBJECTS_TARGET =
  "piece of furniture or object in the room (not the walls, floor, ceiling, windows or doors)";
const OBJECTS_PROMPT =
  "Based on this image, generate an image of the corresponding instance segmentation map, where each instance of " +
  `"${OBJECTS_TARGET}" is segmented in a distinct color, and the rest of the pixels are solid black. ` +
  `If there is no instance of "${OBJECTS_TARGET}" visible in the image, just reply "Nothing to segment."`;

// Light fixtures, one instance each, so every lamp can be switched on on its own.
const LIGHTS_TARGET =
  "light fixture or artificial light source (lamp with its shade and bulb, ceiling light, chandelier, wall sconce, lantern, candle, string lights; not windows, not reflections, not lit walls)";
const LIGHTS_PROMPT =
  "Based on this image, generate an image of the corresponding instance segmentation map, where each instance of " +
  `"${LIGHTS_TARGET}" is segmented in a distinct color, and the rest of the pixels are solid black. ` +
  `If there is no instance of "${LIGHTS_TARGET}" visible in the image, just reply "Nothing to segment."`;

// Reasoning segmentation: the answer to a question, as a white mask.
const HIDING_QUESTION =
  "Where could a small spider hide in this room, such as dark gaps, openings, and the furniture it could crawl behind or under?";
const HIDING_PROMPT =
  "[TASK: REFERRING_SEGMENTATION] Answer the question by generating an image of the segmentation mask where only the exact concrete visible object(s) or part(s) answering " +
  `"${HIDING_QUESTION}" are filled with solid white and the rest of the image is filled with solid black. ` +
  "Look closely at small or subtle details so the exact answering object or part is cleanly highlighted.";

// The room with every segmented object removed and the background filled in
// (the guide's layer-decomposition idea, asked for as a single "Layer 0").
// Shown when the player holds on furniture to peek behind it.
const EMPTY_PROMPT =
  "Edit this photo: remove every piece of furniture and every object in the room (beds, chairs, tables, desks, shelves, boxes, trunks, plants, lamps, curtains, rugs, toys and pictures) and fill in exactly what would be behind them: the bare floor, walls, windows, doors and ceiling, continuing their materials, patterns and lighting naturally. Keep the camera position, perspective, framing, room geometry, colors and lighting exactly the same so the result lines up pixel for pixel with the original. Photorealistic. Do not add anything new.";

export const TASKS = {
  depth: { prompt: DEPTH_PROMPT, thinking: "minimal", expectText: false },
  normals: { prompt: NORMALS_PROMPT, thinking: "medium", expectText: false },
  objects: { prompt: OBJECTS_PROMPT, thinking: "high", expectText: true },
  hiding: { prompt: HIDING_PROMPT, thinking: "high", expectText: true },
  lights: { prompt: LIGHTS_PROMPT, thinking: "high", expectText: true },
  empty: { prompt: EMPTY_PROMPT, thinking: "high", expectText: false, imageSize: "2K" },
};

let client = null;
function getClient() {
  if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not set");
  if (!client) {
    client = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      // Lossless PNG output and the Nano Banana 3 Interactions fields need v1beta.
      httpOptions: { apiVersion: "v1beta", timeout: 300_000 },
    });
  }
  return client;
}

export function hasKey() {
  return Boolean(process.env.GEMINI_API_KEY);
}

/** Find every image block in an interaction, in order. */
function collectImages(node, out = [], seen = new Set()) {
  if (Array.isArray(node)) {
    for (const v of node) collectImages(v, out, seen);
  } else if (node && typeof node === "object") {
    if (node.type === "image" && typeof node.data === "string" && !seen.has(node.data)) {
      seen.add(node.data);
      out.push(node);
    }
    for (const v of Object.values(node)) collectImages(v, out, seen);
  }
  return out;
}

/**
 * Run one perception task on a PNG and return {png: Buffer|null, text}.
 * `aspectRatio` keeps the output aligned with the (pre-cropped) input.
 */
export async function perceive(task, pngBase64, { aspectRatio, imageSize, retries = 2 } = {}) {
  const spec = TASKS[task];
  if (!spec) throw new Error(`Unknown task ${task}`);
  imageSize = imageSize || spec.imageSize || "1K";
  const imageFormat = { type: "image", mime_type: "image/png", image_size: imageSize };
  if (aspectRatio) imageFormat.aspect_ratio = aspectRatio;
  const request = {
    model: MODEL,
    input: [
      { type: "text", text: spec.prompt },
      { type: "image", data: pngBase64, mime_type: "image/png" },
    ],
    response_format: spec.expectText ? [{ type: "text" }, imageFormat] : imageFormat,
    generation_config: { thinking_level: spec.thinking },
  };

  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const interaction = await getClient().interactions.create(request);
      const text = (interaction.output_text || "").trim();
      if (/nothing to segment/i.test(text)) return { png: null, text, abstained: true };
      const image = interaction.output_image?.data
        ? interaction.output_image
        : collectImages(interaction.steps || interaction).find((b) => b.data !== pngBase64);
      if (image?.data) return { png: Buffer.from(image.data, "base64"), text, abstained: false };
      lastError = new Error(`No image returned for ${task}${text ? `: ${text}` : ""}`);
    } catch (err) {
      lastError = err;
      const status = err?.status ?? err?.code;
      if (typeof status === "number" && status >= 400 && status < 500 && status !== 429) break;
    }
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
  throw lastError;
}

/** Text-to-image, used by scripts/make-room.mjs to create demo rooms. */
export async function generateImage(prompt, { aspectRatio = "16:9", imageSize = "2K" } = {}) {
  const interaction = await getClient().interactions.create({
    model: MODEL,
    input: [{ type: "text", text: prompt }],
    response_format: { type: "image", mime_type: "image/png", image_size: imageSize, aspect_ratio: aspectRatio },
    generation_config: { thinking_level: "high" },
  });
  const image = interaction.output_image?.data ? interaction.output_image : collectImages(interaction)[0];
  if (!image?.data) throw new Error("No image returned");
  return Buffer.from(image.data, "base64");
}
