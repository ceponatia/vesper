"""One-job worker lifecycle. Its caller serializes every transition under a lock."""

IDLE = 15 * 60
UPLOAD_TIMEOUT = 90
RENDER_TIMEOUT = 45 * 60
OUTPUT_TIMEOUT = 10 * 60


class Lifecycle:
    def __init__(self, now):
        self.ready_at = now
        self.idle_since = now
        self.stop_requested = False
        self.shutdown = False
        self.job = None
        self.since = now
        self.seen = set()
        self.readers = 0

    def status(self):
        phase = "stopping" if self.stop_requested or self.shutdown else "ready" if self.idle_since is not None else "busy"
        return {"phase": phase, "job": self.job.copy() if self.job else None}

    def reserve(self, job_id, kind, now):
        if self.stop_requested or self.shutdown or self.idle_since is None or job_id in self.seen:
            return False
        if now >= self.idle_since + IDLE:
            self.shutdown = True
            return False
        if len(self.seen) >= 512:
            self.stop_requested = True
            return False
        self.seen.add(job_id)
        self.job = {"id": job_id, "kind": kind, "phase": "queued"}
        self.idle_since = None
        self.since = now
        return True

    def running(self, job_id, now):
        if not self.is_job(job_id, "queued") or self.since + UPLOAD_TIMEOUT <= now:
            return False
        self.job["phase"] = "running"
        self.since = now
        return True

    def is_job(self, job_id, phase):
        return self.job is not None and self.job["id"] == job_id and self.job["phase"] == phase

    def output(self, job_id, now):
        if not self.is_job(job_id, "running"):
            return False
        self.job["phase"] = "output"
        self.since = now
        return True

    def finish(self, now, *, failed=False):
        if failed:
            self.job["phase"] = "failed"
        else:
            self.job["phase"] = "saved"
        self.idle_since = now

    def tick(self, now):
        # A live renderer is bounded by its own deadline and is not idle.
        if self.idle_since is None:
            phase = self.job["phase"]
            expired = phase == "queued" and self.since + UPLOAD_TIMEOUT <= now
            expired = expired or (phase == "output" and not self.readers and self.since + OUTPUT_TIMEOUT <= now)
            if expired:
                self.finish(now, failed=True)
                return "reclaim"
            return None
        if self.stop_requested or self.idle_since + IDLE <= now:
            self.shutdown = True
            return "terminate"
        return None
