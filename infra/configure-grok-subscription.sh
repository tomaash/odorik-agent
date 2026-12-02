#!/usr/bin/env bash
set -euo pipefail

if [[ -f infra/project.env ]]; then
  # shellcheck disable=SC1091
  source infra/project.env
fi

: "${PROJECT_ID:?Set PROJECT_ID or create infra/project.env}"
: "${COMPANY_ID:?Set COMPANY_ID to the company whose Grok subscription this is}"

if ! command -v grok >/dev/null 2>&1; then
  echo "Install the Grok Build CLI before connecting the subscription." >&2
  exit 1
fi

AUTH_TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/erik-grok-auth.XXXXXX")"
cleanup() {
  case "$AUTH_TMP_DIR" in
    "${TMPDIR:-/tmp}"/erik-grok-auth.*) rm -rf -- "$AUTH_TMP_DIR" ;;
    *) echo "Refusing to remove unexpected temporary directory." >&2 ;;
  esac
}
trap cleanup EXIT
chmod 0700 "$AUTH_TMP_DIR"

echo "Break-glass operator login: the normal connection path is Sources → Grok subscription."
echo "Connecting a Grok subscription with device OAuth. No xAI API key is used."
env -u XAI_API_KEY GROK_HOME="$AUTH_TMP_DIR" grok login --device-auth

AUTH_FILE="$AUTH_TMP_DIR/auth.json"
if [[ ! -s "$AUTH_FILE" ]]; then
  echo "Grok login completed without producing auth.json." >&2
  exit 1
fi
chmod 0600 "$AUTH_FILE"

# Store the session as the company's encrypted connection credential (the
# same place the Sources UI writes it). The script never prints the payload.
npm --prefix functions run migrate:grok-subscription-credential -- \
  --company="$COMPANY_ID" --from-file="$AUTH_FILE" --activate --write

echo "Grok subscription session stored on companies/$COMPANY_ID/connections/grok_subscription."
echo "Use Sources → Grok subscription for future reconnects."
