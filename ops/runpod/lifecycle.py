"""Single-slot session lifecycle. Caller serializes every transition under a lock."""

IDLE = 15 * 60
UPLOAD_TIMEOUT = 90
RENDER_TIMEOUT = 45 * 60
OUTPUT_TIMEOUT = 10 * 60
OUTPUT_READER_GRACE = 120
DRAIN_TIMEOUT = UPLOAD_TIMEOUT + RENDER_TIMEOUT + OUTPUT_TIMEOUT + OUTPUT_READER_GRACE + 120
IDLE_CHOICES = (5, 15, 30, None)
SESSION_CHOICES = (60, 120)


class Lifecycle:
    def __init__(self, profile, admission_deadline, idle_minutes):
        self.profile = profile
        self.admission_deadline = admission_deadline
        self.idle_minutes = idle_minutes
        self.idle_since = None
        self.stage = "checking_models"
        self.ready_at = None
        self.cached_possible = False
        self.stop_requested = False
        self.shutdown = False
        self.job = None
        self.since = None
        self.seen = set()
        self.readers = 0

    def ready(self, now):
        self.ready_at = now
        self.stage = "ready"
        self.idle_since = now

    def idle_deadline(self):
        if self.idle_since is None or self.idle_minutes is None:
            return None
        return self.idle_since + self.idle_minutes * 60

    def close_if_due(self, now):
        idle_deadline = self.idle_deadline()
        if now >= self.admission_deadline or (idle_deadline is not None and now >= idle_deadline):
            self.stop_requested = True

    def change_idle(self, minutes, now):
        self.close_if_due(now)
        if self.stop_requested or self.shutdown:
            return False
        self.idle_minutes = minutes
        self.close_if_due(now)
        return True

    def status(self, now):
        self.close_if_due(now)
        if self.stop_requested or self.shutdown:
            phase = "stopping"
        elif self.ready_at is None:
            phase = "starting"
        else:
            phase = "ready" if self.idle_since is not None else "busy"
        return {"phase": phase, "job": self.job.copy() if self.job else None}

    def reserve(self, job_id, kind, now):
        self.close_if_due(now)
        if (self.stop_requested or self.shutdown or self.idle_since is None
                or kind != self.profile or job_id in self.seen):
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

    def output(self, job_id, now, metrics):
        if not self.is_job(job_id, "running"):
            return False
        self.job.update(phase="output", metrics=metrics)
        self.cached_possible = True
        self.since = now
        return True

    def finish(self, now, *, failed=False):
        self.job["phase"] = "failed" if failed else "saved"
        self.idle_since = now

    def tick(self, now):
        self.close_if_due(now)
        if self.idle_since is None and self.job is not None:
            phase = self.job["phase"]
            expired = phase == "queued" and self.since + UPLOAD_TIMEOUT <= now
            expired = expired or (phase == "output" and not self.readers and self.since + OUTPUT_TIMEOUT <= now)
            if expired:
                self.finish(now, failed=True)
                return "reclaim"
            return None
        if self.stop_requested:
            self.shutdown = True
            return "terminate"
        return None

    def heartbeat_until(self, now):
        # If a render or output reader hangs, even a healthy HTTP process stops
        # renewing this deadline. PID 1 separately caps the entire paid session.
        until = now + 30
        if self.idle_since is None and self.job is not None:
            if self.job["phase"] == "running":
                until = min(until, self.since + RENDER_TIMEOUT + 45)
            elif self.job["phase"] == "output":
                until = min(until, self.since + OUTPUT_TIMEOUT + OUTPUT_READER_GRACE)
        return until


def session_limits(env, wall_now, monotonic_now):
    profile = env["VESPER_SESSION_PROFILE"]
    idle_value = env["VESPER_SESSION_IDLE_MINUTES"]
    idle = None if idle_value == "off" else int(idle_value)
    max_minutes = int(env["VESPER_SESSION_MAX_MINUTES"])
    created_ms = int(env["VESPER_SESSION_CREATED_AT_MS"])
    if (profile not in ("video", "image") or idle not in IDLE_CHOICES or max_minutes not in SESSION_CHOICES
            or not 0 < created_ms <= wall_now * 1000 + 120_000):
        raise ValueError("invalid session limits")
    closes_ms = created_ms + max_minutes * 60_000
    return profile, idle, created_ms, closes_ms, monotonic_now + (closes_ms / 1000 - wall_now)
