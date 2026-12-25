# Rehearsal Studio

Stick-figure blocking and previs for AI video, with an MCP server so agents can read and edit the direction. Version 0.2 is built and tested.

Read these before changing anything:

1. `docs/PRD.md` for what the product is, what exists, what is unproven and the principles.
2. `docs/TASKS.md` for the open tasks, grouped by area.
3. `docs/FORMAT.md` for the scene format, which is the contract with other tools.

## Commands

```
npm test          # node --test: core logic and a full MCP session
npm run build     # writes both files in dist/: the single-file app and the Blender add-on zip
npm start         # http://localhost:4747, app linked to ./scene.json
npm run mcp       # MCP server on stdio for ./scene.json
```

There are no dependencies to install.

## Layout

```
index.html           app shell and all CSS; loads src/app/main.js as a module
src/core/            scene logic. No DOM. Runs in the browser, in Node and in tests
  util.js            constants (STAGE, POSES, LENSES) and helpers
  project.js         example and empty scenes, sanitizeProject (validation and migration)
  sampling.js        reading and editing keyframe tracks
  figure.js          stick figure joints, OpenPose mapping
  camera.js          lens and projection maths, framing helpers
  describe.js        blocking and camera moves in words, the structured prompt
  adapters.js        model targets, prompt formats, JSON, tracks and pose exports
  continuity.js      continuity checks
  draft.js           script to first-pass shots (rule based)
  notes.js           plain-language director's notes (rule based)
  takes.js           several takes of one shot, baked per frame for Blender; review and pick
src/app/render.js    canvas drawing: stick, pose and depth views, floor plan
src/app/main.js      state, controls, live capture, undo, exports, live link
src/app/saver.js     saves the scene to the local server: one at a time, tried again until it works
src/app/takes-wall.js  the take wall (loaded by takes.html, not in the single-file build)
mcp/server.js        MCP server: JSON-RPC over stdio, 31 tools
mcp/store.js         scene file and takes file read and write
scripts/serve.js     local server linking the app to a scene file
scripts/build.js     concatenates modules into the single-file app; a new module must be added to its ORDER list
scripts/pack-addon.js  zips the Blender add-on
scripts/shoot.js, scripts/studio.js, studio/   the experimental clip lane
scripts/takes.js     takes CLI: writes takes.json, runs Blender headless, --pick
takes.html           take wall served by scripts/serve.js (not in the single-file build)
blender/             rehearsal_takes add-on (build, render, cli, ui) and its tests; see docs/BLENDER.md
test/                npm test: core, MCP, takes, server, and safety.test.js (data loss and bad input)
```

## Rules

- **No runtime dependencies.** Dev dependencies for testing and linting are fine.
- **No build step to develop.** `index.html` must keep working from `npm start` with plain ES modules.
- **`src/core` never touches the DOM.**
- **The build script is a simple concatenator.** It handles `import {a, b} from "./x.js"` and `export function|const|let|class` only. Do not use default exports, `export {}` lists, namespace imports or two modules with the same file name.
- **The format is backward compatible.** New fields get a default in `sanitizeProject` and a line in `docs/FORMAT.md`. A breaking change needs a new schema version and a migration, with tests that load old files.
- **Every change to `src/core` or `mcp` comes with a test.**
- **Rebuild before committing** anything under `src/`, `index.html` or `blender/rehearsal_takes/`, and commit `dist/` with it.
- **Phone first.** Check new interface at 390 px wide. Controls need to work with one finger.
- **Interface text** is short, sentence case, and says exactly what a control does. Errors say what went wrong and what to do.
- **Do not state facts about third-party models from memory.** Check current documentation, record the source in `docs/MODELS.md`, and never write that something works with a model unless it was run against it.
- **Ask the owner before**: pushing to any remote, publishing to npm, changing the licence, or adding a runtime dependency.

## How to work

1. Pick a task in `docs/TASKS.md`.
2. Read the files it names. Write the test first where that is practical.
3. Make the change, run `npm test` and `npm run build`.
4. For interface changes, open `dist/rehearsal-studio.html` in a headless browser at 390 by 844 and look at it once.
5. Remove the finished task from `docs/TASKS.md`, update the docs it affects, and commit with a message that says what changed and why.
6. If you find a defect or a missing piece, add it to `docs/TASKS.md` instead of fixing it silently in an unrelated commit.

## Things that are easy to get wrong

- Coordinates: `x` is left to right, `y` is back to front on the plan (the camera usually sits at positive `y`), `h` is height. 3D points in the code are `[x, h, y]`.
- Pose and facing hold from a key until the next key. Position interpolates.
- `look` in the scene file is `"travel"`, `"cam"` or an actor id. The MCP tools accept and return actor names and `"camera"` instead.
- Recording a camera move switches `cam.ease` off on purpose.
- `window.rehearsal` exposes the scene and a few functions for tests.
- The app stores the scene in `localStorage` under `rehearsal-studio-v1`. Keep that key so existing scenes still load.
- When the page runs inside a Claude artifact, files are saved through `claude.use("downloads")`. Outside it, a normal download link is used. Keep both paths.
