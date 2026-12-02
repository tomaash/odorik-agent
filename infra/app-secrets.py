#!/usr/bin/env python3
"""Manage APP_SECRETS, the one JSON secret that holds every developer/platform
secret (docs/SECRETS_AUDIT.md, decision 2026-12-02). Values are only ever held
in memory and piped to gcloud; this script never prints a secret value.

  infra/app-secrets.py keys                      # key names in the latest version
  infra/app-secrets.py bootstrap [--dry-run]     # build from the legacy per-key secrets
  infra/app-secrets.py set KEY < value-file      # change one key (stdin, or --file PATH)
  infra/app-secrets.py set KEY --generate-hex 32 # random value (e.g. a webhook secret)
  infra/app-secrets.py grant SERVICE_ACCOUNT...  # secretAccessor on APP_SECRETS

PROJECT_ID comes from the environment or infra/project.env.

Adding a version does not change deployed Firebase functions: `firebase deploy`
pins the concrete version. Redeploy functions after a change, and let
infra/prune-secret-versions.sh destroy the superseded version once nothing
references it. Never destroy it by hand while a function is pinned to it.
"""

import json
import os
import secrets
import subprocess
import sys
from pathlib import Path

SECRET = "APP_SECRETS"
KEYS = [
    "GEMINI_API_KEY",
    "DEEPGRAM_API_KEY",
    "QDRANT_API_KEY",
    "QDRANT_URL",
    "RESEND_API_KEY",
    "GOOGLE_CONNECTOR_CLIENT_SECRET",
    "MICROSOFT_CONNECTOR_CLIENT_SECRET",
    "MICROSOFT_TEAMS_BOT_CLIENT_SECRET",
    "SLACK_CLIENT_SECRET",
    "SLACK_SIGNING_SECRET",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_WEBHOOK_SECRET",
    "DASHBOARD_TOKEN",
]
# Key in the bundle -> legacy standalone secret it is bootstrapped from.
LEGACY_SOURCE = {key: key for key in KEYS}
LEGACY_SOURCE["DASHBOARD_TOKEN"] = "dashboard-token"


def project_id() -> str:
    value = os.environ.get("PROJECT_ID", "").strip()
    if value:
        return value
    env_file = Path(__file__).with_name("project.env")
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            line = line.strip()
            if line.startswith("PROJECT_ID="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    sys.exit("Set PROJECT_ID or create infra/project.env")


PROJECT = project_id()


def gcloud(args, data=None, check=True):
    result = subprocess.run(
        ["gcloud", *args, f"--project={PROJECT}"],
        input=data,
        capture_output=True,
    )
    if check and result.returncode != 0:
        # stderr is gcloud's own message; it never contains the payload.
        sys.exit(f"gcloud {' '.join(args[:3])} failed: {result.stderr.decode().strip()}")
    return result


def secret_exists(name: str) -> bool:
    return gcloud(["secrets", "describe", name, "--format=value(name)"], check=False).returncode == 0


def access(name: str, version: str = "latest"):
    result = gcloud(["secrets", "versions", "access", version, f"--secret={name}"], check=False)
    return result.stdout.decode("utf-8") if result.returncode == 0 else None


def current_bundle() -> dict:
    raw = access(SECRET)
    if raw is None:
        return {}
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        sys.exit(f"{SECRET} latest is not valid JSON")
    if not isinstance(value, dict):
        sys.exit(f"{SECRET} latest is not a JSON object")
    return value


def missing_keys(bundle: dict):
    return [key for key in KEYS if not isinstance(bundle.get(key), str) or not bundle[key].strip()]


def store(bundle: dict) -> None:
    missing = missing_keys(bundle)
    if missing:
        sys.exit(f"Refusing to store {SECRET}: missing or empty keys: {', '.join(missing)}")
    payload = json.dumps({key: bundle[key] for key in KEYS}, separators=(",", ":")).encode()
    previous = access(SECRET)
    if previous is not None and json.loads(previous) == json.loads(payload):
        print(f"{SECRET} unchanged; no new version added.")
        return
    if not secret_exists(SECRET):
        gcloud([
            "secrets", "create", SECRET,
            "--replication-policy=automatic",
            "--labels=bundle=app-secrets",
        ])
        print(f"Created secret {SECRET}.")
    result = gcloud(
        ["secrets", "versions", "add", SECRET, "--data-file=-", "--format=value(name)"],
        data=payload,
    )
    version = result.stdout.decode().strip().rsplit("/", 1)[-1]
    print(f"Added {SECRET} version {version} with keys: {', '.join(KEYS)}")
    print("Redeploy functions and Cloud Run consumers, then run infra/prune-secret-versions.sh.")


def cmd_keys(_args):
    bundle = current_bundle()
    if not bundle:
        print(f"{SECRET} has no accessible version.")
        return
    for key in sorted(bundle):
        marker = "" if key in KEYS else "   (unknown key, ignored by the app)"
        print(f"{key}{marker}")
    missing = missing_keys(bundle)
    if missing:
        print(f"MISSING: {', '.join(missing)}")


def cmd_bootstrap(args):
    dry_run = "--dry-run" in args
    existing = current_bundle()
    bundle = {}
    missing = []
    for key in KEYS:
        if isinstance(existing.get(key), str) and existing[key].strip():
            bundle[key] = existing[key]
            print(f"  {key}: kept from current {SECRET}")
            continue
        source = LEGACY_SOURCE[key]
        value = access(source)
        if value is None or not value.strip():
            missing.append(f"{key} (from {source})")
            print(f"  {key}: MISSING — secret {source} has no accessible enabled version")
            continue
        # Secret payloads written with `echo` carry a trailing newline; a PEM keeps its own.
        bundle[key] = value if key == "GITHUB_APP_PRIVATE_KEY" else value.strip()
        print(f"  {key}: read from {source} ({len(bundle[key])} chars)")
    if missing:
        sys.exit("Cannot build the bundle; set these first: " + ", ".join(missing))
    if dry_run:
        print(f"Dry run: {SECRET} would be written with all {len(KEYS)} keys.")
        return
    store(bundle)


def cmd_set(args):
    if not args or args[0] not in KEYS:
        sys.exit(f"Usage: set KEY [--file PATH | --generate-hex BYTES]; KEY is one of {', '.join(KEYS)}")
    key = args[0]
    if "--file" in args:
        value = Path(args[args.index("--file") + 1]).read_text()
    elif "--generate-hex" in args:
        value = secrets.token_hex(int(args[args.index("--generate-hex") + 1]))
    else:
        if sys.stdin.isatty():
            sys.exit("Pipe the value on stdin, or pass --file PATH / --generate-hex BYTES")
        value = sys.stdin.read()
    if key != "GITHUB_APP_PRIVATE_KEY":
        value = value.strip()
    if not value:
        sys.exit(f"Refusing to store an empty {key}")
    bundle = current_bundle()
    if not bundle:
        sys.exit(f"{SECRET} does not exist yet; run bootstrap first")
    bundle[key] = value
    store(bundle)


def cmd_grant(args):
    if not args:
        sys.exit("Usage: grant SERVICE_ACCOUNT_EMAIL...")
    for account in args:
        gcloud([
            "secrets", "add-iam-policy-binding", SECRET,
            f"--member=serviceAccount:{account}",
            "--role=roles/secretmanager.secretAccessor",
        ])
        print(f"Granted secretAccessor on {SECRET} to {account}")


COMMANDS = {"keys": cmd_keys, "bootstrap": cmd_bootstrap, "set": cmd_set, "grant": cmd_grant}

if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        sys.exit(__doc__)
    COMMANDS[sys.argv[1]](sys.argv[2:])
