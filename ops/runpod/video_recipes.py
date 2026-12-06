"""Checked-in video recipe bindings. Requests cannot supply a graph."""

import base64
from copy import deepcopy
from fractions import Fraction
import json
from pathlib import Path
import subprocess

directory = Path(__file__).parent
catalog_path = directory / "workflows/video-recipes.json"
if not catalog_path.is_file():  # Source checkout; release image copies the same contract file.
    catalog_path = directory.parents[1] / "apps/web/src/contracts/images/video-recipes.json"
CATALOG = json.loads(catalog_path.read_bytes())
PRESETS = {item["id"]: item for item in CATALOG["recipes"]}
DURATIONS = {row["seconds"]: {item["id"]: item for item in row["sizes"]} for row in CATALOG["durations"]}
FPS = CATALOG["fps"]
MAX_SEED = 2 ** 48 - 1
MAX_REFERENCE_BYTES = 12 * 1024 * 1024
PNG = b"\x89PNG\r\n\x1a\n"
STILL = "ltx-animate-still-v1"
TEXT = "ltx-text-v1"
FIRST_LAST = "ltx-first-last-v1"
REFERENCE_FILES = {"startFrame": "reference.png", "endFrame": "end.png"}


def decode_reference(encoded):
    if not isinstance(encoded, str) or len(encoded) > 4 * ((MAX_REFERENCE_BYTES + 2) // 3):
        raise ValueError("invalid reference")
    image = base64.b64decode(encoded, validate=True)
    if not image.startswith(PNG) or len(image) > MAX_REFERENCE_BYTES:
        raise ValueError("invalid reference")
    return image


def parse_video(value):
    if not isinstance(value, dict) or value.keys() - {"recipe", "seconds", "size", "seed", "media"}:
        raise ValueError("invalid video settings")
    preset = PRESETS[value["recipe"]]
    seconds, size_id, seed, media = value["seconds"], value["size"], value.get("seed"), value["media"]
    if (type(seconds) is not int or seconds not in preset["seconds"]
            or seed is not None and (type(seed) is not int or not 0 <= seed <= MAX_SEED)
            or not isinstance(media, dict) or set(media) != set(preset["roles"])):
        raise ValueError("invalid video settings")
    size = DURATIONS[seconds][size_id]
    images = {REFERENCE_FILES[role]: decode_reference(content) for role, content in media.items()}
    if sum(map(len, images.values())) > MAX_REFERENCE_BYTES:
        raise ValueError("combined reference limit")
    return {"id": preset["id"], "seconds": seconds, "size": size, "seed": seed}, images


def make_template(template, recipe, preset_id):
    """Versioned binding from the same pinned LTX export used by the pilot."""
    graph, binding = deepcopy(template), deepcopy(recipe)
    binding["media"] = {"reference.png": recipe["source"]} if preset_id == STILL else {}
    if preset_id == STILL:
        return graph, binding
    if preset_id == TEXT:
        # Same two distilled samplers and upscale, without any file loader.
        graph["398:377"]["inputs"]["video_latent"] = ["398:356", 0]
        graph["398:340"]["inputs"]["video_latent"] = ["398:348", 0]
        for key in ("395", "398:357", "398:349", "398:363", "398:350", "398:351"):
            del graph[key]
        return graph, binding
    if preset_id != FIRST_LAST:
        raise ValueError("unsupported recipe")

    # Pinned ComfyUI First & Last LTX-2.5 blueprint: one distilled stage at
    # output size, guide latents at frame 0 and -1, crop appended guides before
    # decoding. Use the installed text encoder and direct prompts, not the
    # optional prompt-enhancement checkpoint.
    graph["398:356"]["inputs"].update(width=["398:372", 0], height=["398:360", 0])
    graph["398:367"]["inputs"]["av_latent"] = ["398:344", 1]
    graph["398:388"]["inputs"].update(positive=["v1:end-guide", 0], negative=["v1:end-guide", 1])
    graph["398:377"]["inputs"]["video_latent"] = ["v1:end-guide", 2]
    graph["398:374"]["inputs"].update(samples=["v1:crop-guides", 2], tile_size=512,
                                      temporal_size=64, temporal_overlap=16)
    graph["398:358"]["inputs"]["samples"] = ["398:367", 1]
    graph["398:350"]["inputs"]["image"] = ["395", 0]
    for key in ("398:357", "398:349", "398:363", "398:351", "398:353", "398:355", "398:340",
                "398:368", "398:369", "398:391", "398:338", "398:341",
                "398:396", "398:348", "398:371"):
        del graph[key]
    graph["v1:end-image"] = {"class_type": "LoadImage", "inputs": {"image": "end.png"}}
    graph["v1:end-preprocess"] = {"class_type": "LTXVPreprocess",
                                 "inputs": {"image": ["v1:end-image", 0], "img_compression": 18}}
    for guide, prior, image, frame in (
        ("v1:start-guide", "398:365", "398:350", 0),
        ("v1:end-guide", "v1:start-guide", "v1:end-preprocess", -1),
    ):
        graph[guide] = {"class_type": "LTXVAddGuide", "inputs": {
            "positive": [prior, 0], "negative": [prior, 1], "vae": ["398:385", 0],
            "latent": ["398:356", 0] if frame == 0 else [prior, 2],
            "image": [image, 0], "frame_idx": frame, "strength": 0.7,
        }}
    graph["v1:crop-guides"] = {"class_type": "LTXVCropGuides", "inputs": {
        "positive": ["v1:end-guide", 0], "negative": ["v1:end-guide", 1], "latent": ["398:367", 0],
    }}
    binding.update(media={"reference.png": "395", "end.png": "v1:end-image"},
                   seeds=(("398:339", "noise_seed"),), samplers={"398:344"})
    return graph, binding


def video_settings(graph, video):
    size = video["size"]
    graph["398:362"]["inputs"]["value"] = video["seconds"]
    graph["398:361"]["inputs"]["value"] = FPS
    graph["398:372"]["inputs"]["value"] = size["width"]
    graph["398:360"]["inputs"]["value"] = size["height"]
    del graph["403"]


def verify_output(target, video, env):
    raw = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries",
         "stream=codec_name,width,height,avg_frame_rate,nb_frames", "-of", "json", "-f", "mov", str(target)],
        capture_output=True, env=env, check=True, timeout=10,
    )
    stream, = json.loads(raw.stdout)["streams"]
    width, height = stream["width"], stream["height"]
    fps, frames = Fraction(stream["avg_frame_rate"]), int(stream["nb_frames"])
    if (stream["codec_name"] != "h264" or (width, height) != (video["size"]["width"], video["size"]["height"])
            or fps != FPS or frames != video["seconds"] * FPS + 1):
        raise ValueError("unexpected video output")
    return {"width": width, "height": height, "fps": FPS, "frames": frames}
