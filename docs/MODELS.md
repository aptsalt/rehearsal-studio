# Video models: what we state, and where it comes from

Checked on 25 December 2026. Models change often: check again before you rely on a number, and edit `TARGETS` in `src/core/adapters.js` to match what you run.

**None of the exports has been validated against a model yet.** This page only says what each model's own documentation says.

## Wan with a control video (`wan`)

- Frame count is 4n+1, and video tasks default to 81 frames: `--frame_num` in [Wan2.1 `generate.py`](https://github.com/Wan-Video/Wan2.1/blob/main/generate.py).
- 16 frames a second: `sample_fps` in [`shared_config.py`](https://github.com/Wan-Video/Wan2.1/blob/main/wan/configs/shared_config.py). 81 frames is therefore about 5 seconds.
- VACE has depth and pose video tasks: [VACE `configs`](https://github.com/ali-vilab/VACE/blob/main/vace/configs/__init__.py). Its [README](https://github.com/ali-vilab/VACE) lists sizes of about 81 x 480 x 832 and 81 x 720 x 1280 for the Wan models.

Not checked: Wan Fun Control, and Wan versions after 2.1.

## LTX (`ltx`)

- Prompts: detailed, chronological descriptions in one flowing paragraph, within 200 words: [LTX-2 README](https://github.com/Lightricks/LTX-2) and the [prompting guide](https://docs.ltx.io/open-source-model/usage-guides/prompting-guide).
- Layout to render: an adapter for LTX-2.5 that turns a clay viewport animation or playblast into a finished shot and keeps its camera path, placement and motion. An image made from the layout's first frame supplies the look: [IC-LoRA adapters](https://docs.ltx.io/open-source-model/integration-tools/ic-lo-ra-adapters). The experimental clip lane uses this one.

Not checked: frame-count rules and maximum length.

## Hosted models (`cinematic`)

The one-paragraph prompt is not tied to a service. Length, resolution and reference inputs differ, so check the model you pick. None is recorded here.

## Qwen-Image-Edit

The experimental lane paints first frames with it in ComfyUI, which supports it natively: [ComfyUI documentation](https://docs.comfy.org/tutorials/image/qwen/qwen-image-edit).
