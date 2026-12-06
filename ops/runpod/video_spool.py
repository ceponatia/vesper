"""Post one create-only signed result object, not a credential or model-volume write."""

import hashlib
import json
import re
from pathlib import Path
import struct
import time
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit
from urllib.request import Request, build_opener

from watchdog import NoRedirect

OBJECT_TYPE = "application/octet-stream"
MAX_VIDEO_BYTES = 64 * 1024 * 1024
MAX_RECEIPT_BYTES = 4096
S3_HOST = re.compile(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.s3\.[a-z]{2}(?:-[a-z]+)+-\d+\.amazonaws\.com")


def video_upload_url(url, job):
    if not isinstance(url, str) or len(url) > 4096:
        raise ValueError("invalid spool ticket")
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or not S3_HOST.fullmatch(parsed.netloc)
            or parsed.path != "/runpod-video-spool/v1/" + job + ".bin" or parsed.fragment):
        raise ValueError("invalid spool ticket target")
    query = parse_qs(parsed.query, max_num_fields=20)
    signed = query.get("X-Amz-SignedHeaders")
    if (query.get("X-Amz-Algorithm") != ["AWS4-HMAC-SHA256"]
            or not signed or set(signed[0].split(";")) != {"host", "content-type", "if-none-match"}
            or re.fullmatch(r"[a-f0-9]{64}", query.get("X-Amz-Signature", [""])[0]) is None):
        raise ValueError("invalid spool ticket signature")
    return url


def result_object(path: Path, job, metrics):
    with path.open("rb") as file:
        payload = file.read(MAX_VIDEO_BYTES + 1)
    if not 8 <= len(payload) <= MAX_VIDEO_BYTES or payload[4:8] != b"ftyp":
        raise ValueError("invalid spool output")
    receipt = json.dumps({"jobId": job, "sha256": hashlib.sha256(payload).hexdigest(),
                          "metrics": {**metrics, "stagedForRecovery": True}}, separators=(",", ":")).encode()
    if not 0 < len(receipt) <= MAX_RECEIPT_BYTES:
        raise ValueError("invalid spool receipt")
    return struct.pack(">I", len(receipt)) + receipt + payload


def put_video_result(url, path, job, metrics):
    try:
        target = video_upload_url(url, job)
        body = result_object(path, job, metrics)
    except (OSError, ValueError):
        return False
    opener = build_opener(NoRedirect())
    request = Request(target, method="PUT", data=body,
                      headers={"content-type": OBJECT_TYPE, "if-none-match": "*"})
    for delay in (0, 1, 3):
        time.sleep(delay)
        try:
            with opener.open(request, timeout=8) as response:
                if response.status in (200, 201, 204):
                    return True
        except HTTPError as error:
            with error:
                # The exact job's create-only object was already written after
                # a lost response. The app still validates its checksum/id.
                if error.code == 412:
                    return True
                if error.code not in (409, 429, 500, 502, 503, 504):
                    return False
        except OSError:
            pass
    return False
