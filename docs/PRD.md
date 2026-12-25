# Rehearsal Studio: product requirements

What the product is for, what exists in version 0.2, what is unproven, and the principles that changes should respect. Open tasks are in [TASKS.md](TASKS.md) and the direction in [ROADMAP.md](ROADMAP.md).

## 1. The problem

AI video models decide everything the prompt leaves out: where people stand, who moves when, where the camera is and what it does. When agents write the prompts, they make those choices too. The director finds out after a generation, and each retry costs minutes locally or credits on a hosted service.

Film sets solve this with rehearsal and blocking before the camera rolls. You can do the same for AI video with a 3D blockout, but that asks for 3D skills and time that many creators do not have.

## 2. The product

A rehearsal room for AI video. You block a scene with stick figures and boxes, perform the moves by dragging while time runs, and set the camera. Then you explore several complete takes of the shot, rendered as rough 3D previews in Blender, and pick one. The result is a small scene file that:

- becomes a prompt in the format each video model wants,
- becomes a control video (pose skeleton or depth) for models that take one,
- can be read and edited by agents through an MCP server, so agents follow the director's choices instead of inventing their own.

### Who it is for

1. **Solo creators making AI video**, often on a phone or a laptop with no 3D skills.
2. **People running local video pipelines** on their own GPU who need control videos and camera paths.
3. **Agent builders** who want a structured, documented format for shots.

### Principles

These are constraints, not preferences. Discuss a change that breaks one in an issue first.

1. **Light.** No runtime dependencies, no build step to develop, no GPU, no account. The app is plain JavaScript on a 2D canvas. Takes need Blender and ffmpeg; blocking does not.
2. **Phone first.** Every feature of the app must work with one finger on a 390 px wide screen.
3. **Minutes, not hours.** The aim is to block a shot in about two minutes. If a feature needs a tutorial, redesign it.
4. **The scene file is the product.** It stays small, documented, hand-editable and backward compatible.
5. **Bring your own model and your own agent.** No language model or video model is bundled.
6. **Honest output.** The app says what is approximate (the depth map) and what is rule based (script drafting, notes).
7. **The person picks.** Agents make and review takes. They choose one only when told to.

### Not goals

- Full 3D modelling, rigging or finished rendering.
- A built-in language model.
- Bundling video models. The experimental clip lane calls tools you install yourself.
- Competing with 3D previs tools on fidelity. For that, use Blender itself, or a 3D previs app such as [CozyClay](https://github.com/NomaDamas/CozyClay) (AGPL).

## 3. What exists in 0.2

| Area | State |
| --- | --- |
| Floor plan and camera view | Drag actors, props, camera and aim point. Perspective view with lens, height, roll and shake |
| Movement | Live recording with looped overdub, direct path editing with handles, timing per point, undo and redo |
| Poses | Ten poses plus automatic walk and run |
| Cameras | Follow an actor, one-tap framing, up to five cameras on one performance with a cut list |
| Scene reading | Timed lines shown as subtitles, action notes, look, appearance text per actor |
| Script to shots, director's notes | Rule based |
| Continuity check | Position and pose jumps, crossed lines, jump cuts, impossible speeds and more. Between shots only, not across the cuts inside one |
| Takes | Up to 12 takes of a shot, rendered in Blender from every camera, a take wall, pick and undo |
| Blender add-on | The same takes inside Blender |
| Exports | Prompts for four targets, scene JSON with 4 Hz tracks, pose keypoints, real-time video of any view |
| MCP server | Everything above for agents, over stdio |
| Live link | A local server links the app to a scene file. A save based on an old version of the file is refused |
| Clip lane | **Experimental.** Needs your own GPU, models and scripts. See [BLENDER.md](BLENDER.md) |

### What has not been verified

- **Whether any video model follows the exported control videos.** This is the largest open question.
- Whether takes save a creator time. No creator outside the project has tried them that we know of, and in our own recorded runs an agent chose the take.
- Real touch input on a phone, and Safari and Firefox.
- Stock Blender 4.2 and later, and Windows.

## 4. Known gaps

1. Video export records in real time through `MediaRecorder`. Frame counts and frame rate are not exact, and Wan needs exact counts (4n+1 frames, see [MODELS.md](MODELS.md)).
2. The "Coverage angle" menu still makes copies of a shot, which go stale when the performance changes. Real cameras (Add coverage cameras) replace it.
3. The depth view is drawn from capsule limbs and box props on a flat floor. Faces of props that cross the near plane are dropped.
4. Stick line widths are capped, so extreme close-ups look heavy.
5. The Pose keypoints tab regenerates a large JSON string on every change while it is open.
6. Dense keys overlap on the timeline and are hard to tap.
7. The floor plan cannot be operated from the keyboard.
8. There is no lint and no browser test in the repository.
9. Movement is straight between keys. Captured curves become polylines.
10. `draft_from_script` only knows a fixed verb list and places actors in a row.

## 5. Quality bar

- Every change to `src/core` or `mcp` comes with a test.
- `npm test` passes and `npm run build` has been run before a commit that touches `src/`, `index.html` or the add-on.
- New scene fields get a default in `sanitizeProject` and an entry in `docs/FORMAT.md`.
- Interface text is short, in sentence case, and says exactly what a control does.
- Nothing is described as working with a named model unless it was run against that model. Record the model, version, settings and date in the docs.
- No facts about third-party models are written from memory. Check current documentation and cite it in `docs/MODELS.md`.
