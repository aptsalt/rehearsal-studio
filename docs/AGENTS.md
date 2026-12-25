# Working with agents

The MCP server gives an agent the same controls a director has in the app. It reads and writes one scene file, so a person in the browser and one or more agents can work on the same scene.

```
node mcp/server.js path/to/scene.json
```

The server speaks JSON-RPC 2.0 over stdio and has no dependencies. If the scene file does not exist, it is created with the example scene the first time a tool is used. If it goes missing later, tools say so and do not write a new one in its place.

Several agents and the app can write to the same scene. Each change is made on the latest file under a lock (`scene.json.lock`), so one agent's edit does not undo another's. The app's save is refused (HTTP 409) when the file changed after the page read it. A scene holds up to 300 shots, and a shot up to 12 actors, 40 props, 60 lines and 200 cuts; a change past that is refused with a message, and nothing is cut off.

## Tools

| Tool | What it does |
| --- | --- |
| `describe_format` | Coordinates, poses, camera keys and the usual loop. Call it first |
| `get_scene` | Every shot with length, actors and a camera summary |
| `get_shot` | One shot in full, with actor names instead of ids, plus derived framing, camera move, blocking and prompt |
| `get_prompt` | Prompt for a shot or the whole scene. `target`: `generic`, `cinematic`, `wan`, `ltx` |
| `get_tracks` | Camera and actor positions at a steady rate |
| `get_pose_frames` | OpenPose keypoints per frame through the shot's camera |
| `check_continuity` | Position jumps, crossed lines, jump cuts, impossible speeds, clips too long for the target |
| `draft_from_script` | Script to first-pass shots. Rule based |
| `apply_note` | Plain-language note on one shot. Rule based |
| `add_shot`, `update_shot`, `delete_shot` | Shot list edits. `add_shot` with `continue_from` carries positions over |
| `set_actor`, `remove_actor` | Add or update an actor by name. `keys` replace the whole movement |
| `set_camera` | Camera keys, follow an actor or aim at a point, ease, roll, shake |
| `frame_shot` | Frame an actor as `wide`, `full`, `medium`, `mcu` or `close` |
| `set_props` | Replace the props in a shot |
| `add_line` | Add a timed line of dialogue |
| `attach_result` | Record a generated clip (https link) on a shot |
| `list_cameras`, `add_coverage`, `remove_camera`, `set_cuts` | Up to five cameras on one performance, and the edit between them |
| `camera_move`, `set_speed` | Famous camera moves, and timing of any track |
| `explore_cameras`, `use_camera_option` | Scored camera setups for one camera, then the director's pick |
| `explore_takes` | Several whole takes of one shot (setup, move, cut pattern, optionally blocking), rendered in Blender. `count`, `blocking`, `render` |
| `list_takes` | The takes of a shot with absolute paths to each sheet, cut and camera clip, the review verdict and the pick |
| `review_take` | `keep`, `drop` or `null` on one take, with a one-line note. `by` defaults to `agent` |
| `pick_take` | Writes the chosen take's cameras, cuts and blocking into the shot |

In `set_actor` keys, `look` is `"travel"`, `"camera"` or another actor's name.

## A working loop

1. `describe_format`, then `get_scene`.
2. For a new scene: `draft_from_script` with the script, then `get_shot` on each shot.
3. Correct the blocking with `set_actor`, `set_camera` and `frame_shot`. Use `apply_note` for quick changes.
4. `check_continuity` with the target model. Fix warnings.
5. Ask the director to review in the app. They can perform moves by hand, and you will see their changes on your next `get_shot`.
6. `get_prompt` per shot for the model in use. Generate. `attach_result` with the clip link.

## Takes up front

The director should choose from finished options at the start, not wait through one iteration after another. Block the shot once, then:

1. `explore_takes {shot: n, count: 10}`. Ask for 8 to 12 (12 is the most). Each take is a different camera setup, famous move and multi-camera cut pattern on the same performance. Add `blocking: true` only when the director is open to the actors moving differently. Blender renders every camera of every take, one take at a time, so this call takes minutes. Running it again keeps the take in use and the takes marked keep, replaces the rest and numbers the new ones on from the last id. It is refused while another window or agent is rendering. It does not touch the scene.
2. `list_takes {shot: n}` and look at **every** `sheet` image (a contact sheet of the take through its cameras). Do not judge a take from its score or label alone. Open the `cut` clip when a sheet leaves you unsure about a cut.
3. `review_take` each one. Drop only for a real fault, with a one-line note that names it:
   - the subject is out of frame or cut off,
   - the camera crosses the 180 degree line against the other cameras or the neighbouring shots,
   - the camera sits inside a prop or a wall, or a prop hides the subject,
   - a dead cut: two angles so alike the cut reads as a jump, or a cut to a camera showing nothing.

   Keep 3 to 5 takes that are clearly different from each other. Taste is the director's call: do not drop a take because you would have chosen another.
4. Tell the director the take wall is ready, how many takes are on it and in one line each what the kept ones offer. They watch them side by side on the take wall (`takes.html`, opened from the linked app) or in the Blender side panel.
5. `pick_take` only when the director names a take, or tells you to choose. Never pick for them otherwise. Picking writes that take's cameras, cuts and blocking into the shot and attaches its cut as the shot's one previs clip. The answer says what was replaced; the shot's own camera and cuts are kept and come back with `node scripts/takes.js <scene.json> --shot <id> --undo` or Undo on the take wall. `--redo` takes the undo back.

The loop ends here for most people. The next steps are the experimental clip lane, which needs your own GPU, models and two scripts that are not in this repository; see "Shoot" in [BLENDER.md](BLENDER.md).

6. After the pick, **shoot** it. This needs the server started with `--studio`, so ask the director first (each camera took about 5 to 8 minutes on our GPU). Run `node scripts/shoot.js <scene.json> --shot <n|id> --server http://localhost:4747`, or press "Make the real clip" on the take in use. Blender films the cameras the take cuts to (always A) as layout video; the studio paints a first frame and generates one clip per camera. The command prints one line per job change and exits non-zero if a job fails.
7. Judge each result against its previs: same framing, same staging, same moves? Score the painted first frame 1 to 5 (thumbnail, light, colour, shadows, depth; under 4 means re-roll, do not animate it). Then **accept** the clip, or **re-roll** it (a new seed for that camera). On the take wall these are the Accept and Re-roll buttons; for an agent it is `POST /api/takes/verdict {shot, camera, clip, accepted, frameScore?, note?, by?, reroll?}`.
8. **Record.** Every step above is already appended to `media/metrics.jsonl`. Run `node scripts/metrics.js <scene.json>` for the per-shot summary (generations per accepted clip is the number to watch) and open `media/proof.html` (also served at `/media/proof.html` and linked from the take wall). Do not quote a number the page marks "not measured yet".

With `render: false`, `explore_takes` only writes the takes file, which is useful to read the options or to render later with `node scripts/takes.js`. The file and the Blender side are described in [BLENDER.md](BLENDER.md).

## Recipe: generating with a hosted model

If the agent also has a video generation tool from another MCP server:

1. `get_prompt {shot: n, target: "cinematic"}`.
2. Pass the text to the generation tool with the shot's `duration` and the scene's `aspect`.
3. `attach_result {shot: n, url, note}` so the clip shows up under the shot in the app.

## Recipe: local generation with a control video

Not validated yet: we have not checked whether a model follows these control videos. What the models' own documentation says is in [MODELS.md](MODELS.md).

1. In the app, set View to Pose skeleton or Depth map and press Export video for each shot. Or call `get_pose_frames` and render the keypoints yourself.
2. `get_prompt {shot: n, target: "wan"}` gives a prompt that describes looks and action only, because the control video already carries the camera and the blocking. It also states the frame count.
3. Feed prompt and control video to your workflow.

## What the rule-based tools understand

`draft_from_script` reads:

- Dialogue as `NAME: line`, or screenplay layout with the name in capitals on its own line.
- Action sentences. It acts on: enters, exits, sits, stands, kneels, crouches, lies down, points, waves, raises hands, carries.
- Scene headings (`INT.` / `EXT.`) become the title.

It produces a wide shot for each block of action and a single on each speaker, placed over the listener's shoulder on one consistent side of the line.

`apply_note` understands, one per sentence:

- **Actors:** enters from the left / right / back / front, exits left / right, walks to the table / to Ravi / to the camera / to centre, walks slower / faster, stays put, sits, stands, crouches, kneels, lies down, points, waves, raises arms, talks, carries, faces the camera / Ravi. Add "at 2s" to time it.
- **Camera:** close-up / medium close-up / medium / full shot / wide shot (optionally "on Ravi"), camera follows Asha, lower, higher, closer, further, push in, pull back, orbit left 40, pan right, zoom in, use 50mm, wider lens, longer lens, low angle, high angle, eye level, overhead, handheld, steady, locked off, dutch angle, level.
- **Shot:** make the shot 6 seconds long, shot longer, shot shorter.

Anything else comes back under `not_understood`. An agent with its own language model should prefer the precise tools.

## Sharing a scene with the app

```
node scripts/serve.js path/to/scene.json
```

Open http://localhost:4747. The app shows "Linked to scene.json". It saves its changes to the file and reloads when the file changes. If the file changed while you were editing, the app loads the newer version instead of overwriting it, and your own version is one Undo away. Edits are not merged, so avoid changing the scene from both sides at the same moment.
