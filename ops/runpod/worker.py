"""Private-model gateway. No arbitrary workflows, URLs, or filenames from callers."""

import binascii
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import socket
from threading import Lock, Thread
import time
from urllib.request import Request
from watchdog import NoRedirect
from urllib.request import build_opener

from comfy_session import ComfySession, RecoverableRenderError, UUID
from lifecycle import IDLE_CHOICES, Lifecycle, session_limits
from model_manifest import check_models
from video_recipes import decode_reference, parse_video
from video_spool import put_video_result, video_upload_url

ROOT = Path(__file__).resolve().parent
TOKEN = os.environ["VESPER_WORKER_TOKEN"]
CONTROL = Path(os.environ["VESPER_CONTROL_DIR"])
lock = Lock()
state = None
comfy = None
output = None
failure = None


def fail_session(message):
    global failure
    # Call under the state lock. Keep a completed output importable.
    failure = message
    state.stop_requested = True
    print(message, flush=True)


def session_status(now):
    value = state.status(now)
    idle = state.idle_deadline()
    value["session"] = {
        "profile": state.profile,
        "stage": state.stage,
        "idleMinutes": state.idle_minutes,
        "idleClosesAtMs": None if idle is None else round(time.time() * 1000 + (idle - now) * 1000),
        "admissionClosesAtMs": closes_ms,
        "cachedPossible": state.cached_possible,
        "readyFromCreateMs": ready_ms,
    }
    if state.profile == "video" and comfy is not None and state.ready_at is not None:
        value["videoRecipes"] = list(comfy.video_presets)
        value["acceptsVideoSpool"] = True
    if failure:
        value.update(phase="error", message=failure)
    if (CONTROL / "stop-failed").exists():
        value.update(phase="error", message="Runpod did not confirm shutdown. Check the Runpod console.")
    return value


def notify_ready(job_id):
    data = json.dumps({"name": os.environ["VESPER_WORKER_NAME"], "id": job_id}).encode()
    request = Request(
        os.environ["VESPER_WORKER_CALLBACK"], data=data,
        headers={"content-type": "application/json", "authorization": "Bearer " + TOKEN},
    )
    opener = build_opener(NoRedirect())
    for delay in (0, 5, 20):
        time.sleep(delay)
        with lock:
            if not state.is_job(job_id, "output"):
                return
        try:
            with opener.open(request, timeout=85) as response:
                if response.status == 200:
                    return
        except OSError:
            pass
    print("Runpod output auto-import unconfirmed; retry from the admin page", flush=True)


def run_job(job_id, prompt, image, video, spool):
    global output
    target = CONTROL / (job_id + ".result")
    try:
        metrics = comfy.render(job_id, prompt, image, target, video)
        if spool:
            metrics["stagedForRecovery"] = put_video_result(spool, target, job_id, metrics)
            if not metrics["stagedForRecovery"]:
                print("Runpod video spool not confirmed; attempting direct import", flush=True)
        with lock:
            if not comfy.reusable:
                fail_session("ComfyUI cleanup could not be confirmed. Saving the result before shutdown.")
            if state.output(job_id, time.monotonic(), metrics):
                output = target
            else:
                target.unlink(missing_ok=True)
                return
        notify_ready(job_id)
    except RecoverableRenderError:
        with lock:
            if state.is_job(job_id, "running"):
                target.unlink(missing_ok=True)
                state.finish(time.monotonic(), failed=True)
            if not comfy.reusable or not comfy.alive():
                fail_session("ComfyUI cleanup could not be confirmed. The session is shutting down.")
    except Exception:
        # If a receipt is uncertain, do not admit work into the same Comfy
        # queue. Do not log exception messages, prompts, paths or credentials.
        with lock:
            if state.is_job(job_id, "running"):
                target.unlink(missing_ok=True)
                state.finish(time.monotonic(), failed=True)
            fail_session("ComfyUI could not confirm the render. The session is shutting down.")


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        self.request.settimeout(30)
        super().setup()

    def log_message(self, *_):
        pass

    def auth(self):
        header = self.headers.get("Authorization", "").encode()
        if not hmac.compare_digest(header, ("Bearer " + TOKEN).encode()):
            self.send_json(401, {"error": "unauthorized"})
            return False
        return True

    def send_json(self, status, payload):
        encoded = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self):
        if not self.auth():
            return
        if self.path == "/status":
            with lock:
                value = session_status(time.monotonic())
            self.send_json(200, value)
            return
        match = re.fullmatch(r"/jobs/([^/]+)/output", self.path)
        if not match:
            self.send_json(404, {"error": "not_found"})
            return
        with lock:
            job_id = match[1]
            result = output.open("rb") if output and state.is_job(job_id, "output") else None
            if result:
                state.readers += 1
                kind = state.job["kind"]
        if not result:
            self.send_json(404, {"error": "not_found"})
            return
        try:
            with result:
                self.send_response(200)
                self.send_header("Content-Type", "image/png" if kind == "image" else "video/mp4")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(os.fstat(result.fileno()).st_size))
                self.end_headers()
                shutil.copyfileobj(result, self.wfile, length=128 * 1024)
        finally:
            with lock:
                state.readers -= 1

    def do_POST(self):
        global output
        if not self.auth():
            return
        if self.path == "/stop":
            with lock:
                state.stop_requested = True
            self.send_json(202, {"ok": True})
            return
        if self.path == "/session/idle":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 64:
                    raise ValueError()
                change = json.loads(self.rfile.read(length))
                value = change["idleMinutes"]
                if set(change) != {"idleMinutes"} or (value is not None and type(value) is not int) or value not in IDLE_CHOICES:
                    raise ValueError()
            except (KeyError, TypeError, ValueError, socket.timeout):
                self.send_json(400, {"error": "bad_idle_limit"})
                return
            with lock:
                now = time.monotonic()
                changed = state.change_idle(value, now)
                status = session_status(now)
            self.send_json(200 if changed else 409, status)
            return
        ack = re.fullmatch(r"/jobs/([^/]+)/ack", self.path)
        if ack:
            with lock:
                complete = state.is_job(ack[1], "saved")
                accepted = state.is_job(ack[1], "output") and not state.readers
                if accepted:
                    if output:
                        output.unlink(missing_ok=True)
                    output = None
                    now = time.monotonic()
                    metrics = state.job["metrics"]
                    metrics["durableImportMs"] = round((now - state.since) * 1000)
                    state.finish(now)
                    print(json.dumps({"event": "render_saved", "jobId": ack[1], "profile": state.profile,
                                      "readyFromCreateMs": ready_ms, **metrics}), flush=True)
            self.send_json(200 if accepted or complete else 409, {"ok": accepted or complete})
            return
        if self.path != "/jobs":
            self.send_json(404, {"error": "not_found"})
            return
        # Limit concurrent unparsed request bodies as well as queued/active jobs.
        if not upload_lock.acquire(blocking=False):
            self.send_json(409, {"error": "busy"})
            return
        try:
            self.read_job()
        finally:
            upload_lock.release()

    def read_job(self):
        job_id = self.headers.get("X-Job-Id", "")
        kind = self.headers.get("X-Job-Kind", "")
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 17 * 1024 * 1024 or not UUID.fullmatch(job_id) or kind not in ("image", "video"):
                raise ValueError()
        except ValueError:
            self.send_json(400, {"error": "bad_job"})
            return
        with lock:
            accepted = state.reserve(job_id, kind, time.monotonic())
        if not accepted:
            self.send_json(409, {"error": "busy_or_duplicate"})
            return
        try:
            req = json.loads(self.rfile.read(length))
            prompt = req["prompt"]
            if not isinstance(prompt, str) or not 0 < len(prompt.strip()) <= 2000:
                raise ValueError()
            if kind == "video" and set(req) == {"prompt", "video"}:
                settings = dict(req["video"])
                spool = video_upload_url(settings.pop("spoolPut"), job_id)
                video, image = parse_video(settings)
            elif set(req) == {"prompt", "image"}:
                video, image, spool = None, decode_reference(req["image"]), None
            else:
                raise ValueError()
        except (KeyError, TypeError, ValueError, binascii.Error, socket.timeout):
            with lock:
                if state.is_job(job_id, "queued"):
                    state.finish(time.monotonic(), failed=True)
            self.send_json(400, {"error": "bad_job"})
            return
        with lock:
            started = state.running(job_id, time.monotonic())
            job = state.job.copy() if started else None
            if started:
                Thread(target=run_job, args=(job_id, prompt, image, video, spool), daemon=True).start()
        self.send_json(202 if started else 409, job or {"error": "job_expired"})


upload_lock = Lock()


def monitor():
    global output
    while True:
        with lock:
            now = time.monotonic()
            decision = state.tick(now)
            if decision == "reclaim" and output:
                output.unlink(missing_ok=True)
                output = None
            if state.ready_at is not None and not state.stop_requested and not comfy.alive():
                fail_session("ComfyUI exited unexpectedly. The session is shutting down.")
            temp = CONTROL / "heartbeat.tmp"
            temp.write_text(json.dumps({"until": state.heartbeat_until(now), "stop": decision == "terminate", "booting": state.ready_at is None}))
            temp.replace(CONTROL / "heartbeat.json")
        time.sleep(1)


def boot_comfy():
    global comfy, ready_ms
    try:
        check_models(Path("/workspace/models"), state.profile)
        with lock:
            state.close_if_due(time.monotonic())
            if state.stop_requested:
                return
            state.stage = "starting_comfy"
        comfy = ComfySession(CONTROL / "comfy", state.profile, ROOT / "workflows", os.environ["COMFY_REV"])
        comfy.launch()
        until = time.monotonic() + 180
        while time.monotonic() < until:
            if comfy.ping():
                with lock:
                    state.close_if_due(time.monotonic())
                    if not state.stop_requested:
                        ready_ms = max(0, round(time.time() * 1000 - created_ms))
                        state.ready(time.monotonic())
                        print(json.dumps({"event": "comfy_ready", "profile": state.profile,
                                          "readyFromCreateMs": ready_ms}), flush=True)
                return
            time.sleep(1)
    except (OSError, RuntimeError, ValueError, KeyError):
        pass
    with lock:
        fail_session("ComfyUI did not start or required model files are unavailable. Check the Runpod logs.")


def main():
    if len(TOKEN) != 64:
        raise RuntimeError("worker token missing")
    global state, created_ms, closes_ms, ready_ms
    now = time.monotonic()
    profile, idle, created_ms, closes_ms, deadline = session_limits(os.environ, time.time(), now)
    ready_ms = None
    state = Lifecycle(profile, deadline, idle)
    server = ThreadingHTTPServer(("0.0.0.0", 8080), Handler)
    Thread(target=monitor, daemon=True).start()
    Thread(target=boot_comfy, daemon=True).start()
    with server:
        server.serve_forever()


if __name__ == "__main__":
    main()
