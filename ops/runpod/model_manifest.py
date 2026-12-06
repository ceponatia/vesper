"""Stage pinned public/gated model files explicitly, never during pod startup."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
from urllib.parse import quote, urlencode, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

from comfy_session import RECIPE

MANIFEST = Path(__file__).resolve().parent / "workflows/models.json"
SHA256 = re.compile("[a-f0-9]{64}")


class SafeModelRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urlparse(newurl).scheme != "https":
            raise RuntimeError("model download redirect must be HTTPS")
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected and urlparse(newurl).hostname != "huggingface.co":
            redirected.remove_header("Authorization")
        return redirected


opener = build_opener(SafeModelRedirect())


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def manifest():
    return json.loads(MANIFEST.read_bytes())


def expected_hash(row, headers):
    if row["sha256"] is not None:
        return row["sha256"]
    # The LTX repo withholds LFS hashes until model access has been granted.
    source = Path(row["source"])
    url = f"https://huggingface.co/api/models/{row['repo']}/tree/{row['rev']}/{quote(str(source.parent), safe='/')}"
    with opener.open(Request(url, headers=headers), timeout=30) as response:
        files = json.load(response)
    found = next((item for item in files if item["path"] == row["source"]), None)
    value = found and found.get("lfs", {}).get("oid")
    if not isinstance(value, str) or not SHA256.fullmatch(value):
        raise RuntimeError("LTX weights require authorized model access and HF_TOKEN for staging")
    return value


def selected_models(profile=None):
    rows = manifest()
    if profile is None:
        return rows
    graph = json.loads((MANIFEST.parent / (RECIPE[profile]["file"] + ".json")).read_bytes())
    referenced = {value for node in graph.values() for value in node["inputs"].values()
                  if isinstance(value, str) and value.endswith(".safetensors")}
    selected = [row for row in rows if Path(row["file"]).name in referenced]
    if not referenced or len(selected) != len(referenced) or {Path(row["file"]).name for row in selected} != referenced:
        raise RuntimeError("workflow has missing or ambiguous assets in the pinned manifest")
    return selected


def check_models(root, profile=None):
    marker = json.loads((root / ".vesper-models-v1.json").read_text())
    if marker["manifest"] != digest(MANIFEST):
        raise RuntimeError("staged model manifest does not match worker revision")
    for row in selected_models(profile):
        path = root / row["file"]
        hashed = marker["files"].get(row["file"], "")
        if not SHA256.fullmatch(hashed) or (row["sha256"] and row["sha256"] != hashed):
            raise RuntimeError(f"missing verified model receipt: {row['file']}")
        if not path.is_file() or path.stat().st_size != row["size"]:
            raise RuntimeError(f"missing or truncated staged model: {row['file']}")


def stage(root, profile=None):
    token = os.environ.get("HF_TOKEN")
    auth = {"Authorization": "Bearer " + token} if token else {}
    marker = root / ".vesper-models-v1.json"
    staged = {}
    if profile is not None and marker.is_file():
        prior = json.loads(marker.read_text())
        if prior.get("manifest") == digest(MANIFEST):
            staged = prior["files"]
    for row in selected_models(profile):
        source = row["source"]
        path = root / row["file"]
        path.parent.mkdir(parents=True, exist_ok=True)
        if row.get("host") == "modelscope":
            query = urlencode({"Revision": row["rev"], "FilePath": source})
            url = f"https://modelscope.cn/api/v1/models/{row['repo']}/repo?{query}"
            headers = {}
        else:
            url = f"https://huggingface.co/{row['repo']}/resolve/{row['rev']}/{quote(source, safe='/')}"
            headers = auth if row["sha256"] is None else {}
        expected = expected_hash(row, headers)
        if not path.is_file() or path.stat().st_size != row["size"] or digest(path) != expected:
            fd, temporary = tempfile.mkstemp(prefix=".stage-", dir=path.parent)
            temp = Path(temporary)
            try:
                with os.fdopen(fd, "wb") as out, opener.open(Request(url, headers=headers), timeout=90) as response:
                    remaining = row["size"]
                    while data := response.read(1024 * 1024):
                        remaining -= len(data)
                        if remaining < 0:
                            raise RuntimeError("model is larger than its pinned size")
                        out.write(data)
                if temp.stat().st_size != row["size"] or digest(temp) != expected:
                    raise RuntimeError("model failed checksum or size verification")
                temp.replace(path)
            finally:
                temp.unlink(missing_ok=True)
        staged[row["file"]] = expected
        print(f"Verified {row['file']}", flush=True)
    temp = marker.with_suffix(".tmp")
    temp.write_text(json.dumps({"manifest": digest(MANIFEST), "files": staged}, indent=2) + "\n")
    temp.replace(marker)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("action", choices=["stage", "check"])
    cli.add_argument("models_directory", type=Path)
    cli.add_argument("--profile", choices=sorted(RECIPE))
    args = cli.parse_args()
    try:
        (stage if args.action == "stage" else check_models)(args.models_directory, args.profile)
    except OSError as error:
        # HTTP URLs can carry signed parameters; do not print exceptions with URLs.
        raise SystemExit(f"Model preparation failed ({type(error).__name__}).") from None
