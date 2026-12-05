"""Offline helper fixtures: no server, credentials, model weights, or external calls."""

from http.client import RemoteDisconnected
import json
from pathlib import Path
import unittest
from unittest.mock import patch
import uuid

from lifecycle import IDLE, OUTPUT_TIMEOUT, UPLOAD_TIMEOUT, Lifecycle
from watchdog import terminate

WORKFLOWS = Path(__file__).resolve().parent / "workflows"


class LifecycleTests(unittest.TestCase):
    def test_idle_boundary_closes_admission(self):
        worker = Lifecycle(10)
        self.assertIsNone(worker.tick(10 + IDLE - 1))
        self.assertFalse(worker.reserve("exact-deadline", "image", 10 + IDLE))
        self.assertEqual(worker.tick(10 + IDLE), "terminate")
        self.assertFalse(worker.reserve("late", "image", 10 + IDLE))

    def test_admission_before_deadline_resets_idle_only_after_import(self):
        worker = Lifecycle(0)
        self.assertTrue(worker.reserve("job", "video", IDLE - 1))
        self.assertIsNone(worker.tick(IDLE))
        self.assertFalse(worker.reserve("other", "image", IDLE))
        self.assertTrue(worker.running("job", IDLE))
        self.assertIsNone(worker.tick(2 * IDLE + 30))
        self.assertTrue(worker.output("job", 2 * IDLE + 30))
        self.assertIsNone(worker.tick(2 * IDLE + OUTPUT_TIMEOUT))
        finished = 2 * IDLE + OUTPUT_TIMEOUT
        worker.finish(finished)
        self.assertEqual(worker.status()["job"]["phase"], "saved")
        self.assertFalse(worker.reserve("job", "video", finished))
        self.assertIsNone(worker.tick(finished + IDLE - 1))
        self.assertEqual(worker.tick(finished + IDLE), "terminate")

    def test_manual_stop_drains_and_blocks_admissions(self):
        worker = Lifecycle(0)
        self.assertTrue(worker.reserve("job", "image", 1))
        worker.stop_requested = True
        self.assertIsNone(worker.tick(2))
        self.assertTrue(worker.running("job", 2))
        self.assertTrue(worker.output("job", 10))
        self.assertIsNone(worker.tick(11))
        worker.finish(12)
        self.assertFalse(worker.reserve("new", "video", 12))
        self.assertEqual(worker.tick(12), "terminate")

    def test_stale_upload_recovers_without_late_execution(self):
        worker = Lifecycle(0)
        self.assertTrue(worker.reserve("job", "video", 1))
        self.assertEqual(worker.tick(1 + UPLOAD_TIMEOUT), "reclaim")
        self.assertFalse(worker.running("job", 1 + UPLOAD_TIMEOUT))
        self.assertTrue(worker.reserve("new", "image", 1 + UPLOAD_TIMEOUT))

    def test_output_ttl_respects_reader(self):
        worker = Lifecycle(0)
        self.assertTrue(worker.reserve("job", "video", 0))
        self.assertTrue(worker.running("job", 1))
        self.assertTrue(worker.output("job", 10))
        worker.readers = 1
        self.assertIsNone(worker.tick(10 + OUTPUT_TIMEOUT))
        worker.readers = 0
        self.assertEqual(worker.tick(10 + OUTPUT_TIMEOUT), "reclaim")
        self.assertEqual(worker.status()["job"]["phase"], "failed")

    def test_watchdog_treats_dropped_connections_as_unconfirmed_stops(self):
        for error in (RemoteDisconnected(), ConnectionResetError(), TimeoutError()):
            with self.subTest(error=type(error).__name__):
                with patch("watchdog.build_opener") as make_opener:
                    make_opener.return_value.open.side_effect = error
                    self.assertFalse(terminate("fakepod", "fake-key"))

    def test_local_only_workflows_have_pinned_weights_and_one_input(self):
        models = json.loads((WORKFLOWS / "models.json").read_text())
        weights = {Path(row["file"]).name for row in models}
        for name, export in (("qwen", "SaveImage"), ("ltx", "SaveVideo")):
            graph = json.loads((WORKFLOWS / (name + ".json")).read_text())
            inputs = [node for node in graph.values() if node["class_type"] == "LoadImage"]
            self.assertEqual([node["inputs"]["image"] for node in inputs], ["reference.png"])
            self.assertEqual(sum(node["class_type"] == export for node in graph.values()), 1)
            for node in graph.values():
                for arg in node["inputs"].values():
                    if isinstance(arg, str) and arg.endswith(".safetensors"):
                        self.assertIn(arg, weights)
                    if isinstance(arg, list) and len(arg) == 2 and isinstance(arg[0], str):
                        self.assertIn(arg[0], graph)
        self.assertTrue(all(len(row["rev"]) == 40 for row in models))
        self.assertEqual(len(weights), len(models))

    def test_recipe_can_reuse_worker_for_second_model(self):
        worker = Lifecycle(0)
        for index, kind in enumerate(("image", "video")):
            ident = str(uuid.UUID(int=index))
            at = index * 30
            self.assertTrue(worker.reserve(ident, kind, at))
            self.assertTrue(worker.running(ident, at + 1))
            self.assertTrue(worker.output(ident, at + 10))
            worker.finish(at + 11)
            self.assertEqual(worker.status()["phase"], "ready")


if __name__ == "__main__":
    unittest.main()
