# Tasks

Open tasks, grouped by area. Each says what is missing and, where it helps, how to know it is done. Pick any of them; for a larger one, open an issue first so two people do not do the same work. Remove a task when it is finished and add new ones as they are found. Numbers are stable so other documents can point at them. Background is in [PRD.md](PRD.md).

## Repository and app

- [ ] **1.2 Browser smoke test.** Add `test/browser/smoke.mjs` using Playwright as a dev dependency only. At 390 by 844 it checks that `dist/rehearsal-studio.html` loads with no errors, a simulated drag while recording creates keys, undo removes them, a note changes the shot, script draft creates shots, each export tab is non-empty, and all three view styles draw non-blank canvases (`window.rehearsal` exposes the hooks). Then the same for the take wall: list, pick, undo. Add `npm run test:browser` and a CI job.
- [ ] **1.4 Pose tab cost.** Build the pose keypoints text only when the tab is opened or Save or Copy is pressed, and show its size.
  Done when: editing with the Pose tab open no longer regenerates the JSON on every change.
- [ ] **1.5 Dense timeline keys.** When keys are closer than a finger width, draw them as a bar for the span and open a small list on tap.
  Done when: a 20-key take can be navigated on a 390 px screen.
- [ ] **1.6 Keyboard access to the floor plan.** Arrow keys move the selected item by 0.1 m (1 m with Shift) at the current time, Tab cycles the selection.
  Done when: a shot can be blocked without a pointer.
- [ ] **1.7 Lint.** Add ESLint with a minimal config as a dev dependency, fix what it finds, run it in CI.
- [ ] **1.9 Live link merge.** When the scene file changed elsewhere, the app keeps its edit only if the other writer changed nothing but takes; otherwise it loads the file and the edit is one Undo away. A real merge is open.
- [ ] **1.10 Access token.** `REHEARSAL_ALLOWED_HOSTS` opens the local server to other machines with no login. Add a token for that case.
- [ ] **1.13 No inline script in the one-file build.** `dist/rehearsal-studio.html` carries its script inside the page, so `index.html` has to allow inline script (the server sends a stricter policy). Let the build write a hash of the script instead.
- [ ] **1.14 A newer scene file.** A file with a schema newer than this version is loaded and saved back as 0.2, which drops what this version does not know. Refuse to save it and say so.
- [ ] **1.15 Links and locks.** A `scene.json` that is a link is replaced by a plain file on the first save. A lock file whose process id now belongs to another program blocks saving until the file is removed by hand; store a start time with the id.
- [ ] **1.12** A `CHANGELOG.md`, version tags, and the blocking app on GitHub Pages.

## Control videos and exports

- [ ] **2.1 Frame-exact export.** Add an export that steps the clock frame by frame and writes exactly N frames at the target rate. Prefer WebCodecs `VideoEncoder` with a tiny MP4 or WebM muxer written in the repo; fall back to a PNG sequence in a zip. Use `wanFrames()` for Wan.
  Done when: exporting a 5 s shot for the Wan target yields exactly 81 frames at 16 fps, checked by a test that counts frames.
- [ ] **2.2 Complete the model facts.** [MODELS.md](MODELS.md) covers Wan 2.1, VACE and LTX prompts. Add Wan Fun Control, LTX frame counts and lengths, and one hosted model, and correct `TARGETS` to match.
  Done when: every number in `TARGETS` has a source in `docs/MODELS.md`.
- [ ] **2.3 Validation run.** Generate the example scene with the pose export and with the depth export. Save inputs, settings and results under `docs/validation/`.
  Done when: there is a written result per export type saying whether the model followed the camera and the blocking, with frames to show it.
- [ ] **2.4 Tune or change approach.** From 2.3, adjust limb thickness, keypoint size, depth range and resolution. If stick-derived depth does not work, add a fuller body to the depth view only, or say plainly in the README that it does not work and why.
- [ ] **2.5 Workflow recipe.** Add `docs/recipes/wan-control.md` with step-by-step instructions and, if ComfyUI is used, a workflow file.
- [ ] **2.6 Camera path export.** Export camera extrinsics and intrinsics per frame in a commonly used layout for camera-controlled models (say which one and why in `docs/MODELS.md`), as an export tab and an MCP tool.
- [ ] **3.4 Exports that follow the cuts.** Prompts and control videos per camera segment, plus a cut list. Continuity checks run across the cuts inside a shot.
- [ ] **3.5 Retire copied coverage.** The "Coverage angle" menu still copies the shot. Now that a shot has real cameras, make it add a camera, and remove `coverageOf` after migrating old files whose performance still matches.

## Agent tools

- [ ] **4.1 Headless pose frames.** A `render_pose_frames` MCP tool writes a PNG sequence to a folder using a small software rasteriser and Node's built-in `zlib`.
  Done when: a test renders a frame and checks known pixels.
- [ ] **4.2 Headless depth frames.** The same for the depth view.
- [ ] **4.3 MCP prompts.** Expose the working loops in `docs/AGENTS.md` as MCP prompts (`prompts/list`, `prompts/get`).
- [ ] **4.4 Compare a generated clip.** A tool that accepts per-frame pose keypoints estimated from a clip (the agent runs the estimator) and returns per-actor position error and whether the camera move matched.
- [ ] **4.5 Scene versions.** Keep the last 20 versions of the scene file beside it, with `list_versions` and `restore_version` tools.
- [ ] **10.8 Takes as a job.** `explore_takes` answers only when every take is rendered. Return at once and add a `render_status` tool, so a client with a short tool timeout can poll.
- [ ] **10.27 Undo everywhere.** Undoing a pick, and taking that undo back, work on the take wall and with `--undo` and `--redo`, but there is no MCP tool and no button in the Blender panel.

## Blocking

- [ ] **5.1 Backdrop image** under the floor plan, with scale and offset, stored beside the scene file and referenced by relative path.
- [ ] **5.2 Character reference image** per actor, carried into exports as a path.
- [ ] **5.3 Scratch audio.** Load an audio file, show its waveform on the timeline, play it in sync.
- [ ] **6.1 Gaze** separate from body facing, as a key field with the same values as `look`.
- [ ] **6.2 Curved paths.** Optional Catmull-Rom interpolation per actor.
- [ ] **6.3 Walk manner** per key (hurried, tired, sneaking) changing lean, stride and the prompt wording.
- [ ] **6.4 Carry props.** A prop can be attached to an actor between two times.
- [ ] **10.49 Props that stand on props.** A prop is a box from the floor. The Blender build starts a prop at the top of a lower, wider prop it stands on (a lamp on a desk), but the app's own views draw a column. Give props a base height in the format, or use the same rule in `src/app/render.js`.

## Takes in Blender

- [ ] **10.7 More Blender versions.** Run the add-on on stock Blender 4.2 LTS and 5.x, on Windows, and with the panel open in another Blender-based app. Record what was run and what broke in [BLENDER.md](BLENDER.md).
- [ ] **10.9 Fault checks before rendering.** Find a subject outside the frame, a camera inside a prop, or a crossed line in the baked data, so nobody reviews obviously broken takes.
- [ ] **10.10 Vision review recipe.** A fixed checklist and example sheets for agents.
- [ ] **10.12 Better stand-ins.** Mannequins are built from stick joints. Allow rigged characters or an imported set in the Blender build.
- [ ] **10.15 Staging with something in between.** When a prop stands between two actors, `--blocking` offers only the mirrored variant. Add a second one that works in that case.
- [ ] **10.23 Reframe the example.** The example scene's own camera (shot 1) ends with Asha's head above the frame.
- [ ] **10.24 Finer scores.** Many takes tie on the same score, so their order comes from the variety pass, not from quality. Give `scoreSetup` finer terms: headroom, lead room, face angle to the lens.
- [ ] **10.25 Staging variants that differ in one way.** A staging variant with no matching camera take falls back to its own best camera, so it differs in two ways at once. Film every variant like an existing take, or do not offer it.
- [ ] **10.26 Honest progress.** The take wall's progress line counts carried-over takes as already rendered ("take 3 of 8" on a second explore). Count only the new ones.
- [ ] **10.47 Show what the edit uses.** Contact sheets mark the frames that are in the edit, but the take wall plays each camera at full length without saying which part is used. Mark it there too, and render a clip only for the time the cut uses.
- [ ] **10.50 A damaged takes file.** Broken JSON in `takes.json` is reported and left alone. A file that parses but has the wrong shape inside (`cameras` as text, say) still gives an unclear error.
- [ ] **10.51 Clean command on Windows.** `_alive` in `blender/rehearsal_takes/cli.py` tests a process id with `os.kill(pid, 0)`, which does not mean the same on Windows. Use the Windows API there, and test it.

## Experimental clip lane

This lane needs your own GPU, models and two scripts that are not in this repository. See [BLENDER.md](BLENDER.md).

- [ ] **9.4 Validate on real scenes** and tune the prompts. Measure generations per accepted clip again; the first shot took 5.
- [ ] **9.5 Longer clips.** Chain clips longer than 8 s, with the last frame of one starting the next.
- [ ] **9.7 A Wan pose-control lane,** once 2.3 shows which control input works.
- [ ] **9.13 The missing scripts.** Ship ComfyUI workflows, or small scripts of our own, in place of `finish_still.py` and `finish_video.py`, so the lane can run from a clone.
- [ ] **10.34 Frame score.** The score is typed by hand. Nothing checks its five criteria, and a clip can be accepted with a score under 4.
- [ ] **10.35 Compare clip and previs automatically** (framing, staging, move), so "accepted" is less subjective.
- [ ] **10.37 Layout progress.** Making the layout video shows one fixed state and no progress.
- [ ] **10.39 A queue that survives a restart.** Restarting the server forgets running jobs. The metrics log keeps the finished ones.
- [ ] **10.45 Objects and faces that match across cameras.** Walls and positions agree between cameras, but what an object looks like and the faces are carried by words only. Every second image tried so far was copied as layout or pasted in as extra people.
- [ ] **10.46 Approved first frames on a second machine.** Re-using an approved first frame works on the local lane only.
- [ ] **10.48 One room per location.** The room is placed from the cameras of the takes in use, so picking another take can move a wall for every shot there, and clips already made no longer match. Store the room in the scene and warn when a camera leaves it.
- [ ] **10.52 A camera pan on real clips.** In a clip with a panning camera the door slid across the wall, because the layout video had no walls for the painted room to move with. The layout now shows the room's walls and ceiling, and prompts name only objects the camera clearly sees. No clip has been generated since, so this is not proven.
  Done when: a panning shot is generated again and the door and walls stay in place, checked frame by frame. Shots made before this need "Make the real clip" again; Re-roll reuses the old layout video.
- [ ] **10.53 Offer the lane only when it is on.** The take wall shows "Make the real clip" as a disabled button when the server runs without `--studio`. Most people cannot use it, so hide it there.
- [ ] **10.54 Script names.** `studio/worker.py` expects helper scripts named after one machine's setup. List what each must accept, or replace them with 9.13.
