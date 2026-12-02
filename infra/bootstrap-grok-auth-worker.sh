#!/usr/bin/env bash
set -euo pipefail

if [[ -f infra/project.env ]]; then
  # shellcheck disable=SC1091
  source infra/project.env
fi

: "${PROJECT_ID:?Set PROJECT_ID or create infra/project.env}"

GROK_AUTH_SERVICE_ACCOUNT_NAME="${GROK_AUTH_SERVICE_ACCOUNT_NAME:-erik-grok-auth}"
GROK_AUTH_SERVICE_ACCOUNT="${GROK_AUTH_SERVICE_ACCOUNT_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
FIRESTORE_DATABASE_ID="${FIRESTORE_DATABASE_ID:-odorik}"

for value in "$PROJECT_ID" "$GROK_AUTH_SERVICE_ACCOUNT_NAME" "$FIRESTORE_DATABASE_ID"; do
  if [[ ! "$value" =~ ^[a-z0-9][a-z0-9.-]*$ ]]; then
    echo "Unsafe bootstrap identifier: $value" >&2
    exit 1
  fi
done

gcloud services enable \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  iam.googleapis.com \
  run.googleapis.com \
  secretmanager.googleapis.com \
  firestore.googleapis.com \
  --project="$PROJECT_ID"

if ! gcloud iam service-accounts describe "$GROK_AUTH_SERVICE_ACCOUNT" \
  --project="$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$GROK_AUTH_SERVICE_ACCOUNT_NAME" \
    --display-name="Agent Erik Grok subscription authorizer" \
    --description="Runs xAI device OAuth and stores each company's encrypted Grok credential" \
    --project="$PROJECT_ID"
fi

# The Grok subscription credential is client data: it is stored encrypted on
# companies/{companyId}/connections/grok_subscription. The worker therefore
# needs the encryption key and read/write access to the odorik database.
gcloud secrets add-iam-policy-binding CONNECTOR_CREDENTIAL_KEY \
  --member="serviceAccount:$GROK_AUTH_SERVICE_ACCOUNT" \
  --role=roles/secretmanager.secretAccessor \
  --project="$PROJECT_ID" >/dev/null

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$GROK_AUTH_SERVICE_ACCOUNT" \
  --role=roles/datastore.user \
  --condition="expression=resource.name == 'projects/$PROJECT_ID/databases/$FIRESTORE_DATABASE_ID',title=odorik-database-only" \
  >/dev/null

echo "Grok auth worker bootstrap complete."
echo "GROK_AUTH_SERVICE_ACCOUNT=$GROK_AUTH_SERVICE_ACCOUNT"
echo "ACCESS=CONNECTOR_CREDENTIAL_KEY (secretAccessor), Firestore $FIRESTORE_DATABASE_ID (datastore.user)"
