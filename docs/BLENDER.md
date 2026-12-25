# Takes in Blender

You block a shot on a floor plan in Rehearsal Studio. Blender turns that blocking into rough 3D previews: several different **takes** of the shot, each rendered from every camera, so you choose between options at the start instead of changing one option again and again.

```
block the shot  ->  agents make N takes  ->  Blender renders every take from every camera
                ->  agents review the sheets  ->  the creator picks on the take wall
                ->  the pick is written back into scene.json
```

A take is one complete way to film the same performance: a camera setup, a famous move, a multi-camera cut pattern and, if asked for, a blocking variant.

## Who does what

- **The JS core (`src/core/takes.js`) does all the maths.** It makes the take variants, scores them and bakes every actor joint and every camera for every frame. It is the same tested code the app uses.
- **Blender does no scene maths.** `blender/rehearsal_takes/` reads the baked frames and builds what they say: mannequins, prop boxes, a floor, cameras A to E and timeline markers for the cuts. Then it renders.

This keeps one source of truth. A take looks the same in the browser and in Blender because both read the same numbers.

## What you need

- Node.js 18 or newer.
- Blender 4.0 or newer. What has actually been run is listed under [Blender versions and Blender-based apps](#blender-versions-and-blender-based-apps).
- ffmpeg on your PATH, used to make the clips, the cut and the contact sheet from the rendered frames.

If `blender` is not a command in your terminal, set `REHEARSAL_BLENDER` to the Blender program, for example `/Applications/Blender.app/Contents/MacOS/Blender` on macOS. The command line, the local server and the MCP server all read it.

## Headless: no Blender window

```
node scripts/takes.js my-scene.json --shot 1 --count 8
```

| Option | Meaning |
| --- | --- |
| `--shot <n or id>` | Shot number starting at 1, or the shot's id |
| `--count 6` | How many takes, 1 to 12 |
| `--fps 12` | Frame rate of the playblasts |
| `--width 640` | Frame width in pixels. Height follows the scene's aspect |
| `--blocking` | Also vary where the actors stand and move. These staging variants come on top of `--count` |
| `--no-render` | Write `takes.json` and stop |
| `--verbose` | Show Blender's own log instead of one line per take |
| `--blender <path>` | Blender binary. Otherwise `REHEARSAL_BLENDER`, otherwise `blender` on your PATH |

It writes `media/takes/<shot id>/takes.json` beside the scene file, then runs:

```
blender -b --factory-startup -P blender/rehearsal_takes/cli.py -- render <takes.json>
```

You can run that line yourself. `--take T03` renders one take, and `--force` renders takes that already have media again (without it, takes that have their clips are skipped). Takes are rendered one after another, and the media paths are written back into `takes.json` after each take, so a run that stops halfway keeps what it finished.

Each take gets a folder beside `takes.json`:

```
media/takes/<shot id>/
  takes.json
  T01/A.mp4  T01/B.mp4 ...   one clip per camera
  T01/cut.mp4                the edit, made from the same rendered frames (nothing is rendered twice)
  T01/sheet.jpg              contact sheet, the image agents review
  T01/take.blend             the built scene, to open and adjust
```

The defaults (640 by 360, 12 frames a second) are previs on purpose. Twelve takes with five cameras is sixty clips; keep them small.

The render engine is Cycles on the CPU with few samples and no denoiser. It needs no graphics driver or display. On the machine this was built on, Workbench and EEVEE crashed when run without a window. Where they do work, set `REHEARSAL_TAKES_ENGINE=workbench` (or `eevee`) for faster renders. `REHEARSAL_FFMPEG` points at a specific ffmpeg.

Measured on one idle 20-core Arm Linux machine (Blender 4.0.2, Cycles on the CPU, 640 by 360, 61 frames a camera, one Blender at a time): a one-camera take renders in about 7 to 14 seconds, a three-camera take in about 30 seconds and a five-camera take in about 58 seconds. Seven takes of the first shot of the example (`--count 6 --blocking`) took 138.5 seconds to render and 140 seconds in all; four takes of the second shot took 65 seconds. When the same machine was busy with other work, four takes of the first shot took 272 seconds instead of 84.

To write one take into the scene from the command line (this is what the panel's **Use this take** runs), and to put the shot's own camera and cuts back afterwards:

```
node scripts/takes.js my-scene.json --shot 1 --pick T03
node scripts/takes.js my-scene.json --shot 1 --undo
node scripts/takes.js my-scene.json --shot 1 --redo
```

`--undo` puts the cameras and cuts back. Actors and props go back too when the take had changed them, unless you have edited them since: then your edit stays. `--redo` takes the undo back.

### Exploring again

Running the command a second time on the same shot does not start over. The take in use and the takes marked `keep` stay in `takes.json` with their clips and notes; the others are replaced and their folders removed. A take that stays keeps its own length, size and frame rate when the shot has changed since (`made` in the file), and the take wall says so. Without Blender, a run that would delete rendered takes is refused. New takes are numbered after every take the shot has ever had (`lastTake` in the file), so an id, and the clip a scene points at, is never reused for different content. Delete `media/takes/<shot id>/` to start from T01.

### One render at a time

Blender is started by the take wall, by the MCP tool, by this command and by the Blender panel, each in its own process. Before any of them starts Blender it takes a lock file, `rehearsal-takes-render.lock` in the system temp folder (set `REHEARSAL_RENDER_LOCK` to move it), holding its process id and Blender's. While that process is alive every other one is refused with "Takes are already being rendered by another window or agent. Wait for them to finish." and changes nothing. A lock left by a process that is gone is ignored.

Changes to `takes.json` (a review, a pick, Blender writing a finished take's clips) are each read, changed and written in one step under `takes.json.lock`, so a review made while a take finishes rendering does not lose that take's clips, or the other way round. Every change to the scene file works the same way under `scene.json.lock`.

### Tests

```
python3 blender/tests/smoke_test.py      # renders the fixture headless and checks every output (about 20 s on an idle machine)
python3 blender/tests/parity_test.py     # no render: Blender's cameras must put every joint where the JS core says, to 0.5% of the picture
blender -b --factory-startup --python blender/tests/ui_register_test.py   # the add-on registers and its operators run
```

The parity test covers roll, handheld shake, coverage cameras and the 16:9, 9:16 and 2.39:1 shapes. These need Blender and ffmpeg, so they are not part of `npm test`.

## The add-on: inside Blender

The same folder is an ordinary Blender add-on called **Rehearsal Takes**. It adds a **Rehearsal** tab to the 3D viewport sidebar (press N) with one panel, Takes:

1. Choose the `scene.json` and the shot.
2. **Explore takes** runs the same Node CLI as above (count, blocking and render are options on the panel) and lists the takes with their scores and any review notes.
3. **Load take** builds the selected take in the current scene. The A to E buttons look through each camera, and **Play cut** plays the edit with the cameras switching on the timeline.
4. **Use this take** writes the take back into `scene.json`.

The panel does no maths of its own, so it needs Node.js and this repository on the same machine. An add-on installed from the zip does not know where the repository is: set the path in the add-on's preferences, or in `REHEARSAL_REPO`.

Install on Blender 4.0 or 4.1:

1. Use `dist/rehearsal_takes.zip` from this repository (`npm run build` makes it again after a change).
2. Edit > Preferences > Add-ons > Install, choose the zip, and tick **Rehearsal Takes**.

On Blender 4.2 and later the same zip is meant to install as an extension (it carries a `blender_manifest.toml`): Edit > Preferences > Get Extensions > the drop-down menu at the top right > Install from Disk ([Blender manual](https://docs.blender.org/manual/en/4.2/editors/preferences/extensions.html)). We have not done this install in a stock Blender yet.

A built take is plain Blender data: mesh mannequins, boxes, camera objects with keyframes, and timeline markers bound to cameras. Nothing in it depends on the add-on once it is built, so `take.blend` opens anywhere.

## Blender versions and Blender-based apps

This is an ordinary Python add-on. It uses the public `bpy` API: no compiled code, no network, no extra Python packages. An app built on Blender that keeps the Python API and the add-on system should be able to load it the same way.

What has actually been run:

- **Stock Blender 4.0.2, Linux aarch64.** Headless renders, the automated tests, and the panel clicked through in a window.
- **[Angelo](https://github.com/call-me-sensei-app/angelo) 3.3.2, an app built on Blender 5.3.1, macOS on Apple silicon (25 December 2026).** `ui_register_test.py` passes, `smoke_test.py` passes, and a six-take explore rendered 6 of 6 in 124 s with `--blender` pointing at the app's binary. The sheets were checked by eye. The panel was not clicked in a window there, and Angelo's own agent was not tried.

Stock Blender 4.2 LTS and 5.x and every other fork are untested; the code avoids API that is known to have changed between those versions where practical, but that is intent, not a test result. If you run it elsewhere, please open an issue with the version and what happened. Task 10.7 in [TASKS.md](TASKS.md) tracks this.

## Agents

The MCP server exposes the loop as four tools: `explore_takes`, `list_takes`, `review_take` and `pick_take`. The working loop, including what counts as a fault worth dropping a take for, is "Takes up front" in [AGENTS.md](AGENTS.md). Agents review; the creator picks.

The creator's side is the take wall, `takes.html`, served by `node scripts/serve.js my-scene.json` and opened from the app. It shows the takes of a shot side by side with the agents' notes, and picking there does the same as `pick_take`.

## The takes file

`<scene folder>/media/takes/<shot id>/takes.json`, schema `rehearsal-takes/0.1`. It is written in one step (a temporary file, then a rename), so a reader never sees half a file.

```json
{
  "schema": "rehearsal-takes/0.1",
  "shotId": "k3x9ab", "shotName": "The offer", "aspect": "16:9",
  "fps": 12, "width": 640, "height": 360, "duration": 5,
  "takes": [ {
    "id": "T01",
    "label": "Wide master, slow push in",
    "why": "Holds both actors and closes in as the offer is made.",
    "score": 0.82,
    "parts": {"setup": "...", "move": "...", "cuts": "...", "blocking": "as blocked"},
    "shot": { },
    "baked": {
      "frames": 61,
      "props":  [{"label": "Table", "x": 0.2, "y": 0.5, "w": 1.2, "d": 0.8, "h": 0.75, "rot": 0}],
      "actors": [{"id": "k1", "name": "Asha", "color": "#e03131",
                  "frames": [{"x": -4.6, "y": -2.2, "facing": 0.4, "pose": "stand",
                              "joints": {"neck": [-4.6, 1.45, -2.2]}}]}],
      "limbs":  [["neck", "shR"]],
      "cameras": [{"id": "A", "name": "Master",
                   "frames": [{"x": 0.8, "y": 5.6, "h": 1.5, "tx": 0.2, "ty": 0.5, "th": 1.1, "roll": 0, "lens": 35}]}],
      "cuts":   [{"t": 0, "camera": "A"}, {"t": 2.4, "camera": "B"}]
    },
    "media": {"cameras": {"A": "T01/A.mp4", "B": "T01/B.mp4"}, "cut": "T01/cut.mp4",
              "sheet": "T01/sheet.jpg", "blend": "T01/take.blend"},
    "review": {"verdict": null, "note": "", "by": ""},
    "picked": false
  } ]
}
```

| Field | Meaning |
| --- | --- |
| `id` | `T01`, `T02` and so on. Also the take's folder name, so only letters, numbers, `-` and `_` are accepted. Never reused: a later exploration numbers on from `lastTake` |
| `label`, `why` | Short name, and one plain sentence on what the take gives the scene. Both are written from what the camera measurably shows: the size words (wide, full, medium, medium close-up, close-up) are the height the frame covers at the actor, at the start and at the end; "two-shot" and "over X's shoulder" are only used when both heads project into the frame for most of the shot |
| `score` | 0 to 1 from the geometric scorer. Camera takes are sorted best first, then the staging variants. It measures framing, not taste: a take that crops the head of the person it is for, or films their back at the key moment, is marked down |
| `parts` | The ingredients in words: `setup`, `move`, `cuts`, `blocking` |
| `shot` | The full shot object for this variant, in the scene format ([FORMAT.md](FORMAT.md)). Picking copies from here |
| `baked.frames` | `round(duration * fps) + 1`. Frame `i` is at `i / fps` seconds |
| `baked.props` | Boxes, as in the scene format. `paint` is a flat colour by kind of object (`propColour`), used only in the painter's frame |
| `baked.room` | `{x0, x1, y0, y1, h, colour}` in scene coordinates, or `null` out of doors: walls and a ceiling for the layout video and the painter's frame (`roomOf`). The previs does not draw them. Every shot with the same look words and the same objects gets the same room |
| `baked.actors[].paint` | The actor's marker colour in the painter's frame (`paintColour`: red, blue, green, yellow, purple, orange by cast order) |
| `baked.actors[].frames[]` | Position, facing and pose per frame, and `joints`: joint name to `[x, h, y]` |
| `baked.limbs` | Pairs of joint names to draw as limbs. The same for every actor |
| `baked.cameras[].frames[]` | Camera position `x, y, h`, the point it looks at `tx, ty, th`, `roll` in degrees, `lens` in mm on a 36 mm wide sensor |
| `baked.cuts` | The edit: `{t, camera}`. Always starts at `t: 0` |
| `media` | Paths relative to the folder of `takes.json`. `null` until Blender has rendered |
| `review` | `verdict` is `null`, `"keep"` or `"drop"`, with a one-line `note` and who gave it in `by` |
| `picked` | `true` on the one take the creator chose |
| `lastTake` (file) | The highest take number this shot has had, so ids are never reused |
| `before` (file) | Present while a take is in use: the shot's own `cam`, `aim`, `camName`, `cameras` and `cuts` (and `chars`, `props` when a take changed the blocking) from before the first pick. Undo writes it back and removes it |
| `redo` (file) | Present after an undo: what the undo replaced, and the id of the take that was in use. Redo writes it back and removes it |
| `made` | Only on a kept take that differs from the rest of the file: its own `fps`, `width`, `height`, `duration` and `aspect`, which stand in for the file's |

### Coordinates

Scene coordinates are those of the scene format: `x` left to right, `y` from the back (negative) to the front (positive), `h` up, in metres. Joints are `[x, h, y]`.

Blender is Z up, so the builder maps a scene point to the Blender world as:

```
X = x     Y = -y     Z = h
```

### Writing your own renderer

Nothing in `takes.json` is specific to Blender. Any tool that can place boxes, draw limbs between named joints and aim a camera at a point can render a take from `baked` alone. Fill in `media` when you are done and the take wall and the MCP tools will show your renders.

### Picking

Picking a take (take wall, Blender panel or `pick_take`) copies its `cam`, `aim`, `camName`, `cameras` and `cuts` into the shot in `scene.json`, and its `chars` when the blocking differs. When the take has a rendered cut, the shot also gets a `takes` entry pointing at `media/takes/<shot id>/<take>/cut.mp4`, noted "Previs take T01: label". The take is marked `picked` in `takes.json`.

## Shoot: from the picked take to a generated clip (experimental)

This lane does not run out of the box. It needs a GPU, a local ComfyUI with Qwen-Image-Edit, LTX-2.5 and its layout-to-render LoRA, and two scripts that are not in this repository, `finish_still.py` and `finish_video.py` (set `STUDIO_FINISH_DIR` to their folder; there is no default). A job stops at once and says what is missing. Settings are `STUDIO_...` lines in `studio/local.env`, which git ignores; the comments at the top of `scripts/studio.js` and `studio/worker.py` name them.

When it is set up, the take in use drives the local studio (`scripts/studio.js`, `studio/worker.py`), so the clip is generated from the same cameras and moves as the previs.

```
node scripts/shoot.js <scene.json> --shot 1 [--cameras A,B] [--server http://localhost:4747]
```

The server must be running with `--studio` (`node scripts/serve.js <scene.json> --studio`). Give `--server` when it runs on another port than 4747. The request is `POST /api/takes/shoot {shot, cameras?}` (409 with a plain message when `--studio` is off, 400 when no take is in use). It queues one studio `shot` job per camera at once (state `layout`, camera A first), then runs

```
blender -b --factory-startup -P blender/rehearsal_takes/cli.py -- layout <layout-job.json> --take <Txx> --out-dir <dir> [--cameras A,B]
```

under the same machine-wide render lock as the takes, and copies each camera's mp4 to `media/<shot id>/[cam-X/]layout.mp4`. When the videos are in place the jobs start, one at a time; if Blender fails the jobs fail with its message. Cameras default to those the take's cuts use, plus A. Progress is in `GET /api/studio`; on the take wall the take in use shows "Make the real clip", live job states, each generated clip beside the previs of the same camera, and Accept / Re-roll per camera. When every camera has an accepted clip, "Build the cut" queues the existing cut job.

The layout video shows the room's walls and ceiling as well as the people and objects, so the painted room has something to move with when the camera pans. (Not yet proven on a generated clip: task 10.52 in [TASKS.md](TASKS.md).) The prompts name only the objects the camera clearly sees, counting people in front of them.

Next to each camera's layout video the layout step writes two stills for the first-frame painter, which are never part of a clip:

- `layout-paint.png`: frame 0 with one flat marker colour per actor, each object in a flat colour of its own, and the room's walls in the wall colour named in the look words. The still prompt says who is who by colour and that the walls and blocks stay where they are. This frame, not a reference image, is what keeps the people and the room the same across cameras: every second image tried (camera A's frame, a cut-out board, a style swatch of the empty set, a cast sheet) was copied as layout or pasted in as extra people.
- `layout-set.png` (camera A only): the same frame with nobody in it.

The worker (`studio/worker.py`) paints the first frame from `layout-paint.png`, then checks it before any clip time is spent (`studio/framecheck.py`): a person detector in the local ComfyUI counts the people and compares them with the figures the layout expects (`expectedPeople`), and a colour test finds an actor left as a mannequin. A frame with an extra person, a missing one or an unpainted one is painted again with another seed, up to `STUDIO_FIRST_TRIES` times (default 4, about a minute each). If none passes, the job fails with the reason and no clip is made. After the clip the middle and last frames are counted too and any problem is added to the clip's note. Without the detector model the check is skipped and the note says so.

Every step is logged to `media/metrics.jsonl`. `node scripts/metrics.js <scene.json>` prints a summary per shot and writes `media/proof.html`, a self-contained phone page with the take sheets, the pick, the layout frame, the painted first frame, each clip next to its previs, the numbers and the raw timeline. The take wall links to it (`/media/proof.html`, rebuilt on every request).

The studio prompts carry a frame gate (a fixed checklist of what a good frame must have): its image block is added to the still prompt and a shortened clip block to the clip prompt (without the label words, and without the camera-move sentence, because the layout decides the camera).

## Recorded runs of the clip lane

These are our own runs on one machine. An agent reviewed the takes and chose one; no person picked them. The scene files and logs are not in this repository.

### First run, 24 December 2026: one shot

Shot "Asha walks in" (5 s, two actors, a table and a door).

- Explore: 7 takes rendered in 252 s (640 by 360, 12 fps, Cycles on the CPU, machine busy). An agent kept 4 and dropped 3.
- Pick: take T05 (wide, over Ravi on Asha, over Asha on Ravi), 22 s after the takes were ready. The agent chose it, not a person.
- Layout: three 24 fps clay layouts, 323 s and 402 s for two layout runs.
- Clips: 10 generations over four rounds, 308 to 380 s of GPU each, 57 GPU minutes in all. Waiting for the shared GPU took 323 minutes.
- Accepted: cameras B and C on round 4 (4 of 5 each). Camera A is not accepted. That is 5 generations per accepted clip.
- First-frame tests: 20 single frames, about a minute each, outside the clip count.

What went wrong, in order, and what fixed it:

1. Nose pegs painted as rods on faces, the table left as a grey block beside an invented desk, a person behind the camera painted into the room. Fixed by the nose bump, by naming only the people in frame, and by the block-to-object line.
2. Cameras B and C copied camera A's desk and a second person into their frame edge. The cause was painting them with A's first frame as a second image. A board of cut-outs in its place was worse. Fixed by using no second image.
3. With no second image the painter did not know which figure was who and still added a person in about half the first frames. Saying who is who (pose, side, near or far, facing or from behind) helped; a colour-coded frame for the painter helped more in tests. The clean frames were chosen by eye and the clips made from them.

Since then the layout figure is one smooth body and a door is one solid leaf (the wide shot had shown the figure's joints through clothes, and a doubled door), and the worker checks every first frame before it makes a clip.

### Second run, 25 December 2026: a four-shot scene

- Explore: 24 takes rendered in 495 s, which also gave a 21 second previs of the whole scene without a GPU.
- First frames: on the 7 clips made with the automatic check, 7 of 7 first frames had the right people on the first try. The check also stopped one shot three times before any clip was made.
- Accepted: none of those 7 clips. Each run exposed a fault in the set, fixed since.

Still open: objects and faces can change between cameras (task 10.45), the room can move when another take is picked (10.48), and a clip is judged by eye against its previs (10.35).
