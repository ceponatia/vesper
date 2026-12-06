"""Bounded receipt and private per-job signed URL contract, no network."""

import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from comfy_session import clean_queue
from video_spool import result_object, video_upload_url

JOB = "502c3134-df97-4756-82ef-f55c05f719f5"
QUERY = ("X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-SignedHeaders=content-type%3Bhost%3Bif-none-match"
         "&X-Amz-Signature=" + "0" * 64)
TICKET = f"https://test-private-bucket.s3.us-east-1.amazonaws.com/runpod-video-spool/v1/{JOB}.bin?{QUERY}"


class SpoolTests(unittest.TestCase):
    def test_admits_only_https_s3_create_for_this_job(self):
        self.assertEqual(video_upload_url(TICKET, JOB), TICKET)
        for invalid in (TICKET.replace("https", "http"), TICKET.replace("amazonaws.com", "example.com"),
                        TICKET.replace("runpod-video-spool", "models"), TICKET.replace("if-none-match", "accept"),
                        TICKET.replace(JOB, "another-job"), TICKET + "#fragment"):
            with self.assertRaises(ValueError):
                video_upload_url(invalid, JOB)

    def test_objects_bind_checksum_to_receipt_before_worker_can_shutdown(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "completed.mp4"
            payload = b"\x00\x00\x00\x0cftypfixture"
            file.write_bytes(payload)
            packed = result_object(file, JOB, {"executionMs": 1})
            size = int.from_bytes(packed[:4], "big")
            header = json.loads(packed[4:4 + size])
            self.assertEqual(header["jobId"], JOB)
            self.assertEqual(header["sha256"], hashlib.sha256(payload).hexdigest())
            self.assertTrue(header["metrics"]["stagedForRecovery"])
            self.assertEqual(packed[4 + size:], payload)

    def test_nonempty_or_malformed_queue_is_not_proof_of_safe_reuse(self):
        self.assertTrue(clean_queue({"queue_running": [], "queue_pending": []}))
        for raw in ({}, {"queue_running": [["active"]], "queue_pending": []}, {"queue_running": [], "queue_pending": [{}]}):
            self.assertFalse(clean_queue(raw))


if __name__ == "__main__":
    unittest.main()
