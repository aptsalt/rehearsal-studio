# Rehearsal Studio

Rehearsal Studio helps you plan a shot before you generate it. Block the scene with stick figures, let it make up to 12 different camera takes of the same action, have Blender render them all as rough 3D previews, and pick the one you want.

![The take wall: six takes of one shot, side by side](docs/img/take-wall-desktop.jpg)

With AI video you usually find out where people stand and what the camera does only after a clip has been generated. Here you see those choices first, as cheap previews. Your pick is written into a small scene file that you, your agent or your own video pipeline can use.

It is plain JavaScript plus a Blender add-on, with no runtime dependencies, no account and no GPU needed.

## Try it

### 1. The blocking app: a browser, nothing else

```
git clone https://github.com/aptsalt/rehearsal-studio
```

Open `rehearsal-studio/dist/rehearsal-studio.html` in a browser. It is the whole blocking app in one file. A guide opens the first time; close it, then drag the actors and the camera on the floor plan and press **Play**. Your scene is kept in that browser.

### 2. Camera takes in Blender

You need:

- [Node.js](https://nodejs.org) 18 or newer
- [Blender](https://www.blender.org/download/) 4.0 or newer
- [ffmpeg](https://ffmpeg.org/download.html) on your PATH

There is no `npm install` step. If the `blender` command does not work in your terminal, which is usual on macOS and Windows, say where Blender is first. On macOS that is normally:

```
export REHEARSAL_BLENDER=/Applications/Blender.app/Contents/MacOS/Blender
```

Copy the example scene to a folder of its own. Takes are saved in a `media` folder beside the scene file, so this keeps them out of the repository.

```
cd rehearsal-studio
mkdir -p ~/rehearsal-demo
cp examples/the-offer.json ~/rehearsal-demo/scene.json
```

Make four takes of shot 1:

```
node scripts/takes.js ~/rehearsal-demo/scene.json --shot 1 --count 4
```

Blender runs without a window and renders on the CPU, so the time depends on your machine. On a 20-core desktop these four takes took about a minute and a half when it was idle and four and a half minutes when it was busy. You get one line per take as it finishes, then the list:

```
  T01  0.94  Over Ravi's shoulder on Asha, camera holds still
  T02  0.89  High angle full on Asha, rising up and away
  T03  0.83  Wide to full on Asha, slow push in, 3 cameras
  T04  0.51  Medium close-up to wide on Ravi, pulling back and up
```

The number is a framing score from 0 to 1. It measures geometry, not taste.

Now start the app with that scene:

```
node scripts/serve.js ~/rehearsal-demo/scene.json
```

Open http://localhost:4747, close the guide, and press **Explore takes of this shot**. That opens the take wall. Watch the takes and press **Use this take** on one. Its cameras and cuts are now in your scene file, and **Undo** puts the old ones back. Press Ctrl+C in the terminal to stop the server.

The take in use also shows **Make the real clip**. That button stays off unless you set up the experimental lane described below.

If port 4747 is taken, add `--port 4800`. You can also pick and undo without the browser:

```
node scripts/takes.js ~/rehearsal-demo/scene.json --shot 1 --pick T02
node scripts/takes.js ~/rehearsal-demo/scene.json --shot 1 --undo
```

### 3. Connect an agent

An MCP server gives an agent the same controls: block a shot, make takes, look at the contact sheets, drop the broken ones, and leave the pick to you. For Claude Code, with full paths:

```
claude mcp add rehearsal -- node /full/path/to/rehearsal-studio/mcp/server.js /full/path/to/scene.json
```

For any other MCP client, register a stdio server with the command `node` and the same two arguments. The tools and a working loop are in [docs/AGENTS.md](docs/AGENTS.md).

There is no language model inside this project. The script drafter and the director's notes are small rule-based parsers. Your own agent does the thinking.

## What works and what is experimental

**Works today, with only Node, Blender and ffmpeg:** blocking, takes, Blender renders, the take wall, the pick and the MCP server. Automated tests cover the scene logic, the MCP server, the local server and the takes.

**Experimental: turning a take into a generated clip.** This does not run out of the box. `node scripts/serve.js <scene.json> --studio` turns on a lane that films the picked take in Blender, paints a first frame with an image model and makes a clip with a video model on your own GPU. You have to bring:

- a GPU and a local ComfyUI with Qwen-Image-Edit, LTX-2.5 and its layout-to-render LoRA,
- two scripts that drive them, `finish_still.py` and `finish_video.py`, which are **not** in this repository.

Read it as an example of wiring a pick into a model. Results so far are weak: on the first shot we measured, 10 generated clips gave 2 we accepted. The numbers and what went wrong are in [docs/BLENDER.md](docs/BLENDER.md#recorded-runs-of-the-clip-lane).

**Not tested yet:**

- No creator outside the project has used it that we know of. In our own recorded runs an agent reviewed the takes and chose one; a person did not.
- Stock Blender has been run at version 4.0.2 on Linux only. The add-on's tests and a six-take render also pass on macOS in Angelo 3.3.2, an app built on Blender 5.3.1. Stock Blender 4.2 and later, and Windows, are untested.
- The control videos the app exports (pose skeleton and depth) have not been checked against any video model.
- The interface has been checked in Chrome only, at phone and desktop widths, not in Safari or Firefox or on a real phone.

If you try one of these, please [open an issue](https://github.com/aptsalt/rehearsal-studio/issues) and say what happened.

## What you get for each take

- One clip per camera (up to five), and the edit that cuts between them.
- A `take.blend` file that opens in Blender without the add-on.
- A contact sheet with one row per camera, which is what an agent reviews:

![Contact sheet of a three-camera take](docs/img/take-sheet.jpg)

The wall also works at phone width ([screenshot](docs/img/take-wall-phone.jpg)).

## Use it with your tools

- **Inside Blender.** The **Rehearsal Takes** add-on puts a Rehearsal tab in the 3D view's sidebar: explore takes, load one, look through each camera, play the cut, use the take. See [docs/BLENDER.md](docs/BLENDER.md#the-add-on-inside-blender) to install it.
- **With a hosted video model.** Copy the one-paragraph prompt for each shot from the app.
- **With your own pipeline.** Read the scene file, or `takes.json`, which holds every joint and every camera for every frame. The app also exports prompts for Wan and LTX, OpenPose keypoints, and a video of the camera view as sticks, pose skeleton or approximate depth.

## The blocking app, in short

- Drag actors, props and the camera on a floor plan and watch the shot through the lens.
- Press **Record moves** and drag while time runs. The shot loops, so you can layer one performer after another.
- Lens, height, Dutch tilt, handheld shake, follow an actor, one-tap framing, up to five cameras with a cut list.
- Timed dialogue, action notes, a first draft of shots from a script, and plain-language director's notes.
- A continuity check for crossed lines, position jumps and likely jump cuts.

## Docs

- [docs/BLENDER.md](docs/BLENDER.md): takes, the Blender add-on, the command line, the takes file, recorded runs.
- [docs/AGENTS.md](docs/AGENTS.md): MCP tools and agent recipes.
- [docs/FORMAT.md](docs/FORMAT.md): the scene format.
- [docs/MODELS.md](docs/MODELS.md): what we state about video models, with sources.
- [docs/PRD.md](docs/PRD.md), [docs/ROADMAP.md](docs/ROADMAP.md) and [docs/TASKS.md](docs/TASKS.md): what it is for, what comes next, and open tasks you can pick up.

## Develop

```
npm test          # the automated tests; a few also need python3
npm run build     # rebuilds dist/ after a change to src/, index.html or the add-on
```

There is no build step while developing. [CONTRIBUTING.md](CONTRIBUTING.md) has the ground rules and where things live.

## Licence

MIT. See [LICENSE](LICENSE).
