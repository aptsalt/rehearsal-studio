// The in-app guide: every feature in the order you use them, each with a Show me button that jumps to its panel.
export const TUTORIAL = [
  {title: "1. Lay out the room", panel: "pFloor", points: [
    "The floor plan is the stage seen from above. One square is one metre.",
    "Drag actors (coloured dots) and props (boxes) to place them. Use + Actor and + Prop to add more.",
    "The orange block is the camera and the cross is what it looks at. Drag either one."
  ]},
  {title: "2. Shape every path by dragging", panel: "pFloor", points: [
    "Tap an actor, the camera or the aim point. Its whole path appears with handles.",
    "S is where it starts, E is where it ends, and the numbers are the points in between. Drag any of them.",
    "Drag a small + between two points to bend or stretch that part of the path.",
    "Drag the dashed line itself to move the whole path at once.",
    "Double-tap a point to remove it."
  ]},
  {title: "3. Set the timing", panel: "pTimeline", points: [
    "Each diamond on the timeline is one point of a path. Drag a diamond left or right to change when it happens.",
    "Drag the last diamond right to make the move slower and finish later. Drag it left to finish sooner.",
    "Tap a diamond to jump there. Length sets how long the shot is."
  ]},
  {title: "3b. Control speed exactly", panel: "pInspector", points: [
    "Select an actor or the camera. Under Speed: the whole move, type when the move starts and ends and press Set timing. A later start makes them wait first.",
    "Steady speed spreads the points so the whole move runs at one even speed.",
    "Speed into point shows the speed (m/s) of the stretch into the next point after now. Slower and Faster change just that stretch; the rest keeps its timing.",
    "The feel menu sets how that stretch moves: Steady, Speed up, Slow down, or Speed up then slow down.",
    "For actors it tells you if the speed reads as drifting, walking or running."
  ]},
  {title: "4. Or perform the move live", panel: "pCamera", points: [
    "Press Record moves, then drag an actor or the camera while time runs. The move is captured as you drag.",
    "The shot loops, so you can record one actor after another. Tap someone else to record them next.",
    "Use Undo, or Slower, Faster, Smooth path and Cut after this moment on the selected track."
  ]},
  {title: "5. Direct the actors", panel: "pInspector", points: [
    "With an actor selected: pick a pose from this moment (stand, sit, walk, point and more) and which way they face.",
    "Fill in Looks like with their appearance. The generator uses it, so people stay the same in every shot.",
    "Poses and facing hold until the next point. Position moves smoothly between points."
  ]},
  {title: "6. Frame the camera", panel: "pInspector", points: [
    "With the camera selected: one-tap framing (wide, full, medium, close-up) on any actor.",
    "Set the lens, height, Dutch tilt and handheld shake, or make the camera follow an actor.",
    "The camera view shows the shot exactly as the lens sees it."
  ]},
  {title: "6b. Famous camera moves in one tap", panel: "pInspector", points: [
    "Select the camera. Under Famous camera moves pick a move, set from and to (seconds) and the amount, then Apply move. It plays straight away.",
    "Dolly and trolley: slow push-in, dolly in, dolly out, pull-back reveal, truck left and right on a track, tracking alongside an actor, Steadicam follow, handheld follow.",
    "Arc or orbit around the subject. Crane up and down, pedestal up and down.",
    "Pan, tilt and whip pan. Zoom in and out, crash zoom, and the dolly zoom (Vertigo): the subject holds while the room warps.",
    "Angles: bird's-eye, low-angle hero, high angle, Dutch angle. Locked-off holds the camera still.",
    "Chain moves: apply one from 0 to 3 s, then another from 3 s to the end. Each camera in a coverage set can have its own move."
  ]},
  {title: "6c. Let the director try options", panel: "pInspector", points: [
    "Select a camera and press Explore camera options. It tries several setups for this shot: wide, medium, close-up, low and high angle, the reverse side, over the shoulder, a push-in, trucking and a crane.",
    "Each option shows what it sees, a score and the reasons in plain words: whether the lead is seen and not blocked, whether speakers are on screen for their lines, headroom, the 180° line and variety against the shots before and after.",
    "Use for this camera replaces the camera (Undo brings it back). Add as new camera keeps it as another angle. Nothing changes until you pick, and you can still edit by hand."
  ]},
  {title: "6d. Get several takes and pick one", panel: "takesGo", points: [
    "Press Explore takes of this shot. You get several different ways to film it: other camera setups, famous moves and multi-camera edits, each rendered in Blender as a short clip.",
    "Watch them side by side on the take wall, compare two in sync, mark Keep or Drop, then press Use this take. The shot gets that take's camera and cuts.",
    "Undo on the take wall puts your own camera and cuts back. It needs the local server (npm start) and Blender on this machine."
  ]},
  {title: "7. Cover the scene with 3 to 5 cameras", panel: "pCamera", points: [
    "Press Add coverage cameras. You get the master plus over-the-shoulders and close-ups on the main actors, all filming the same performance.",
    "The strip under the camera view shows every camera live. Tap one to adjust it. Its path, lens and framing are its own.",
    "On the floor plan, the other cameras show as small grey blocks with their letter. Tap one to switch to it.",
    "+ Camera adds another angle, up to five. Remove this camera is in the camera settings."
  ]},
  {title: "8. Cut between cameras", panel: "pTimeline", points: [
    "Cut from the lines builds a first edit: it cuts to whoever is speaking.",
    "To cut by hand, move to a moment, pick a camera and press Cut to this camera here.",
    "Cuts show on the timeline with the camera letter. Drag them to retime, double-tap to remove.",
    "Tick Watch the edit and press Play to see the scene as it will be cut.",
    "Tick Multicam monitor to see every camera big, side by side. The LIVE tag shows which camera the edit is on."
  ]},
  {title: "9. Add the words", panel: "pLines", points: [
    "Add timed lines: move to the moment someone speaks, pick who, type the line.",
    "Action notes and Look and style go into the prompts. Look is where you name the place, for example: a small newsroom at night."
  ]},
  {title: "10. Start from a script, or give notes", panel: "pScript", points: [
    "Paste a scene (NAME: line for dialogue, plain sentences for action) to draft the shots.",
    "Direct with a note: type things like \"Asha enters from the left. Close-up on Ravi at 2s\" and the shot changes.",
    "The continuity check flags crossed lines, jumps, jump cuts and moves too fast to be real."
  ]},
  {title: "11. Make it on this machine", panel: "studioBox", points: [
    "Only when the app is opened from the local studio server. Pick the channel first: it sets the look, logo, voice, music and captions.",
    "Generate this shot films every camera's depth layout and makes one clip per camera that follows your blocking. About 5 minutes each, free.",
    "Run on (shown only when STUDIO_LAPTOP names a second machine) picks where clips are made: this machine, the second machine, or both with the cameras split between them. Camera A goes first so the other angles can match its look.",
    "Speak this shot's lines voices the lines at their times.",
    "Under each shot, pick the best clip per camera with Use this clip.",
    "Render the final cut joins everything along your cut list, with captions, music and the logo, and makes a contact sheet to check.",
    "It also writes a multicam video: all cameras side by side in sync, a red frame on the camera the edit is on, and the edit in the last tile."
  ]},
  {title: "12. Export and agents", panel: "pExport", points: [
    "Write prompts for any model, save the scene as JSON, or export pose keypoints and control videos.",
    "Agents can read and edit the same scene through the MCP server, including cameras, cuts, moves and speed (add_coverage, set_camera, set_cuts, list_cameras, camera_move, set_speed)."
  ]}
];
