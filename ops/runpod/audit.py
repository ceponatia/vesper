"""Independent, read-only spot check for paid Vesper pods. Never starts or stops one."""

import argparse
from datetime import datetime, timezone
import hashlib
import hmac
import json
import os
import re
from urllib.parse import urlencode
from urllib.request import Request, build_opener

from watchdog import NoRedirect

NAME = re.compile(r"vesper-d485-[a-f0-9-]{36}")
POD_ID = re.compile(r"[a-z0-9]+")


def requests(opener, url, secret):
    request = Request(url, headers={"Authorization": f"Bearer {secret}"})
    with opener.open(request, timeout=15) as response:
        return json.load(response)


def audit(key, master):
    opener = build_opener(NoRedirect())
    cursor = None
    found = 0
    issues = 0
    for _ in range(20):
        query = {"limit": 100} if cursor is None else {"limit": 100, "cursor": cursor}
        page = requests(opener, "https://api.runpod.io/v2/pods?" + urlencode(query), key)
        for pod in page["pods"]:
            name = pod["name"]
            pod_id = pod["id"]
            if not NAME.fullmatch(name) or pod["status"] == "TERMINATED":
                continue
            if not POD_ID.fullmatch(pod_id):
                raise ValueError("invalid pod identity")
            found += 1
            created = datetime.fromisoformat(pod["createdAt"])
            age = int((datetime.now(timezone.utc) - created).total_seconds())
            state = pod["status"]
            if state == "RUNNING":
                worker_token = hmac.new(master.encode(), name.encode(), hashlib.sha256).hexdigest()
                try:
                    worker = requests(opener, f"https://{pod_id}-8080.proxy.runpod.net/status", worker_token)
                    state += f"/{worker['phase']}"
                    if worker["phase"] == "error" or (worker["phase"] == "stopping" and age > 3600):
                        issues += 1
                except (OSError, KeyError, ValueError):
                    state += "/unreachable"
                    if age > 480:
                        issues += 1
            elif state in ("ERROR", "EXITED") or age > 480:
                issues += 1
            print(f"{pod_id} {state} ({age}s old)")
        pagination = page["pagination"]
        if not pagination["hasNextPage"]:
            if found == 0:
                print("No Vesper pilot pods found.")
            if found > 1 or issues:
                print("Check Runpod console: stale, unreachable, or duplicate managed pod.")
                return 2
            return 0
        cursor = pagination["nextCursor"]
        if not cursor:
            break
    raise ValueError("incomplete pod inventory")


if __name__ == "__main__":
    argparse.ArgumentParser(description=__doc__).parse_args()
    try:
        result = audit(os.environ["VESPER_RUNPOD_AUDIT_API_KEY"], os.environ["VESPER_RUNPOD_WORKER_SECRET"])
    except (OSError, KeyError, ValueError, TypeError):
        raise SystemExit("Runpod inventory could not be verified; check the console.") from None
    raise SystemExit(result)
