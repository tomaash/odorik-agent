#!/usr/bin/env bash
set -euo pipefail

if [[ -f infra/project.env ]]; then
  # shellcheck disable=SC1091
  source infra/project.env
fi

: "${PROJECT_ID:?Set PROJECT_ID or create infra/project.env}"

CONTROL_PLANE_SERVICE_ACCOUNT="${CONTROL_PLANE_SERVICE_ACCOUNT:-odorik-crm@${PROJECT_ID}.iam.gserviceaccount.com}"
ROTATE_GITHUB_WEBHOOK_SECRET="${ROTATE_GITHUB_WEBHOOK_SECRET:-0}"

# The webhook secret is one key of the APP_SECRETS bundle (docs/SECRETS_AUDIT.md).
if [[ "$ROTATE_GITHUB_WEBHOOK_SECRET" == "1" ]]; then
  python3 infra/app-secrets.py set GITHUB_WEBHOOK_SECRET --generate-hex 32
  echo "Rotated APP_SECRETS.GITHUB_WEBHOOK_SECRET. Update the GitHub App and redeploy functions now."
else
  echo "Keeping the active APP_SECRETS.GITHUB_WEBHOOK_SECRET."
  echo "Set ROTATE_GITHUB_WEBHOOK_SECRET=1 only when GitHub is updated in the same operation."
fi
python3 infra/app-secrets.py grant "$CONTROL_PLANE_SERVICE_ACCOUNT"

echo "WEBHOOK_URL=https://agent-erik-app.web.app/webhooks/github"
echo "Retrieve the value only for the GitHub App settings:"
echo "gcloud secrets versions access latest --secret=APP_SECRETS --project=$PROJECT_ID | python3 -c 'import json,sys; print(json.load(sys.stdin)[\"GITHUB_WEBHOOK_SECRET\"])'"
