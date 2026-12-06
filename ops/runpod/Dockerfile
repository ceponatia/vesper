# The Fly app Dockerfile does not copy this standalone inference worker.
FROM nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04@sha256:ac55d124da4882b497f732d8dfd9a702d5447a5f29d08d56da6f64f0a1eb34bc

ENV PATH=/opt/venv/bin:$PATH
ARG COMFY_REV=7bc2546c3ce1b54250ad40d6e75e7b9adb557cf9
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates ffmpeg python3 python3-venv libgl1 libglib2.0-0t64 \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/venv \
    && python -m pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cu128 torch==2.9.1 torchvision==0.24.1 \
    && git init /opt/ComfyUI \
    && git -C /opt/ComfyUI fetch --depth 1 https://github.com/Comfy-Org/ComfyUI.git "$COMFY_REV" \
    && git -C /opt/ComfyUI checkout --detach FETCH_HEAD \
    && test "$(git -C /opt/ComfyUI rev-parse HEAD)" = "$COMFY_REV" \
    && rm -rf /opt/ComfyUI/.git \
    && python -m pip install --no-cache-dir -r /opt/ComfyUI/requirements.txt \
    && mv /opt/ComfyUI/models /opt/ComfyUI/stock-model-dirs \
    && ln -s /workspace/models /opt/ComfyUI/models

WORKDIR /opt/worker
COPY ops/runpod/comfy_session.py ops/runpod/video_recipes.py ops/runpod/video_spool.py ops/runpod/lifecycle.py ops/runpod/model_manifest.py ops/runpod/watchdog.py ops/runpod/worker.py ./
COPY ops/runpod/workflows ./workflows
COPY apps/web/src/contracts/images/video-recipes.json ./workflows/video-recipes.json
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 COMFY_REV=$COMFY_REV
EXPOSE 8080
ENTRYPOINT ["python", "/opt/worker/watchdog.py"]
