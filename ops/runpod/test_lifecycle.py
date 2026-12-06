"""Dependency-free offline session and pinned-workflow fixtures."""

from http.client import RemoteDisconnected
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import uuid

from comfy_session import ComfySession, RECIPE, Timing, compose, result_file
from lifecycle import IDLE, OUTPUT_TIMEOUT, UPLOAD_TIMEOUT, Lifecycle, session_limits
from model_manifest import selected_models
from watchdog import should_terminate, terminate

WORKFLOWS = Path(__file__).resolve().parent / "workflows"


def ready(profile="video", deadline=4 * IDLE, idle=15):
    session = Lifecycle(profile, deadline, idle)
    session.ready(0)
    return session


class LifecycleTests(unittest.TestCase):
    def test_boot_is_not_ready_or_idle(self):
        worker = Lifecycle("video", 4 * IDLE, 15)
        self.assertEqual(worker.status(IDLE)["phase"], "starting")
        self.assertFalse(worker.reserve("early", "video", IDLE))
        worker.ready(IDLE)
        self.assertEqual(worker.idle_deadline(), 2 * IDLE)

    def test_idle_boundary_closes_admission(self):
        worker = ready()
        self.assertIsNone(worker.tick(IDLE - 1))
        self.assertFalse(worker.reserve("exact-deadline", "video", IDLE))
        self.assertEqual(worker.tick(IDLE), "terminate")
        self.assertFalse(worker.reserve("late", "video", IDLE))

    def test_ready_reads_and_idle_override_do_not_reset_clock(self):
        worker = ready()
        self.assertTrue(worker.change_idle(None, 30))
        self.assertIsNone(worker.idle_deadline())
        self.assertEqual(worker.status(400)["phase"], "ready")
        self.assertTrue(worker.change_idle(5, 401))
        self.assertEqual(worker.idle_deadline(), 300)
        self.assertEqual(worker.tick(401), "terminate")
        self.assertFalse(worker.change_idle(None, 402))

    def test_admission_before_deadline_resets_idle_only_after_import(self):
        worker = ready()
        self.assertTrue(worker.reserve("job", "video", IDLE - 1))
        self.assertIsNone(worker.tick(IDLE))
        self.assertFalse(worker.reserve("other", "video", IDLE))
        self.assertTrue(worker.running("job", IDLE))
        self.assertIsNone(worker.tick(2 * IDLE + 30))
        self.assertTrue(worker.output("job", 2 * IDLE + 30, {}))
        self.assertIsNone(worker.tick(2 * IDLE + OUTPUT_TIMEOUT))
        finished = 2 * IDLE + OUTPUT_TIMEOUT
        worker.finish(finished)
        self.assertEqual(worker.status(finished)["job"]["phase"], "saved")
        self.assertFalse(worker.reserve("job", "video", finished))
        self.assertIsNone(worker.tick(finished + IDLE - 1))
        self.assertEqual(worker.tick(finished + IDLE), "terminate")

    def test_manual_stop_or_session_deadline_drains_and_denies_new_admission(self):
        for cause in ("manual", "deadline"):
            with self.subTest(cause=cause):
                worker = ready(deadline=2 if cause == "deadline" else 100, idle=None)
                self.assertTrue(worker.reserve("job", "video", 1))
                if cause == "manual":
                    worker.stop_requested = True
                self.assertIsNone(worker.tick(2))
                self.assertEqual(worker.status(2)["phase"], "stopping")
                self.assertTrue(worker.running("job", 2))
                self.assertTrue(worker.output("job", 10, {}))
                self.assertFalse(worker.reserve("new", "video", 11))
                self.assertIsNone(worker.tick(11))
                worker.finish(12)
                self.assertEqual(worker.tick(12), "terminate")

    def test_stale_upload_recovers_without_late_execution(self):
        worker = ready()
        self.assertTrue(worker.reserve("job", "video", 1))
        self.assertEqual(worker.tick(1 + UPLOAD_TIMEOUT), "reclaim")
        self.assertFalse(worker.running("job", 1 + UPLOAD_TIMEOUT))
        self.assertTrue(worker.reserve("new", "video", 1 + UPLOAD_TIMEOUT))

    def test_output_ttl_respects_readers_but_cannot_hold_watchdog_forever(self):
        worker = ready()
        self.assertTrue(worker.reserve("job", "video", 0))
        self.assertTrue(worker.running("job", 1))
        self.assertTrue(worker.output("job", 10, {}))
        worker.readers = 1
        self.assertIsNone(worker.tick(10 + OUTPUT_TIMEOUT))
        now = 10 + OUTPUT_TIMEOUT + 500
        self.assertLess(worker.heartbeat_until(now), now)
        worker.readers = 0
        self.assertEqual(worker.tick(now), "reclaim")
        self.assertEqual(worker.status(now)["job"]["phase"], "failed")

    def test_pod_creation_time_counts_against_limit_when_container_starts_late(self):
        env = {"VESPER_SESSION_PROFILE": "video", "VESPER_SESSION_IDLE_MINUTES": "off",
               "VESPER_SESSION_MAX_MINUTES": "60", "VESPER_SESSION_CREATED_AT_MS": "1000000"}
        self.assertEqual(session_limits(env, 1360, 100), ("video", None, 1000000, 4600000, 3340))
        for key, invalid in (("VESPER_SESSION_PROFILE", "both"), ("VESPER_SESSION_MAX_MINUTES", "0"),
                             ("VESPER_SESSION_IDLE_MINUTES", "90"), ("VESPER_SESSION_CREATED_AT_MS", "99999999999")):
            with self.subTest(key=key), self.assertRaises(ValueError):
                session_limits({**env, key: invalid}, 1360, 100)

    def test_watchdog_terminates_on_crash_stuck_start_or_exhausted_drain(self):
        fresh = {"until": 110, "booting": False, "stop": False}
        cases = (
            (fresh, 100, 90, 120, True, False),
            (fresh, 100, 90, 120, False, True),
            (fresh, 110, 90, 120, True, True),
            ({**fresh, "until": 140}, 120, 90, 120, True, True),
            ({**fresh, "booting": True}, 100, 90, 120, True, True),
            ({**fresh, "stop": True}, 100, 90, 120, True, True),
            (None, 80, 90, 120, True, False),
            (None, 100, 90, 120, True, True),
            ({**fresh, "until": "NaN"}, 100, 90, 120, True, True),
        )
        for mark, now, boot, hard, alive, expected in cases:
            with self.subTest(mark=mark, now=now, alive=alive):
                self.assertIs(should_terminate(mark, now, boot, hard, alive), expected)

    def test_watchdog_treats_dropped_connections_as_unconfirmed_stops(self):
        for error in (RemoteDisconnected(), ConnectionResetError(), TimeoutError()):
            with self.subTest(error=type(error).__name__):
                with patch("watchdog.build_opener") as make_opener:
                    make_opener.return_value.open.side_effect = error
                    self.assertFalse(terminate("fakepod", "fake-key"))

    def test_pinned_recipes_have_disjoint_selected_assets(self):
        chosen = {}
        for profile, recipe in RECIPE.items():
            rows = selected_models(profile)
            chosen[profile] = {row["file"] for row in rows}
            self.assertTrue(all(len(row["rev"]) == 40 for row in rows))
            graph = json.loads((WORKFLOWS / (recipe["file"] + ".json")).read_text())
            self.assertEqual([node["inputs"]["image"] for node in graph.values()
                              if node["class_type"] == "LoadImage"], ["reference.png"])
            for node in graph.values():
                for arg in node["inputs"].values():
                    if isinstance(arg, list) and len(arg) == 2 and isinstance(arg[0], str):
                        self.assertIn(arg[0], graph)
        self.assertTrue(chosen["video"].isdisjoint(chosen["image"]))
        self.assertEqual(len(chosen["video"] | chosen["image"]), len(selected_models()))

    def test_worker_reuses_profile_and_does_not_allow_mixing_jobs(self):
        worker = ready()
        self.assertFalse(worker.reserve("wrong-profile", "image", 0))
        for index in range(2):
            ident = str(uuid.uuid4())
            at = index * 30
            self.assertTrue(worker.reserve(ident, "video", at))
            self.assertTrue(worker.running(ident, at + 1))
            self.assertTrue(worker.output(ident, at + 10, {}))
            worker.finish(at + 11)
            self.assertEqual(worker.status(at + 11)["phase"], "ready")


class ComfySessionTests(unittest.TestCase):
    def test_repeated_renders_use_same_process_and_disjoint_snapshots(self):
        with TemporaryDirectory() as scratch, patch("comfy_session.subprocess.Popen") as start:
            comfy = ComfySession(Path(scratch) / "comfy", "video", WORKFLOWS, "x" * 40)
            start.return_value.poll.return_value = None
            comfy.launch()
            with self.assertRaises(RuntimeError):
                comfy.launch()
            ids = [str(uuid.uuid4()) for _ in range(2)]
            other = comfy.output / "keep"
            other.mkdir()
            graphs = []

            async def render(job, graph, target, recipe):
                self.assertEqual((comfy.input / job / "reference.png").read_bytes(), b"reference")
                graphs.append(graph)
                target.write_bytes(b"completed")
                return {"executionMs": 100}

            with patch.object(comfy, "execute", side_effect=render):
                for job in ids:
                    result = Path(scratch) / job
                    self.assertEqual(comfy.render(job, "description", b"reference", result)["executionMs"], 100)
                    self.assertEqual(result.read_bytes(), b"completed")
                    self.assertFalse((comfy.output / job).exists())
                    self.assertFalse((comfy.input / job).exists())
            self.assertTrue(other.is_dir())
            self.assertEqual(start.call_count, 1)
            self.assertEqual([g["395"]["inputs"]["image"] for g in graphs],
                             [job + "/reference.png" for job in ids])
            self.assertEqual(comfy.template["395"]["inputs"]["image"], "reference.png")
            with self.assertRaises(ValueError):
                compose(comfy.template, comfy.recipe, "../foreign", "description", (1, 2))

    def test_exact_output_node_and_folder_only(self):
        for profile, recipe in RECIPE.items():
            with self.subTest(profile=profile), TemporaryDirectory() as scratch:
                folder = Path(scratch)
                job = str(uuid.uuid4())
                job_folder = folder / job
                job_folder.mkdir()
                filename = "result_00001_" + recipe["suffix"]
                expected = job_folder / filename
                expected.write_bytes(b"file")
                entry = {"type": "output", "subfolder": job, "filename": filename}
                exact = {"status": {"status_str": "success"}, "outputs": {recipe["output"]: {"images": [entry]}}}
                self.assertEqual(result_file(exact, recipe, folder, job), expected)
                for field, value in (("subfolder", "../other"), ("type", "temp"), ("filename", "../result_00001_.png")):
                    with patch.dict(entry, {field: value}), self.assertRaises(ValueError):
                        result_file(exact, recipe, folder, job)
                expected.unlink()
                expected.symlink_to(folder / "not-ours")
                with self.assertRaises(ValueError):
                    result_file(exact, recipe, folder, job)

    def test_timing_ignores_other_receipts_and_separates_node_boundaries(self):
        trace = Timing("right", RECIPE["video"])
        for kind, node, prompt, at in (
            ("execution_start", None, "right", 10),
            ("progress", "398:368", "wrong", 11),
            ("progress", "398:368", "right", 20),
            ("progress", "398:344", "right", 30),
            ("executing", "398:374", "right", 31),
            ("executing", "398:358", "right", 32),
            ("executing", "75", "right", 34),
        ):
            trace.event({"type": kind, "data": {"prompt_id": prompt, "node": node}}, at)
        self.assertEqual(trace.report(9, 36), {
            "executionMs": 27000, "toFirstStepMs": 10000, "samplingSpanMs": 10000,
            "postSamplingMs": 6000, "decodeSpanMs": 3000,
        })


if __name__ == "__main__":
    unittest.main()
