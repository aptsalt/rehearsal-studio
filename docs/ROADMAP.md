# Roadmap

What exists today is in [PRD.md](PRD.md). Tasks with details are in [TASKS.md](TASKS.md). The order is a direction, not a promise.

## Next

- **Try takes with real creators.** Find out whether choosing between takes first helps people, and which takes they pick.
- **More Blender versions.** Stock 4.2 LTS and 5.x, and Windows.
- **Validate control videos against real models.** Test the pose and depth exports with Wan control workflows and tune line weight, resolution and frame count.
- **Frame-exact export.** Step the clock frame by frame so frame counts match the model exactly.
- **Better take scores.** Use headroom, lead room and face angle, and check for obvious faults before rendering.
- **Exports that follow the cuts.** Prompts and control videos per camera, and continuity checks across the cuts inside a shot.

## Later

- **Backdrop images.** A floor plan or a still behind the stage, and a reference image per character.
- **Scratch audio.** Import a voice track and place lines against it.
- **Head and eye direction** separate from body facing.
- **Prop carrying**, so an actor can pick up and put down a prop.
- **Curved paths.** An optional smooth curve between keys.
- **Review loop.** A tool that takes a generated clip and reports how far it drifted from the blocking.

## Not planned

- Full 3D modelling, rigs or finished rendering. Use Blender or a 3D previs tool when you need accurate geometry.
- A built-in language model. Bring your own agent through the MCP server.
