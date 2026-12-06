#!/usr/bin/env python3
"""The changed-file preflight entry point; all app work runs in verified cgroups."""
from __future__ import annotations

import argparse
import errno
import json
import os
from pathlib import Path
import posixpath
import re
import shutil
import socket
import subprocess
import sys
import tempfile

MIB = 1024 * 1024
SOURCE = (".js", ".jsx", ".cjs", ".mjs", ".ts", ".tsx", ".cts", ".mts")
UNIT = re.compile(r"\.test\.tsx?$")
SPECIFIER = re.compile(
    r"""(?:\b(?:from|import)\s*|\b(?:import|require|vi\.(?:mock|doMock|unmock|importActual))\s*\(\s*)["']([^"']+)["']"""
)
# Leave plenty of memory to the desktop, and do not borrow from swap.
CAPS = {"plan": 256, "lint": 768, "types": 1536, "unit": 1024}
TIMEOUT = 120
HEADROOM = 3072
MAX_FILES = 64
MAX_TESTS = 12


def git(root: Path, *args: str) -> bytes:
    return subprocess.check_output(["git", *args], cwd=root, timeout=15)


def pathset(data: bytes) -> set[str]:
    return {os.fsdecode(entry) for entry in data.split(b"\0") if entry}


def unit(path: str) -> bool:
    return (
        bool(UNIT.search(path))
        and not re.search(r"\.(?:integration|int|e2e)\.test\.", path)
        and (path.startswith(("apps/web/src/", "scripts/"))
             or (path.startswith("packages/") and "/src/" in path))
    )


def workspace(path: str) -> str:
    if path.startswith("apps/web/"):
        return "apps/web"
    if path.startswith("packages/") and len(path.split("/")) > 2:
        return "/".join(path.split("/")[:2])
    return "."


def package_entrypoints(root: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    for path in sorted((root / "packages").glob("*/package.json")):
        data = json.loads(path.read_text())
        for key, target in data.get("exports", {}).items():
            if isinstance(target, dict):
                target = target.get("types") or target.get("default")
            if isinstance(target, str) and target.startswith("./"):
                name = data["name"] + ("" if key == "." else key[1:])
                result[name] = (path.parent / target).relative_to(root).as_posix()
    return result


def imported_paths(path: str, content: str, inventory: set[str], exports: dict[str, str]) -> set[str]:
    matches = set()
    for specifier in SPECIFIER.findall(content):
        if specifier.startswith("."):
            base = posixpath.normpath(posixpath.join(posixpath.dirname(path), specifier))
        elif specifier.startswith("@/"):
            base = "apps/web/src/" + specifier[2:]
        else:
            base = exports.get(specifier)
        if not base:
            continue
        # TypeScript supports a .js spelling for a .ts source.
        stem, ext = posixpath.splitext(base)
        if ext in SOURCE:
            candidates = (base, *(stem + suffix for suffix in SOURCE))
        else:
            candidates = (base, *(base + suffix for suffix in SOURCE),
                          *(base + "/index" + suffix for suffix in SOURCE))
        match = next((candidate for candidate in candidates if candidate in inventory), None)
        if match:
            matches.add(match)
    return matches


def broad_path(path: str) -> bool:
    name = path.rsplit("/", 1)[-1]
    return (
        name in {"package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "next-env.d.ts"}
        or name.startswith(("tsconfig", "vitest.config", "eslint."))
        or path.startswith(".github/workflows/")
    )


def make_plan(root: Path) -> dict:
    base = git(root, "merge-base", "HEAD", "origin/main").decode().strip()
    changed = pathset(git(root, "diff", "--name-only", "--no-renames", "-z", base, "--"))
    untracked = pathset(git(root, "ls-files", "--others", "--exclude-standard", "-z"))
    changed.update(untracked)
    inventory = pathset(git(root, "ls-files", "-z")) | untracked | changed

    # Keep deleted files addressable for reverse imports, but never lint them.
    code = {path for path in inventory if path.endswith(SOURCE)
            and not path.startswith((".agents/", ".codex/"))}
    existing = {path for path in code if (root / path).is_file() and not (root / path).is_symlink()}
    lint = sorted(changed & existing)
    changes = changed & code
    owners = {workspace(path) for path in changes}
    tests = sorted(path for path in lint if unit(path))
    broad = sorted(path for path in changed if broad_path(path))
    if changes and not broad:
        exports = package_entrypoints(root)
        callers = set()
        tests_with_imports = {}
        for path in sorted(existing):
            body = root / path
            if body.stat().st_size > 2 * MIB:
                # Cannot determine the affected scope from oversized source.
                broad.append(path)
                break
            deps = imported_paths(path, body.read_text(encoding="utf-8", errors="replace"), code, exports)
            if unit(path):
                tests_with_imports[path] = deps
            if deps & changes:
                callers.add(path)
                owners.add(workspace(path))
        tests = sorted(set(tests) | {
            path for path, deps in tests_with_imports.items() if deps & (changes | callers)
        })

    return {
        "lint": lint, "owners": sorted(owners), "tests": tests,
        "broad": broad, "changed": len(changed),
    }


def cgroup() -> Path:
    line = next(line for line in Path("/proc/self/cgroup").read_text().splitlines()
                if line.startswith("0::"))
    return Path("/sys/fs/cgroup") / line[3:].lstrip("/")


def check_caps(group: Path, cap: int) -> None:
    if (group / "memory.max").read_text().strip() != str(cap * MIB):
        raise RuntimeError("the stage has no verified hard memory ceiling")
    if (group / "memory.swap.max").read_text().strip() != "0":
        raise RuntimeError("swap is not disabled for the stage")
    for family in (socket.AF_INET, socket.AF_INET6):
        try:
            with socket.socket(family):
                pass
        except OSError as exc:
            if exc.errno not in {errno.EAFNOSUPPORT, errno.EPERM, errno.EACCES, errno.EPROTONOSUPPORT}:
                raise
        else:
            raise RuntimeError("the stage can open network sockets")


def worker(args: list[str]) -> int:
    name, receipt, root, *command = args
    result = {"status": "UNAVAILABLE", "detail": "stage did not complete", "peak": None}
    group = None
    try:
        group = cgroup()
        check_caps(group, CAPS[name])
        if name == "plan":
            result["plan"] = make_plan(Path(root))
            result.update(status="PASS", detail="")
        else:
            # Do not inherit app/provider secrets, CI flags or Node injection flags.
            env = {key: os.environ[key] for key in ("HOME", "PATH", "LANG", "LC_ALL", "TERM")
                   if key in os.environ}
            env.update(AI_FAKE="1", DOTENV_CONFIG_PATH="/dev/null")
            rc = subprocess.run(command, cwd=root, env=env, check=False, timeout=TIMEOUT - 5).returncode
            result.update(status="PASS" if rc == 0 else "FAIL", detail=f"exit {rc}" if rc else "")
    except (RuntimeError, OSError, ValueError, StopIteration, subprocess.SubprocessError) as exc:
        result["detail"] = str(exc)
    if group is not None:
        try:
            result["peak"] = round(int((group / "memory.peak").read_text()) / MIB, 1)
            events = dict(line.split() for line in (group / "memory.events").read_text().splitlines())
            if int(events.get("oom", "0")) or int(events.get("oom_kill", "0")):
                result.update(status="UNAVAILABLE", detail="hit the stage memory ceiling")
        except (OSError, ValueError):
            result.update(status="UNAVAILABLE", detail="could not read stage memory evidence")
    Path(receipt).write_text(json.dumps(result))
    return 0


def run_stage(runtime: Path, name: str, label: str, root: Path, *command: str) -> dict:
    available = next(line for line in Path("/proc/meminfo").read_text().splitlines()
                     if line.startswith("MemAvailable:"))
    if int(available.split()[1]) * 1024 < (HEADROOM + CAPS[name]) * MIB:
        return report(label, status="UNAVAILABLE", detail="insufficient desktop memory headroom")
    with tempfile.TemporaryDirectory(prefix="vesper-preflight-", dir=runtime) as directory:
        receipt = Path(directory) / "result.json"
        env = {**os.environ, "XDG_RUNTIME_DIR": str(runtime)}
        invocation = [
            "systemd-run", "--user", "--quiet", "--wait", "--pipe", "--collect",
            "--unit=vesper-scoped-preflight",
            "-p", f"MemoryMax={CAPS[name]}M", "-p", "MemorySwapMax=0",
            "-p", f"RuntimeMaxSec={TIMEOUT}s", "-p", "TimeoutStopSec=5s",
            "-p", "KillMode=control-group", "-p", "RestrictAddressFamilies=AF_UNIX",
            "-p", "CPUQuota=100%", "-p", "TasksMax=32",
            sys.executable, "-I", str(Path(__file__).resolve()), "--worker",
            name, str(receipt), str(root), *command,
        ]
        try:
            subprocess.run(invocation, stdin=subprocess.DEVNULL, env=env, check=True,
                           timeout=TIMEOUT + 10)
            return report(label, **json.loads(receipt.read_text()))
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            return report(label, status="UNAVAILABLE", detail=f"no bounded-stage receipt ({exc})")


def report(label: str, *, status: str, detail: str, peak: float | None = None, **data) -> dict:
    print(f"{status:11} {label}" + (f" | peak {peak} MiB" if peak is not None else "")
          + (f" | {detail}" if detail else ""), flush=True)
    return {"status": status, **data}


def unit_arguments(owner: str, paths: list[str]) -> tuple[str, ...]:
    project = ("--project=app",) if owner == "." else ()
    # Vitest preserves args after "--" separately; they are not file filters.
    # Prefix each path instead so no filename can be mistaken for a flag.
    filters = (f"./{Path(path).relative_to(owner).as_posix()}" for path in paths)
    return ("run", *project, "--maxWorkers=1", "--no-file-parallelism", *filters)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", action="store_true", help="print selections without running app checks")
    options = parser.parse_args()
    root = Path(__file__).resolve().parents[4]
    if not sys.platform.startswith("linux"):
        report("preflight", status="UNAVAILABLE", detail="requires Linux")
        return 2
    import fcntl

    runtime = Path(f"/run/user/{os.getuid()}")
    if not (runtime / "bus").is_socket() or not shutil.which("systemd-run"):
        report("preflight", status="UNAVAILABLE", detail="requires a Linux systemd user session and cgroup v2")
        return 2
    try:
        with (runtime / "vesper-scoped-preflight.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return run(root, runtime, options.plan)
    except (OSError, StopIteration, ValueError) as exc:
        report("preflight", status="UNAVAILABLE", detail=f"could not safely start ({exc})")
        return 2


def run(root: Path, runtime: Path, plan_only: bool) -> int:
    planned = run_stage(runtime, "plan", "changed files", root)
    if planned["status"] != "PASS":
        return 2
    plan = planned["plan"]
    if plan_only:
        print(json.dumps(plan, indent=2))
        return 0

    node = shutil.which("node")
    if node is None:
        report("preflight", status="UNAVAILABLE", detail="Node is not installed")
        return 2

    def check(stage: str, label: str, cwd: Path, entrypoint: str, *arguments: str) -> str:
        executable = root / "node_modules" / entrypoint
        if not executable.is_file():
            return report(label, status="UNAVAILABLE", detail="install this checkout's dependencies first")["status"]
        return run_stage(runtime, stage, label, cwd, node, str(executable), *arguments)["status"]

    state = []
    if plan["lint"] and len(plan["lint"]) <= MAX_FILES:
        state.append(check("lint", "changed-source lint", root, "eslint/bin/eslint.js",
                           "--config", "eslint.preflight.config.mjs", "--no-warn-ignored",
                           "--max-warnings", "0", "--", *plan["lint"]))
    elif plan["lint"]:
        state.append(report("changed-source lint", status="UNAVAILABLE",
                            detail=f"over the {MAX_FILES}-file limit")["status"])
    else:
        report("changed-source lint", status="NO WORK", detail="no changed source files")

    if plan["broad"] or len(plan["lint"]) > MAX_FILES:
        state.append(report("types and unit tests", status="UNAVAILABLE",
                            detail="broad changes need CI rather than an incomplete local scope")["status"])
    else:
        for owner in plan["owners"]:
            config = root / owner / "tsconfig.json"
            if not config.is_file():
                state.append(report(f"types {owner}", status="UNAVAILABLE", detail="no owning tsconfig")["status"])
                continue
            state.append(check("types", f"types {owner}", root / owner, "typescript/bin/tsc",
                               "--project", "tsconfig.json", "--noEmit", "--incremental", "false"))
        if len(plan["tests"]) > MAX_TESTS:
            state.append(report("focused unit tests", status="UNAVAILABLE",
                                detail=f"over the {MAX_TESTS}-file limit")["status"])
        elif not plan["tests"]:
            report("focused unit tests", status="NO WORK", detail="no matching unit files")
        else:
            package_dirs = {workspace(path) for path in plan["tests"] if path.startswith("packages/")}
            for owner in sorted(package_dirs | {"."}):
                paths = [path for path in plan["tests"]
                         if (workspace(path) if path.startswith("packages/") else ".") == owner]
                if not paths:
                    continue
                state.append(check("unit", f"unit {owner}", root / owner, "vitest/vitest.mjs",
                                   *unit_arguments(owner, paths)))

    if "FAIL" in state:
        return 1
    return 2 if "UNAVAILABLE" in state else 0


if __name__ == "__main__":
    if sys.argv[1:2] == ["--worker"]:
        sys.exit(worker(sys.argv[2:]))
    sys.exit(main())
