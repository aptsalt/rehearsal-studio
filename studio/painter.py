"""Paints a layout frame into a finished picture with Qwen-Image-Edit 2511 in the local ComfyUI.

image 1 is the layout (it fixes the camera, the people and the objects); image 2 and image 3 are optional look
references (a sheet of set samples, a cast sheet). Also builds the set sample sheet from a painted empty set.

usage: python3 studio/painter.py paint <image1> <out.png> --prompt "..." [--seed N] [--ref2 a.png] [--ref3 b.png]
       python3 studio/painter.py swatch <plate.png> <out.png>
paint uses the ComfyUI client the clip lane already uses: comfy.py in the folder STUDIO_FINISH_DIR names, which is not
part of this repository. There is no default folder. The setting may live in studio/local.env, as for worker.py.
"""
import argparse
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from worker import setting  # noqa: E402  reads studio/local.env first, by the same rules as the server


def graph(img1, prompt, seed, img2=None, img3=None, mp=1.0):
    g = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "qwen_image_edit_2511_int8_convrot.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["1", 0], "lora_name": "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors", "strength_model": 1.0}},
        "3": {"class_type": "ModelSamplingAuraFlow", "inputs": {"model": ["2", 0], "shift": 3.0}},
        "4": {"class_type": "CFGNorm", "inputs": {"model": ["3", 0], "strength": 1.0}},
        "5": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen_2.5_vl_7b_fp8_scaled.safetensors", "type": "qwen_image", "device": "default"}},
        "6": {"class_type": "VAELoader", "inputs": {"vae_name": "qwen_image_vae.safetensors"}},
        "7": {"class_type": "LoadImage", "inputs": {"image": img1}},
        "8": {"class_type": "ImageScaleToTotalPixels", "inputs": {"image": ["7", 0], "upscale_method": "lanczos", "megapixels": mp, "resolution_steps": 8}},
        "11": {"class_type": "VAEEncode", "inputs": {"pixels": ["8", 0], "vae": ["6", 0]}},
    }
    enc = {"clip": ["5", 0], "vae": ["6", 0], "image1": ["8", 0]}
    for key, img, a, b in (("image2", img2, "20", "21"), ("image3", img3, "22", "23")):
        if img:
            g[a] = {"class_type": "LoadImage", "inputs": {"image": img}}
            g[b] = {"class_type": "ImageScaleToTotalPixels", "inputs": {"image": [a, 0], "upscale_method": "lanczos", "megapixels": 0.6, "resolution_steps": 8}}
            enc[key] = [b, 0]
    g["12"] = {"class_type": "TextEncodeQwenImageEditPlus", "inputs": {**enc, "prompt": prompt}}
    g["13"] = {"class_type": "TextEncodeQwenImageEditPlus", "inputs": {**enc, "prompt": ""}}
    g["14"] = {"class_type": "KSampler", "inputs": {"model": ["4", 0], "seed": seed, "steps": 4, "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple",
                                                    "positive": ["12", 0], "negative": ["13", 0], "latent_image": ["11", 0], "denoise": 1.0}}
    g["15"] = {"class_type": "VAEDecode", "inputs": {"samples": ["14", 0], "vae": ["6", 0]}}
    g["16"] = {"class_type": "SaveImage", "inputs": {"images": ["15", 0], "filename_prefix": "rehearsal/first"}}
    return g


def paint(image1, out, prompt, seed=7, ref2=None, ref3=None):
    finish = setting("STUDIO_FINISH_DIR")
    if not finish:
        raise SystemExit("Painting needs the ComfyUI client of your finish scripts. Set STUDIO_FINISH_DIR to the folder that holds them.")
    sys.path.insert(0, str(finish))
    import comfy  # noqa: E402  the stdlib ComfyUI client in that folder
    tag = f"{os.getpid()}"
    n1 = comfy.upload(image1, f"rs_layout_{tag}.png")
    n2 = comfy.upload(ref2, f"rs_ref2_{tag}.png") if ref2 else None
    n3 = comfy.upload(ref3, f"rs_ref3_{tag}.png") if ref3 else None
    outs = comfy.run(graph(n1, prompt, int(seed), n2, n3), Path(out).parent)
    Path(outs[-1]).replace(out)
    return out


def swatch(plate, out):
    """A sheet of samples from a painted set: four 40 % crops, tiled in reverse order and mirrored in turn. It carries
    the materials, colours and light of the set and none of its layout, so the painter cannot copy positions from it."""
    crop = lambda x, y, flip: f"crop=iw*0.4:ih*0.4:iw*{x}:ih*{y}{',hflip' if flip else ''}"  # noqa: E731
    f = (f"[0:v]split=4[a][b][c][d];[a]{crop(0.55, 0.55, True)}[a1];[b]{crop(0.05, 0.55, False)}[b1];"
         f"[c]{crop(0.55, 0.05, False)}[c1];[d]{crop(0.05, 0.05, True)}[d1];[a1][b1]hstack[t];[c1][d1]hstack[u];[t][u]vstack")
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(plate), "-filter_complex", f, "-frames:v", "1", str(out)], check=True)
    return out


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("paint")
    p.add_argument("image1"); p.add_argument("out"); p.add_argument("--prompt", required=True)
    p.add_argument("--seed", type=int, default=7); p.add_argument("--ref2"); p.add_argument("--ref3")
    s = sub.add_parser("swatch")
    s.add_argument("plate"); s.add_argument("out")
    a = ap.parse_args()
    if a.cmd == "paint":
        paint(a.image1, a.out, a.prompt, a.seed, a.ref2, a.ref3)
    else:
        swatch(a.plate, a.out)
