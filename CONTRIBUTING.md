# Contributing

Thanks for helping. Three rules keep the project light:

1. **No runtime dependencies.** The app and the MCP server run on plain JavaScript and Node's standard library.
2. **No build step to develop.** `index.html` loads ES modules directly. `npm run build` only joins them into one file for people who want to double-click.
3. **Scene logic stays in `src/core`** with no DOM access, so it runs in the browser, in Node and in tests.

## Getting started

You need Node.js 18 or newer. There is nothing to install.

```
npm test
npm start        # http://localhost:4747
```

A few tests also need `python3`. `npm start` creates `scene.json` in the current folder, which git ignores. If you make takes, use a scene outside the repository (`node scripts/serve.js ~/my-scene/scene.json`), so the renders stay out of it.

Change something in `src/`, reload the page, and run `npm test` before opening a pull request. The same tests run on every push and pull request with Node 18, 20 and 22.

If you touch `src/`, `index.html` or `blender/rehearsal_takes/`, run `npm run build` and commit the updated files in `dist/`. A test fails when they are out of date.

If you touch the add-on, also run the Blender tests listed in [docs/BLENDER.md](docs/BLENDER.md#tests). They need Blender and ffmpeg, so they are not part of `npm test`.

## Where things live

```
index.html                  the blocking app (ES modules)
takes.html                  the take wall, served by scripts/serve.js
src/core/                   scene logic and takes, no DOM
src/app/                    canvas drawing and controls
mcp/                        MCP server, and reading and writing scene files
scripts/serve.js            local server that links the app to a scene file
scripts/takes.js            makes takes of a shot and has Blender render them
scripts/shoot.js, studio/   the experimental clip lane
blender/rehearsal_takes/    Blender add-on and headless renderer
blender/tests/              tests that need Blender
dist/                       built files: the one-file app and the add-on zip
examples/                   sample scenes
test/                       npm test
```

## Common changes

- **A new module in `src/`:** add it to `ORDER` in `scripts/build.js`. The build understands `import {a, b} from "./x.js"` and `export function|const|let|class` only.
- **A new pose:** add it to `POSES` in `src/core/util.js`, give it joints in `src/core/figure.js`, and add it to the pose test in `test/core.test.js`.
- **A new model target:** add it to `TARGETS` in `src/core/adapters.js` with its frame rate and limits, add a branch in `formatPrompt`, and record where the numbers come from in `docs/MODELS.md`.
- **A new director's note phrase:** add a rule in `src/core/notes.js`, list it in `NOTE_EXAMPLES` if it is common, and add a test.
- **A new continuity check:** add it in `src/core/continuity.js` with a stable `code`.
- **A new MCP tool:** add the definition to `TOOLS` and a handler to `HANDLERS` in `mcp/server.js`, document it in `docs/AGENTS.md`, and cover it in `test/mcp.test.js`.

Open tasks are in [docs/TASKS.md](docs/TASKS.md). Reports from a Blender version, browser or operating system we have not tried are just as useful as code.

## Format changes

The scene format is the contract with other tools. Additive changes are welcome: give new fields a default in `sanitizeProject` so older files keep loading, and describe them in `docs/FORMAT.md`. Changes that break existing files need a new schema version and a migration.

## Style

Plain, readable JavaScript. Comments say what a block is for. Text in the interface is short and says exactly what a control does. Do not write that something works with a model or an app unless you ran it, and say which version.
