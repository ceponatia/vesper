"""Dependency-free fixtures for the private Runpod wiring CLI."""

from pathlib import Path
import subprocess
import sys
import unittest

SCRIPT = Path(__file__).with_name("preflight.py")
APP = "example-vesper"
IMAGE = "ghcr.io/example/worker@sha256:" + "a" * 64
KEY = "fixture-control-key-123456789"
MASTER = "fixture-worker-signing-secret-987654321"
SETTINGS = {
    "VESPER_RUNPOD_ENABLED": "true",
    "VESPER_RUNPOD_IMAGE": IMAGE,
    "VESPER_RUNPOD_REGISTRY_ID": "example-registry",
    "VESPER_RUNPOD_GLOBAL_VOLUME_ID": "example-global",
    "VESPER_RUNPOD_OWNER_ID": "example-owner",
    "VESPER_RUNPOD_WATCHDOG_SECRET_NAME": "example_watchdog",
    "VESPER_RUNPOD_GPU": "NVIDIA L40S",
    "VESPER_RUNPOD_CALLBACK_URL": f"https://{APP}.fly.dev/api/runpod-worker/complete",
    "VESPER_RUNPOD_API_KEY": KEY,
    "VESPER_RUNPOD_WORKER_SECRET": MASTER,
}
OPTIONS = {
    "--app": APP,
    "--expected-app": APP,
    "--expected-image": IMAGE,
    "--expected-registry": SETTINGS["VESPER_RUNPOD_REGISTRY_ID"],
    "--expected-global-volume": SETTINGS["VESPER_RUNPOD_GLOBAL_VOLUME_ID"],
    "--expected-owner": SETTINGS["VESPER_RUNPOD_OWNER_ID"],
    "--expected-watchdog": SETTINGS["VESPER_RUNPOD_WATCHDOG_SECRET_NAME"],
    "--expected-gpu": SETTINGS["VESPER_RUNPOD_GPU"],
}

# Run the entry point with its real stdin/stdout in a fresh interpreter. A
# socket, shell-out, or filesystem mutation is a fixture failure, even if the
# CLI were to catch and swallow the audit hook's exception.
GUARDED_ENTRYPOINT = """
import os
import runpy
import sys

attempts = []
file_mutations = {"os.remove", "os.rename", "os.mkdir", "os.rmdir", "os.chmod",
                  "os.chown", "os.link", "os.symlink", "os.truncate", "os.utime"}
write_flags = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND

def guard(event, args):
    if (event.startswith(("socket.", "subprocess."))
        or event in {"os.system", "os.exec", "os.posix_spawn", "os.spawn", "os.fork"}
        or event in file_mutations
        or (event == "open" and args[2] & write_flags)):
        attempts.append(event)
        raise RuntimeError("unexpected side effect")

sys.addaudithook(guard)
sys.argv = sys.argv[1:]
try:
    runpy.run_path(sys.argv[0], run_name="__main__")
finally:
    if attempts:
        raise SystemExit("fixture: offline side effect detected")
"""


def bundle(settings=SETTINGS):
    return "".join(f"{key}={value}\n" for key, value in settings.items()).encode("ascii")


class PreflightTests(unittest.TestCase):
    def invoke(self, payload=None, *, options=None, extra=()):
        args = [part for pair in (options or OPTIONS).items() for part in pair]
        result = subprocess.run(
            [sys.executable, "-I", "-S", "-B", "-c", GUARDED_ENTRYPOINT, str(SCRIPT), *args, *extra],
            input=bundle() if payload is None else payload,
            capture_output=True,
            cwd=SCRIPT.parent,
            check=False,
            timeout=10,
        )
        out = (result.stdout + result.stderr).decode("utf-8")
        for secret in (KEY, MASTER):
            self.assertNotIn(secret, out)
        self.assertNotIn("fixture:", out)
        self.assertNotIn("Traceback", out)
        return result.returncode, out

    def test_valid_bundle(self):
        status, out = self.invoke()
        self.assertEqual(status, 0)
        self.assertIn("offline configuration checks passed", out)

    def test_session_worker_requires_its_explicit_image_setting(self):
        self.assertEqual(self.invoke(extra=("--session-worker",))[0], 1)
        settings = {k: v for k, v in SETTINGS.items() if k != "VESPER_RUNPOD_IMAGE"}
        settings["VESPER_RUNPOD_SESSION_IMAGE"] = IMAGE
        self.assertEqual(self.invoke(bundle(settings), extra=("--session-worker",))[0], 0)

    def test_missing_required_setting(self):
        for key in SETTINGS:
            with self.subTest(key=key):
                status, out = self.invoke(bundle({k: v for k, v in SETTINGS.items() if k != key}))
                self.assertEqual(status, 1)
                self.assertIn(key, out)

    def test_conflicting_model_store_or_unrelated_setting(self):
        for key in ("VESPER_RUNPOD_VOLUME_ID", "VESPER_RUNPOD_EXTERNAL_VOLUME_ID", "UNRELATED"):
            with self.subTest(key=key):
                status, out = self.invoke(bundle({**SETTINGS, key: KEY}))
                self.assertEqual(status, 1)
                self.assertIn("unexpected setting", out)

    def test_target_and_approved_target_are_independent(self):
        status, out = self.invoke(options={**OPTIONS, "--app": "wrong-app"})
        self.assertEqual(status, 1)
        self.assertIn("Fly target", out)

    def test_exact_metadata_and_credential_format(self):
        replacements = {
            "VESPER_RUNPOD_ENABLED": "false",
            "VESPER_RUNPOD_IMAGE": IMAGE[:-1] + "b",
            "VESPER_RUNPOD_REGISTRY_ID": "different-registry",
            "VESPER_RUNPOD_GLOBAL_VOLUME_ID": "different-volume",
            "VESPER_RUNPOD_OWNER_ID": "different-owner",
            "VESPER_RUNPOD_WATCHDOG_SECRET_NAME": "different_watchdog",
            "VESPER_RUNPOD_GPU": "NVIDIA RTX A6000",
            "VESPER_RUNPOD_CALLBACK_URL": f"https://{APP}.fly.dev/api/runpod-worker/complete?wrong=true",
            "VESPER_RUNPOD_API_KEY": KEY + " #inline",
            "VESPER_RUNPOD_WORKER_SECRET": MASTER[:31],
        }
        for key, value in replacements.items():
            with self.subTest(key=key):
                status, out = self.invoke(bundle({**SETTINGS, key: value}))
                self.assertEqual(status, 1)
                self.assertIn(key, out)

    def test_requires_approved_digest_pin(self):
        status, out = self.invoke(options={**OPTIONS, "--expected-image": "ghcr.io/example/worker:latest"})
        self.assertEqual(status, 1)
        self.assertIn("pinned by SHA-256 digest", out)

    def test_rejects_padding_even_if_candidate_and_approval_match(self):
        gpu = SETTINGS["VESPER_RUNPOD_GPU"] + " "
        status, out = self.invoke(
            bundle({**SETTINGS, "VESPER_RUNPOD_GPU": gpu}), options={**OPTIONS, "--expected-gpu": gpu}
        )
        self.assertEqual(status, 1)
        self.assertIn("catalog name", out)

    def test_rejects_duplicate_credentials(self):
        status, out = self.invoke(bundle({**SETTINGS, "VESPER_RUNPOD_API_KEY": MASTER}))
        self.assertEqual(status, 1)
        self.assertIn("must be different", out)

    def test_rejects_duplicate_or_malformed_lines_with_no_echo(self):
        samples = (
            ("duplicate setting", bundle() + f"VESPER_RUNPOD_API_KEY={KEY}\n".encode()),
            ("unexpected setting", bundle() + KEY.encode()),
            ("must be readable ASCII", bundle() + b"\xff"),
            ("size limit", bundle() + (b"\n" * 16385)),
        )
        for message, payload in samples:
            with self.subTest(message=message):
                status, out = self.invoke(payload)
                self.assertEqual(status, 1)
                self.assertIn(message, out)

    def test_argument_error_does_not_echo_secrets(self):
        status, out = self.invoke(extra=(KEY,))
        self.assertEqual(status, 2)
        self.assertIn("invalid arguments", out)


if __name__ == "__main__":
    unittest.main()
