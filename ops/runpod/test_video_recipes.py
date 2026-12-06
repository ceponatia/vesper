"""Offline graph, admission and media-receipt fixtures; no ComfyUI or GPU."""

import base64
from copy import deepcopy
from pathlib import Path
import json
import unittest
from unittest.mock import patch

from comfy_session import RECIPE, compose
from model_manifest import selected_models
from video_recipes import (
    DURATIONS, FIRST_LAST, FPS, MAX_SEED, PRESETS, PNG, REFERENCE_FILES, STILL, TEXT,
    make_template, parse_video, verify_output,
)

JOB = "502c3134-df97-4756-82ef-f55c05f719f5"
IMAGE = base64.b64encode(PNG + b"synthetic").decode()
BASE = json.loads((Path(__file__).parent / "workflows/ltx.json").read_bytes())


def options(recipe=FIRST_LAST, seconds=5, size="square"):
    media = {role: IMAGE for role in PRESETS[recipe]["roles"]}
    return {"recipe": recipe, "seconds": seconds, "size": size, "seed": MAX_SEED, "media": media}


class VideoRecipeTests(unittest.TestCase):
    def test_every_admitted_preset_binds_only_reachable_nodes_and_staged_models(self):
        staged = {Path(item["file"]).name for item in selected_models("video")}

        def dependencies(graph, node, active=frozenset()):
            self.assertNotIn(node, active)
            result = {node}
            for value in graph[node]["inputs"].values():
                if isinstance(value, list):
                    target, output = value
                    self.assertIn(target, graph)
                    self.assertGreaterEqual(output, 0)
                    result.update(dependencies(graph, target, active | {node}))
            return result

        for name, definition in PRESETS.items():
            template, recipe = make_template(BASE, RECIPE["video"], name)
            self.assertEqual(set(recipe["media"]), {REFERENCE_FILES[role] for role in definition["roles"]})
            for seconds in definition["seconds"]:
                for size in DURATIONS[seconds]:
                    video, media = parse_video(options(name, seconds, size))
                    self.assertEqual(set(media), set(recipe["media"]))
                    graph = compose(template, recipe, JOB, "fictional city street", [9] * len(recipe["seeds"]), video)
                    self.assertEqual(dependencies(graph, recipe["output"]), set(graph))
                    self.assertEqual(graph["398:362"]["inputs"]["value"] * FPS + 1, seconds * FPS + 1)
                    for filename, node in recipe["media"].items():
                        self.assertEqual(graph[node]["inputs"]["image"], JOB + "/" + filename)
                    self.assertLessEqual(video["size"]["width"] * video["size"]["height"] * (seconds * FPS + 1),
                                         896 * 512 * 73)
                    names = {v for node in graph.values() for v in node["inputs"].values()
                             if isinstance(v, str) and v.endswith(".safetensors")}
                    self.assertTrue(names <= staged)
        self.assertEqual(make_template(BASE, RECIPE["video"], STILL)[0], BASE)

    def test_reference_roles_are_conditioning_not_extra_output_frames(self):
        graph, recipe = make_template(BASE, RECIPE["video"], FIRST_LAST)
        self.assertEqual(graph["v1:start-guide"]["inputs"]["frame_idx"], 0)
        self.assertEqual(graph["v1:end-guide"]["inputs"]["frame_idx"], -1)
        self.assertEqual(graph["398:374"]["inputs"]["samples"], ["v1:crop-guides", 2])
        self.assertEqual(graph["398:367"]["inputs"]["av_latent"], ["398:344", 1])
        text, _ = make_template(BASE, RECIPE["video"], TEXT)
        self.assertFalse(any(node["class_type"] == "LoadImage" for node in text.values()))
        with self.assertRaises(ValueError):
            compose(graph, recipe, "../outside", "prompt", [9])

    def test_invalid_combinations_cannot_be_sent_to_comfy(self):
        for patch_value in (
            {"recipe": "arbitrary"}, {"seconds": 9}, {"seconds": 5.0}, {"size": "4096x2160"},
            {"seed": -1}, {"seed": True}, {"seed": MAX_SEED + 1}, {"graph": {}},
            {"media": {"startFrame": IMAGE}}, {"media": {"startFrame": IMAGE, "endFrame": "bad0"}},
            {"media": {"startFrame": IMAGE, "endFrame": IMAGE, "referenceClip": IMAGE}},
        ):
            with self.subTest(patch_value=patch_value), self.assertRaises((ValueError, KeyError)):
                parse_video(options() | patch_value)

    def test_actual_output_must_match_dimensions_frame_count_and_fps(self):
        video, _ = parse_video(options())
        width, height = video["size"]["width"], video["size"]["height"]
        stream = {"codec_name": "h264", "width": width, "height": height, "nb_frames": "121", "avg_frame_rate": "24/1"}
        with patch("video_recipes.subprocess.run") as run:
            run.return_value.stdout = json.dumps({"streams": [stream]}).encode()
            self.assertEqual(verify_output(Path("/private/result"), video, {}),
                             {"width": width, "height": height, "fps": FPS, "frames": 121})
            for invalid in ({"width": 1280}, {"nb_frames": "73"}, {"avg_frame_rate": "30/1"}, {"codec_name": "hevc"}):
                data = deepcopy(stream) | invalid
                run.return_value.stdout = json.dumps({"streams": [data]}).encode()
                with self.assertRaises(ValueError):
                    verify_output(Path("/private/result"), video, {})


if __name__ == "__main__":
    unittest.main()
