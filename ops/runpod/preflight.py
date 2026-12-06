"""Check a private Runpod pilot's Fly secret import bundle offline."""

import argparse
import re
import sys

MAX_BUNDLE = 16 * 1024
APP = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
GHCR_PATH_PART = r"[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*"
GHCR_IMAGE = re.compile(rf"ghcr\.io/(?:{GHCR_PATH_PART}/)+{GHCR_PATH_PART}@sha256:[a-f0-9]{{64}}")
ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
GPU = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9 ._()-]{0,126}[A-Za-z0-9._()-])?")
API_KEY = re.compile(r"[A-Za-z0-9._~+/=-]{16,512}")
SIGNING_SECRET = re.compile(r"[A-Za-z0-9._~+/=-]{32,512}")
CONTROL_KEY = "VESPER_RUNPOD_API_KEY"
WORKER_SECRET = "VESPER_RUNPOD_WORKER_SECRET"


class InvalidBundle(ValueError):
    """Carries fixed messages or allowlisted key names only."""


class PrivateArgumentParser(argparse.ArgumentParser):
    def error(self, _message):
        # argparse's default diagnostic can include arbitrary supplied values.
        self.exit(2, "Runpod wiring preflight: invalid arguments; see --help.\n")


def expected_values(args):
    if not APP.fullmatch(args.app) or not APP.fullmatch(args.expected_app) or args.app != args.expected_app:
        raise InvalidBundle("the Fly target must match the approved application name")
    if not GHCR_IMAGE.fullmatch(args.expected_image):
        raise InvalidBundle("the approved image must be a GHCR reference pinned by SHA-256 digest")
    if not GPU.fullmatch(args.expected_gpu):
        raise InvalidBundle("the approved GPU must be an exact catalog name")

    identifiers = {
        "VESPER_RUNPOD_REGISTRY_ID": args.expected_registry,
        "VESPER_RUNPOD_GLOBAL_VOLUME_ID": args.expected_global_volume,
        "VESPER_RUNPOD_OWNER_ID": args.expected_owner,
        "VESPER_RUNPOD_WATCHDOG_SECRET_NAME": args.expected_watchdog,
    }
    for name, value in identifiers.items():
        if not ID.fullmatch(value):
            raise InvalidBundle(f"{name}: invalid approved identifier")

    return {
        **identifiers,
        "VESPER_RUNPOD_ENABLED": "true",
        ("VESPER_RUNPOD_SESSION_IMAGE" if args.session_worker else "VESPER_RUNPOD_IMAGE"): args.expected_image,
        "VESPER_RUNPOD_GPU": args.expected_gpu,
        "VESPER_RUNPOD_CALLBACK_URL": f"https://{args.expected_app}.fly.dev/api/runpod-worker/complete",
    }


def validate(source, expected):
    try:
        raw = source.read(MAX_BUNDLE + 1)
        if len(raw) > MAX_BUNDLE:
            raise InvalidBundle("bundle exceeds the size limit")
        bundle = raw.decode("ascii")
    except (OSError, UnicodeError):
        raise InvalidBundle("bundle must be readable ASCII on stdin") from None

    allowed = {*expected, CONTROL_KEY, WORKER_SECRET}
    values = {}
    for line in bundle.split("\n"):
        if not line:
            continue
        key, separator, value = line.partition("=")
        if not separator or key not in allowed:
            raise InvalidBundle("bundle contains an unexpected setting or malformed line")
        if key in values:
            raise InvalidBundle(f"{key}: duplicate setting")
        values[key] = value

    for key, expected_value in expected.items():
        if values.get(key) != expected_value:
            raise InvalidBundle(f"{key}: missing or does not match the approved value")
    for key, pattern in ((CONTROL_KEY, API_KEY), (WORKER_SECRET, SIGNING_SECRET)):
        if not pattern.fullmatch(values.get(key, "")):
            raise InvalidBundle(f"{key}: missing or invalid credential format")
    if values[CONTROL_KEY] == values[WORKER_SECRET]:
        raise InvalidBundle("the control key and worker signing secret must be different")


def main():
    parser = PrivateArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--app", required=True, help="Fly app selected for the operation")
    parser.add_argument("--expected-app", required=True, help="Approved Fly app")
    parser.add_argument("--session-worker", action="store_true", help="Require the warm-session image setting instead of the old pilot setting")
    parser.add_argument("--expected-image", required=True, help="Approved GHCR reference, pinned by digest")
    parser.add_argument("--expected-registry", required=True, help="Approved Runpod registry credential ID (not the token)")
    parser.add_argument("--expected-global-volume", required=True, help="Approved Runpod Global Volume ID")
    parser.add_argument("--expected-owner", required=True, help="Approved Vesper owner user ID")
    parser.add_argument("--expected-watchdog", required=True, help="Approved Runpod watchdog secret name (not its value)")
    parser.add_argument("--expected-gpu", required=True, help="Approved GPU catalog name")
    args = parser.parse_args()
    try:
        validate(sys.stdin.buffer, expected_values(args))
    except InvalidBundle as error:
        print(f"Runpod wiring preflight: {error}.", file=sys.stderr)
        return 1
    print("Runpod wiring preflight: offline configuration checks passed. No provider was contacted.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
