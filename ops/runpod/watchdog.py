"""PID 1: terminate only the current disposable pod, never its network volume."""

import json
import math
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from lifecycle import DRAIN_TIMEOUT, session_limits

POD = re.compile("[a-z0-9]+")
BOOT_TIMEOUT = 6 * 60


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def terminate(pod_id, key):
    request = Request(
        f"https://api.runpod.io/v2/pods/{pod_id}",
        headers={"Authorization": f"Bearer {key}"},
        method="DELETE",
    )
    try:
        with build_opener(NoRedirect()).open(request, timeout=15) as response:
            return 200 <= response.status < 300
    except HTTPError as error:
        return error.code == 404
    except OSError:
        # Includes dropped/reset connections as well as urllib and socket timeouts.
        return False


def should_terminate(mark, now, boot_deadline, hard_limit, worker_alive):
    if not worker_alive or now >= hard_limit:
        return True
    try:
        until = float(mark["until"])
        if not math.isfinite(until) or type(mark["booting"]) is not bool or type(mark["stop"]) is not bool:
            raise ValueError("invalid heartbeat")
        return mark["stop"] or until <= now or (mark["booting"] and boot_deadline <= now)
    except (ValueError, TypeError, KeyError):
        return boot_deadline <= now


def run(control, key, pod):
    now = time.monotonic()
    boot = now + BOOT_TIMEOUT
    try:
        *_, admission = session_limits(os.environ, time.time(), now)
    except (ValueError, KeyError):
        admission = now  # Invalid configuration never grants an unlimited lease.
        boot = now
    hard_limit = min(boot, admission) if admission <= now else admission + DRAIN_TIMEOUT
    env = {name: value for name, value in os.environ.items()
           if not name.startswith(("VESPER_WATCHDOG_", "RUNPOD_"))}
    env["VESPER_CONTROL_DIR"] = str(control)
    worker = None
    if hard_limit > now:
        try:
            worker = subprocess.Popen(["python", "/opt/worker/worker.py"], env=env)
        except OSError:
            pass  # Still terminate the billed pod if the worker cannot launch.
    heartbeat = control / "heartbeat.json"
    while True:
        now = time.monotonic()
        try:
            mark = json.loads(heartbeat.read_text())
        except (OSError, ValueError):
            mark = None
        if should_terminate(mark, now, boot, hard_limit, worker is not None and worker.poll() is None):
            break
        time.sleep(1)
    # Bounded retries. Keep reporting a truthful Error if the control API
    # remains unavailable; an operator must confirm billing via Runpod.
    for delay in (0, 4, 12, 40):
        time.sleep(delay)
        if terminate(pod, key):
            # Runpod may acknowledge before the host disappears; never restart.
            while True:
                time.sleep(60)
    print("Runpod watchdog: termination unconfirmed; check this pod in the Runpod console", flush=True)
    (control / "stop-failed").touch()
    while True:
        time.sleep(60)


if __name__ == "__main__":
    pod_id = os.environ.get("RUNPOD_POD_ID", "")
    key = os.environ.get("VESPER_WATCHDOG_KEY", "")
    if not POD.fullmatch(pod_id) or not key or key.startswith("{{"):
        raise SystemExit("Runpod watchdog credentials or pod identity missing; stop the pod from the Runpod console")
    with tempfile.TemporaryDirectory(prefix="vesper-worker-") as path:
        run(Path(path), key, pod_id)
