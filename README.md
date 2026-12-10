![One attic bedroom, shown left to right as a photo, object masks, surface normals, depth, hiding spots, and the finished flashlight game with Itsy the spider caught in the beam](docs/banner.jpg)

# Hide & Seek

A flashlight hide-and-seek game played inside a photo. [Nano Banana 3](https://ai.google.dev/gemini-api/docs) (`gemini-nano-banana-3`) works out the photo's depth, surfaces, and objects, Three.js rebuilds it as a 3D room, and **Itsy** the spider hides behind the furniture. Find her in the dark and catch her.

- **Three rooms included**, playable without an API key.
- **Bring your own room**: upload any photo and play in it about a minute later.
- **Physical light and sound**: furniture casts real shadows, and knocking on things can flush Itsy out.

## Quick start

Requires [Node.js](https://nodejs.org) 22.12 or newer.

```bash
git clone https://github.com/ishuagrawal/hide-and-seek.git
cd hide-and-seek
npm install
npm run dev
```

Open <http://localhost:5173> and pick a room.

### Play in your own photos (optional)

You need a **paid-tier** Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey).

```bash
cp .env.example .env   # then set GEMINI_API_KEY in .env
```

Restart the server, and the **Your own room** card unlocks. Each new photo makes six Nano Banana 3 calls; results are cached in `.cache/`.

### Production build

```bash
npm run build   # bundles the game into dist/
npm start       # serves it
```

## How to play

![Searching the attic bedroom by flashlight](docs/flashlight.png)

1. **Aim** the flashlight with your mouse, or drag on a touchscreen. Itsy bolts as soon as the beam touches her.
2. **Knock** by clicking furniture, walls, or floors. A knock right where she's hiding flushes her out; a nearby one makes her flinch and rustle.
3. **Switch on a lamp** by clicking it. The first unlocks after 60 seconds, then one more every 25 seconds.
4. **Click Itsy** to catch her. Under 30 seconds earns three stars.

Press <kbd>M</kbd> to mute and <kbd>Esc</kbd> to leave the room.

## How it works

### 1. Nano Banana 3 reads the photo

Six plain-English prompts ([`server/nb3.mjs`](server/nb3.mjs)) each return an image aligned with the photo:

| Photo | Depth | Surface normals |
| :---: | :---: | :---: |
| ![Attic photo](docs/layers/attic-photo.jpg) | ![Depth map](docs/layers/attic-depth.png) | ![Normal map](docs/layers/attic-normals.png) |
| The input | Distance in meters, for the 3D shape | Which way surfaces face, for lighting |

| Objects | Hiding spots | Lights | Empty room |
| :---: | :---: | :---: | :---: |
| ![Object masks](docs/layers/attic-objects.png) | ![Hiding spot mask](docs/layers/attic-hiding.png) | ![Light masks](docs/layers/attic-lights.png) | ![Empty room](docs/layers/attic-empty.jpg) |
| What can be knocked or hidden behind | "Where could a small spider hide?" | Lamps you can switch on | What's behind the furniture, for the reveal |

To watch these sweep across a room, click **See what Nano Banana 3 sees** on the title screen.

### 2. The browser builds a 3D room

1. **Decode** the map colors back into meters, directions, and object masks.
2. **Estimate the camera's field of view** by finding the one whose depth best agrees with the normals.
3. **Build a mesh** from the depth, lit by the flashlight. Invisible geometry split at furniture edges casts the shadows.
4. **Fill in what's hidden** by removing the objects from the depth map and extending the floor and walls behind them.

### 3. Itsy hides in it

Itsy walks on the filled-in surfaces, so she can go *behind* the furniture. A navigation grid scores how visible each spot is, and she prefers hidden spots next to places she can peek from. She plans routes that avoid the light and remembers where she's been, so she doesn't camp in one corner.

![Itsy's moods](docs/itsy-expressions.png)

## Project structure

```text
├── index.html
├── src/
│   ├── main.js        # Game loop, UI, and room loading
│   ├── perception/    # Decodes the maps, estimates the camera, fills hidden depth
│   ├── scene/         # Room mesh and flashlight
│   ├── creature/      # Itsy: model, navigation, and behavior
│   ├── game/          # Sound effects
│   └── test/          # Procedural room for development
├── server/            # Web server, Gemini API calls, .env loading
├── public/rooms/      # Built-in rooms
├── scripts/           # Room generator and character portraits
├── tests/             # Headless browser checks
└── docs/              # README images
```

## Development

**Add a built-in room** from a photo or a text prompt (macOS only, needs an API key):

```bash
npm run make-room -- kitchen "Kitchen" "Cupboards and jars" ~/Pictures/kitchen.jpg
npm run make-room -- library "Old Library" "Tall shelves" "A cozy, dimly lit library with a velvet armchair"
```

**Run the smoke test** with the dev server running (macOS with Google Chrome). It plays through a generated test room and saves screenshots to `.cache/smoke/`:

```bash
npm test
```

[`tests/`](tests) also has focused checks for Itsy's behavior, knocking, roaming, and the reveal.

## License

[MIT](LICENSE)
