# Scene format

Schema: `rehearsal-studio/0.2`

A scene is one JSON file. It is small, hand-editable, and the only thing the app, the MCP server and your pipeline need to agree on. Files from version 0.1 load without changes.

## Coordinates

- Units are **metres** and **seconds**.
- The stage is a 12 by 8 floor centred on `0,0`.
- `x` runs left (−6) to right (+6) on the floor plan.
- `y` runs from the back (−4) to the front (+4). The camera usually sits at positive `y`, looking toward negative `y`.
- `h` is height above the floor. Eye level is about 1.5.
- Positions may go up to 1.5 m past the stage edge, so the camera and entrances can sit off-stage.

## Scene

```json
{
  "schema": "rehearsal-studio/0.2",
  "title": "The offer",
  "aspect": "16:9",
  "shots": [ ... ]
}
```

`aspect` is one of `16:9`, `9:16`, `1:1`, `4:3`, `2.39:1`.

`channel` (optional, default `""`) names a preset in `studio/presets.json` (for example `plain`). The local studio uses it for the look, logo, voice, music and caption style of generated media. Other tools can ignore it.

## Shot

| Field | Meaning |
| --- | --- |
| `id` | Short unique id |
| `name` | Shown in the shot strip and prompts |
| `duration` | Length in seconds, 1 to 60 |
| `script` | Free-text action notes |
| `look` | Style line added to prompts |
| `coverageOf` | Id of the shot this one is a coverage angle of, or `null` |
| `chars` | Actors (below) |
| `props` | Boxes on the set (below) |
| `lines` | Timed dialogue: `{t, who, text}` |
| `camName` | Name of camera A, the shot's own `cam` and `aim` (the master). Default `""` |
| `cameras` | Extra cameras on the same performance, up to four: `{id, name, cam, aim}` with `id` `B` to `E` and `cam`/`aim` shaped like the shot's own. Default `[]`. Actors facing "the camera" face camera A |
| `cuts` | The edit inside the shot: `{t, camera}` sorted by time, `camera` `A` to `E`. Before the first cut the edit is on A. Cuts to cameras that do not exist are dropped. Default `[]` |
| `takes` | Generated media attached by agents or the local studio: `{url, note, target, kind, pick}`. `url` is an `https` link or a `media/...` path relative to the scene file (no `..`). `kind` is `clip`, `still`, `voice`, `cut` or `previs` (default `clip`). A `previs` entry is the Blender playblast of the take in use (see Takes file): there is at most one per shot, it is for reference and the final cut never uses it. `pick` marks the clip or voice take the final cut uses (default `false`). `camera` is the camera a clip was made from (default `A`) |
| `cam` | Camera (below) |
| `aim` | What the camera looks at (below) |

Limits: 300 shots in a scene, and in a shot 12 actors, 40 props, 60 lines and 200 cuts. The app and the MCP server refuse to add past a limit and say which one. A scene file that is already over one (written by hand or by another tool) can be read, which shows only what fits, but every save over it is refused, by the app, the MCP server, the takes commands and the studio, until the file is cut down, so nothing in it is lost. Opening such a JSON file in the app says what was left out; the file you opened is not changed.

## Actors

```json
{
  "id": "k3x9ab", "name": "Asha", "color": "#e03131",
  "desc": "woman in her 30s, grey coat",
  "keys": [
    {"t": 0,   "x": -4.6, "y": -2.2, "pose": "stand", "look": "travel"},
    {"t": 3.5, "x": -0.9, "y": 0.5,  "pose": "talk",  "look": "p7m2qd"}
  ]
}
```

- Actors move in **straight lines between keys** at constant speed. A normal walk is about 1.3 m/s; above 2.4 m/s the figure runs.
- `pose` and `look` **hold from a key until the next key**.
- A key that moves the body up or down (to or from `sit`, `crouch`, `kneel`, `lie`) is eased over 0.7 s from that key, so getting up does not happen in one frame. Gestures still change at once.
- To make someone wait and then move, add a second key at the same position where the wait ends.
- `pose` is one of `stand`, `sit`, `crouch`, `kneel`, `lie`, `talk`, `point`, `wave`, `armsup`, `carry`. Walking and running are automatic.
- `look` is `"travel"` (face the direction of movement), `"cam"` (face the camera), or another actor's `id`.
- `desc` is appearance text used in prompts.
- The first key is always at `t: 0`.

## Props

```json
{"id": "a1b2c3", "label": "Table", "x": 0.2, "y": 0.5, "w": 1.2, "d": 0.8, "h": 0.75, "rot": 0}
```

A box: `w` wide, `d` deep, `h` tall, turned `rot` degrees. Props do not move.

## Camera

```json
"cam": {
  "ease": true, "roll": 0, "shake": 0,
  "keys": [
    {"t": 0, "x": 0.8, "y": 5.6, "h": 1.5, "lens": 35},
    {"t": 5, "x": 0.2, "y": 3.4, "h": 1.4, "lens": 35}
  ]
},
"aim": {"mode": "point", "charId": null, "h": 1.1, "lift": 0, "keys": [{"t": 0, "x": 0.2, "y": 0.5}]}
```

- `lens` is in millimetres on a 36 mm frame. 24 is wide, 35 to 50 is normal, 85 is long.
- `ease` eases in and out between camera keys. Recording a camera move by hand switches it off so playback matches the performance.
- `roll` is Dutch tilt in degrees. `shake` is handheld drift from 0 to 1.
- `aim.mode` is `"point"` (look at the aim keys, at height `aim.h`) or `"char"` (follow the actor `aim.charId`). When following, `aim.lift` raises or lowers the framing on that actor.

## Takes file

`explore_takes` and `node scripts/takes.js` write a second file per shot, `media/takes/<shot id>/takes.json` beside the scene file (schema `rehearsal-takes/0.1`). It holds several complete versions of the shot, each with per-frame positions already worked out so Blender can render it without any scene maths, and later the paths of the rendered clips, the review verdicts and the pick. The scene file itself does not change until a take is picked; picking copies that take's `cam`, `aim`, `camName`, `cameras`, `cuts` (and `chars` and `props` when the blocking differs) into the shot and adds one `takes` entry of kind `previs` for its cut, replacing the previs of an earlier pick. What the shot had before is kept in the takes file as `before`, so a pick can be undone. The full layout is in [BLENDER.md](BLENDER.md).

### Layout job, metrics log and presets

- `media/takes/<shot id>/<take id>/layout-job.json` has the shape of `takes.json` with one take, baked at 24 fps and the generation size (`genSize` in `scripts/studio.js`). `scripts/shoot.js` writes it for Blender's `layout` command, which writes `<take id>/layout/<CAM>.mp4`; the files are then copied to `media/<shot id>/layout.mp4` (camera A) and `media/<shot id>/cam-<CAM>/layout.mp4`, where the studio looks for them.
- `media/metrics.jsonl` is append-only, one JSON object per line, each with `t` (ISO time), `event` and `shot` (shot id). Events: `explore {takes, seconds, blocking}` (`seconds` is null when nothing was rendered), `review {take, verdict, by}`, `pick {take, secondsSinceExplore}`, `undo {}`, `layout {take, cameras, seconds}`, `generation {camera, seed, firstTries, firstChecked, problems, seconds, waitSeconds, state, source, clip}` (`seconds` is run time and `waitSeconds` the wait in the queue; `firstTries` is how many first frames were painted; `source` is `"take T01"` or `"manual"`; `state` is `done` or `failed`), `verdict {camera, clip, accepted, frameScore?, note, by}` (`frameScore` is a whole number 1 to 5). A new field is added by writing it; readers ignore what they do not know.
- `studio/presets.json`: a preset may set `"frameGate": false` to leave out the frame-gate lines in its still and clip prompts.

## Derived data

`Scene JSON` exports from the app, and `get_shot` from the MCP server, add fields computed from the above so you do not need the maths:

- `derived.framing_start`, `derived.framing_end`: shot size, angle and lens in words.
- `derived.camera_move`: one sentence describing the move.
- `derived.blocking`: one sentence per actor.
- `derived.prompt`: the structured shot prompt.
- `samples_4hz`: camera position, yaw, pitch, roll, lens and field of view, plus each actor's position, facing and pose, four times a second.

Derived fields are ignored when a file is loaded.

## Pose keypoints

`get_pose_frames`, and the Pose keypoints tab in the app, return OpenPose BODY-18 keypoints per actor per frame, in pixels:

```json
{"format": "openpose-body18", "width": 1280, "height": 720, "fps": 16,
 "frames": [{"frame": 0, "t": 0, "people": [{"name": "Asha", "keypoints": [{"name": "nose", "x": 412.3, "y": 233.1, "confidence": 1}, ...]}]}]}
```

`confidence` is 0 for points that are behind the camera or outside the frame.
