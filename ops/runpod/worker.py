"""Private-model gateway. No arbitrary workflows, URLs, or filenames from callers."""

import base64
import binascii
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import tempfile
from threading import Lock, Thread
import time
from urllib.request import Request, urlopen
from watchdog import NoRedirect
from urllib.request import build_opener

from lifecycle import IDLE, OUTPUT_TIMEOUT, RENDER_TIMEOUT, Lifecycle
from model_manifest import check_models

ROOT = Path(__file__).resolve().parent
COMFY = "http://127.0.0.1:8188"
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
PNG = b"\x89PNG\r\n\x1a\n"
TOKEN = os.environ["VESPER_WORKER_TOKEN"]
CONTROL = Path(os.environ["VESPER_CONTROL_DIR"])
lock = Lock()
state = Lifecycle(time.monotonic())
output = None


def comfy_json(route, data=None):
    body = None if data is None else json.dumps(data).encode()
    req = Request(COMFY + route, data=body, headers={"content-type": "application/json"})
    with urlopen(req, timeout=15) as res:
        return json.loads(res.read(4 * 1024 * 1024))


def render(kind, image, prompt, target):
    with tempfile.TemporaryDirectory(prefix="vesper-comfy-") as work:
        run = Path(work)
        for folder in ("in", "out", "temp"):
            (run / folder).mkdir()
        (run / "in/reference.png").write_bytes(image)
        graph = json.loads((ROOT / "workflows" / ("qwen.json" if kind == "image" else "ltx.json")).read_text())
        if kind == "image":
            graph["170:151"]["inputs"]["prompt"] = prompt
            graph["170:169"]["inputs"]["seed"] = secrets.randbits(48)
        else:
            graph["398:376"]["inputs"]["value"] = prompt
            for node in ("398:338", "398:339"):
                graph[node]["inputs"]["noise_seed"] = secrets.randbits(48)
        # Neither the worker token nor the Runpod credential is available to ComfyUI.
        env = {key: value for key, value in os.environ.items() if not key.startswith(("VESPER_", "RUNPOD_"))}
        process = subprocess.Popen(
            ["python", "/opt/ComfyUI/main.py", "--listen", "127.0.0.1", "--port", "8188",
             "--disable-all-custom-nodes", "--disable-api-nodes", "--disable-metadata",
             "--input-directory", str(run / "in"), "--output-directory", str(run / "out"),
             "--temp-directory", str(run / "temp")],
            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        try:
            until = time.monotonic() + RENDER_TIMEOUT
            startup = time.monotonic() + 180
            while True:
                if process.poll() is not None or time.monotonic() >= startup:
                    raise RuntimeError("comfy_start_failed")
                try:
                    comfy_json("/system_stats")
                    break
                except OSError:
                    time.sleep(1)
            receipt = comfy_json("/prompt", {"prompt": graph}).get("prompt_id")
            if not isinstance(receipt, str) or not UUID.fullmatch(receipt):
                raise RuntimeError("invalid_comfy_receipt")
            while process.poll() is None and time.monotonic() < until:
                history = comfy_json("/history/" + receipt).get(receipt)
                if history:
                    if history.get("status", {}).get("status_str") != "success":
                        raise RuntimeError("comfy_render_failed")
                    ext = ".png" if kind == "image" else ".mp4"
                    files = [p for p in (run / "out").glob("result*" + ext) if p.is_file() and not p.is_symlink()]
                    if len(files) != 1 or files[0].stat().st_size > 64 * 1024 * 1024:
                        raise RuntimeError("invalid_output")
                    shutil.copyfile(files[0], target)
                    return
                time.sleep(2)
            raise RuntimeError("comfy_render_timeout")
        finally:
            # Exit the renderer before releasing the slot, including on failure.
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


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


def run_job(job_id, kind, prompt, image):
    global output
    target = CONTROL / (job_id + ".result")
    try:
        render(kind, image, prompt, target)
        with lock:
            if state.output(job_id, time.monotonic()):
                output = target
            else:
                target.unlink(missing_ok=True)
                return
        notify_ready(job_id)
    except Exception as exc:
        # Never print raw provider/Comfy errors, paths, or user inputs.
        print("Runpod pilot render failed:", type(exc).__name__, flush=True)
        with lock:
            target.unlink(missing_ok=True)
            if state.is_job(job_id, "running"):
                state.finish(time.monotonic(), failed=True)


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
                value = state.status()
                if (CONTROL / "stop-failed").exists():
                    value.update(phase="error", message="Runpod did not confirm shutdown. Check the Runpod console.")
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
        ack = re.fullmatch(r"/jobs/([^/]+)/ack", self.path)
        if ack:
            with lock:
                complete = state.is_job(ack[1], "saved")
                accepted = state.is_job(ack[1], "output") and not state.readers
                if accepted:
                    if output:
                        output.unlink(missing_ok=True)
                    output = None
                    state.finish(time.monotonic())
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
            image = base64.b64decode(req["image"], validate=True)
            if not isinstance(prompt, str) or not 0 < len(prompt.strip()) <= 2000 or not image.startswith(PNG) or len(image) > 12 * 1024 * 1024:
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
                Thread(target=run_job, args=(job_id, kind, prompt, image), daemon=True).start()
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
            # A separate PID owns the Runpod credential and termination. The
            # monotonic deadline doubles as a limit if this worker deadlocks.
            until = now + 30
            if state.idle_since is None and state.job["phase"] == "running":
                until = min(until, state.since + RENDER_TIMEOUT + 45)
            elif state.idle_since is None and state.job["phase"] == "output":
                until = min(until, state.since + OUTPUT_TIMEOUT + 5 * 60)
            elif state.idle_since is not None:
                until = min(until, state.idle_since + IDLE + 10)
            temp = CONTROL / "heartbeat.tmp"
            temp.write_text(json.dumps({"until": until, "stop": decision == "terminate"}))
            temp.replace(CONTROL / "heartbeat.json")
        time.sleep(1)


def main():
    if len(TOKEN) != 64:
        raise RuntimeError("worker token missing")
    check_models(Path("/workspace/models"))
    global state
    server = ThreadingHTTPServer(("0.0.0.0", 8080), Handler)
    state = Lifecycle(time.monotonic())
    Thread(target=monitor, daemon=True).start()
    with server:
        server.serve_forever()


if __name__ == "__main__":
    main()
