"""One local ComfyUI daemon. Only pinned workflow graphs and exact job paths."""

import asyncio
from contextlib import AsyncExitStack
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import time
from urllib.request import urlopen

from lifecycle import RENDER_TIMEOUT
from video_recipes import MAX_SEED, PRESETS, STILL, make_template, verify_output, video_settings

COMFY = "http://127.0.0.1:8188"
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
RECIPE = {
    "image": {"file": "qwen", "prompt": ("170:151", "prompt"), "source": "41", "output": "195", "suffix": ".png",
              "seeds": (("170:169", "seed"),), "decode": frozenset({"170:158"})},
    "video": {"file": "ltx", "prompt": ("398:376", "value"), "source": "395", "output": "75", "suffix": ".mp4",
              "seeds": (("398:338", "noise_seed"), ("398:339", "noise_seed")),
              "decode": frozenset({"398:358", "398:374"})},
}


def compose(template, recipe, job, prompt, seeds, video=None):
    if not UUID.fullmatch(job):
        raise ValueError("invalid job identity")
    graph = deepcopy(template)
    for name, node in recipe.get("media", {"reference.png": recipe["source"]}).items():
        graph[node]["inputs"]["image"] = job + "/" + name
    if video is not None:
        video_settings(graph, video)
    graph[recipe["output"]]["inputs"]["filename_prefix"] = job + "/result"
    node, field = recipe["prompt"]
    graph[node]["inputs"][field] = prompt
    for (node, field), seed in zip(recipe["seeds"], seeds, strict=True):
        graph[node]["inputs"][field] = seed
    return graph


def result_file(history, recipe, output, job):
    # Pinned SaveImage and SaveVideo both return an "images" UI entry. Ignore
    # every other node and never glob a shared directory or trust a raw path.
    if not UUID.fullmatch(job):
        raise ValueError("invalid job identity")
    if history.get("status", {}).get("status_str") != "success":
        raise RuntimeError("comfy render did not succeed")
    entries = history["outputs"][recipe["output"]]["images"]
    if not isinstance(entries, list) or len(entries) != 1:
        raise ValueError("invalid output count")
    entry = entries[0]
    name = entry["filename"]
    directory = output / job
    if (entry.get("type") != "output" or entry.get("subfolder") != job
            or not re.fullmatch(r"result_\d+_" + re.escape(recipe["suffix"]), name)
            or directory.resolve(strict=True) != output.resolve(strict=True) / job):
        raise ValueError("output identity mismatch")
    path = directory / name
    if not path.is_file() or path.is_symlink() or not 0 < path.stat().st_size <= 64 * 1024 * 1024:
        raise ValueError("invalid output file")
    return path


class Timing:
    def __init__(self, receipt, recipe):
        self.receipt = receipt
        self.samplers = recipe.get("samplers", {node for node, _ in recipe["seeds"]} if recipe["suffix"] == ".png"
                                   else {"398:368", "398:344"})
        self.decoders = recipe["decode"]
        self.start = self.first = self.last = self.decode_start = self.decode_end = self.decode_running = None

    def event(self, event, now):
        value = event.get("data", {})
        if value.get("prompt_id") != self.receipt:
            return
        kind = event.get("type")
        node = value.get("node")
        if kind == "execution_start":
            self.start = now
        elif kind == "progress" and node in self.samplers:
            if self.first is None:
                self.first = now
            self.last = now
        elif kind in ("executing", "execution_success"):
            previous = self.decode_running
            if previous and node != previous:
                self.decode_end = now
                self.decode_running = None
            if node in self.decoders:
                self.decode_running = node
                if self.decode_start is None:
                    self.decode_start = now

    def report(self, submitted, finished):
        ms = lambda a, b: round(max(0, b - a) * 1000)
        out = {"executionMs": ms(submitted, finished)}
        if self.first is not None and self.last is not None:
            out.update(toFirstStepMs=ms(self.start if self.start is not None else submitted, self.first),
                       samplingSpanMs=ms(self.first, self.last), postSamplingMs=ms(self.last, finished))
        if self.decode_start is not None and self.decode_end is not None:
            out["decodeSpanMs"] = ms(self.decode_start, self.decode_end)
        return out


class RecoverableRenderError(RuntimeError):
    """A known terminal failure with no running or queued ComfyUI prompt."""


def clean_queue(value):
    return isinstance(value, dict) and value.get("queue_running") == [] and value.get("queue_pending") == []


class ComfySession:
    def __init__(self, folder, profile, workflows, revision):
        self.recipe = RECIPE[profile]
        recipe_bytes = (workflows / (self.recipe["file"] + ".json")).read_bytes()
        self.revision = revision
        self.workflow_sha = hashlib.sha256(recipe_bytes).hexdigest()
        self.template = json.loads(recipe_bytes)
        self.video_presets = {}
        if profile == "video":
            for preset_id in PRESETS:
                graph, binding = make_template(self.template, self.recipe, preset_id)
                canonical = json.dumps(graph, sort_keys=True, separators=(",", ":")).encode()
                checksum = self.workflow_sha if preset_id == STILL else hashlib.sha256(canonical).hexdigest()
                self.video_presets[preset_id] = (graph, binding, checksum)
        self.folder = folder
        folder.mkdir(mode=0o700)
        self.input, self.output, self.temp, self.user = (folder / name for name in ("in", "out", "temp", "user"))
        for path in (self.input, self.output, self.temp, self.user):
            path.mkdir(mode=0o700)
        self.process = None
        self.reusable = True
        self.env = {key: value for key, value in os.environ.items() if not key.startswith(("VESPER_", "RUNPOD_"))}

    def launch(self):
        if self.process is not None:
            raise RuntimeError("ComfyUI already started for this session")
        self.process = subprocess.Popen(
            ["python", "/opt/ComfyUI/main.py", "--listen", "127.0.0.1", "--port", "8188",
             "--disable-all-custom-nodes", "--disable-api-nodes", "--disable-metadata",
             "--input-directory", str(self.input), "--output-directory", str(self.output),
             "--temp-directory", str(self.temp), "--user-directory", str(self.user)],
            env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )

    def alive(self):
        return self.process is not None and self.process.poll() is None

    def ping(self):
        if not self.alive():
            raise RuntimeError("ComfyUI exited during startup")
        try:
            with urlopen(COMFY + "/system_stats", timeout=3) as response:
                return response.status == 200
        except OSError:
            return False

    def render(self, job, prompt, image, target, video=None):
        if not UUID.fullmatch(job) or not self.alive():
            raise RuntimeError("ComfyUI is not ready")
        if video is None:
            template, recipe, checksum = self.template, self.recipe, self.workflow_sha
            images = {"reference.png": image}
            seeds = [secrets.randbits(48) for _ in recipe["seeds"]]
        else:
            template, recipe, checksum = self.video_presets[video["id"]]
            images = image
            if set(images) != set(recipe["media"]):
                raise ValueError("invalid render inputs")
            seed = video["seed"]
            if seed is None:
                seed = secrets.randbits(48)
            seeds = [(seed + offset) & MAX_SEED for offset in range(len(recipe["seeds"]))]
        graph = compose(template, recipe, job, prompt, seeds, video)
        input_folder = self.input / job
        output_folder = self.output / job
        try:
            input_folder.mkdir(mode=0o700)
            output_folder.mkdir(mode=0o700)
            for name, contents in images.items():
                (input_folder / name).write_bytes(contents)
            measurements = asyncio.run(self.execute(job, graph, target, recipe))
            if video is not None:
                try:
                    measurements["video"] = verify_output(target, video, self.env)
                except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
                    # execute returned only after the known prompt completed.
                    raise RecoverableRenderError("Video output did not match the requested settings") from error
            return {**measurements, "workflowSha256": checksum, "revision": self.revision, "seeds": seeds}
        finally:
            # The result is a separate, short-lived gateway file until ACK.
            # Never delete shared output, another job, or any model volume path.
            for path in (input_folder, output_folder):
                try:
                    if path.is_dir() and not path.is_symlink():
                        shutil.rmtree(path)
                except OSError:
                    self.reusable = False

    async def execute(self, job, graph, target, recipe):
        import aiohttp  # Installed as a pinned ComfyUI dependency.

        async with AsyncExitStack() as stack:
            client = await stack.enter_async_context(aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15)))
            ws = None
            try:
                ws = await stack.enter_async_context(client.ws_connect(COMFY + "/ws", params={"clientId": job}, timeout=3))
            except (TimeoutError, aiohttp.ClientError):
                pass  # Telemetry may be incomplete; exact history still decides success.
            submitted = time.monotonic()
            async with client.post(COMFY + "/prompt", json={"prompt": graph, "client_id": job},
                                   allow_redirects=False) as response:
                if response.status == 400 and await self.empty_queue(client):
                    raise RecoverableRenderError("ComfyUI rejected the graph and has no queued work")
                response.raise_for_status()
                receipt = (await response.json()).get("prompt_id", "")
            if not isinstance(receipt, str) or not UUID.fullmatch(receipt):
                raise RuntimeError("invalid ComfyUI receipt")
            telemetry = Timing(receipt, recipe)
            sampled = []
            gpu_task = asyncio.create_task(self.sample_gpu(sampled))
            try:
                while self.alive() and time.monotonic() < submitted + RENDER_TIMEOUT:
                    until_poll = time.monotonic() + 2
                    while ws is not None and time.monotonic() < until_poll:
                        try:
                            frame = await ws.receive(timeout=max(0.01, until_poll - time.monotonic()))
                        except (TimeoutError, aiohttp.ClientError):
                            break
                        if frame.type == aiohttp.WSMsgType.TEXT:
                            telemetry.event(frame.json(), time.monotonic())
                        elif frame.type != aiohttp.WSMsgType.BINARY:
                            ws = None
                    if ws is None:
                        await asyncio.sleep(max(0, until_poll - time.monotonic()))
                    async with client.get(COMFY + "/history/" + receipt, allow_redirects=False) as response:
                        response.raise_for_status()
                        history = (await response.json()).get(receipt)
                    if history is None:
                        continue
                    history_status = history.get("status", {})
                    if (history_status.get("status_str") == "error"
                            and any(isinstance(item, list) and len(item) == 2 and item[0] == "execution_error"
                                    for item in history_status.get("messages", []))):
                        await self.clear_receipt(client, receipt)
                        if await self.empty_queue(client):
                            raise RecoverableRenderError("ComfyUI recorded a failed job and has no queued work")
                    source = result_file(history, recipe, self.output, job)
                    shutil.copyfile(source, target)
                    elapsed = telemetry.report(submitted, time.monotonic())
                    # History includes the private prompt and the graph;
                    # remove just this receipt without flushing model caches.
                    try:
                        await self.clear_receipt(client, receipt)
                    except (TimeoutError, aiohttp.ClientError):
                        # Preserve the completed result, then retire this daemon.
                        self.reusable = False
                    if sampled and max(sampled) > 0:
                        elapsed["sampledPeakVramMiB"] = max(sampled)
                    return elapsed
                raise RuntimeError("ComfyUI render expired or daemon exited")
            finally:
                if not gpu_task.done():
                    gpu_task.cancel()
                    try:
                        await gpu_task
                    except asyncio.CancelledError:
                        pass

    async def clear_receipt(self, client, receipt):
        async with client.post(COMFY + "/history", json={"delete": [receipt]}, allow_redirects=False) as response:
            response.raise_for_status()

    async def empty_queue(self, client):
        async with client.get(COMFY + "/queue", allow_redirects=False) as response:
            return response.ok and clean_queue(await response.json())

    async def sample_gpu(self, sampled):
        """Disabled when the image/driver does not expose NVIDIA's CLI."""
        while True:
            try:
                proc = await asyncio.create_subprocess_exec(
                    "nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits",
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, env=self.env)
                try:
                    output, _ = await asyncio.wait_for(proc.communicate(), timeout=3)
                    if proc.returncode != 0:
                        return
                    current = int(output.strip())
                    sampled.append(current)
                finally:
                    if proc.returncode is None:
                        try:
                            proc.kill()
                        except ProcessLookupError:
                            pass
                        await proc.wait()
            except (OSError, TimeoutError, ValueError):
                return
            await asyncio.sleep(2)
