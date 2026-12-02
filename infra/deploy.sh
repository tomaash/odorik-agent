#!/usr/bin/env bash
set -euo pipefail

source infra/project.env

TRANSCRIPTION_PROVIDER="${TRANSCRIPTION_PROVIDER:-gemini}"
GEMINI_TRANSCRIPTION_MODEL="${GEMINI_TRANSCRIPTION_MODEL:-gemini-3.5-transcribe}"
if [[ "$TRANSCRIPTION_PROVIDER" != "gemini" && "$TRANSCRIPTION_PROVIDER" != "deepgram" ]]; then
  echo "TRANSCRIPTION_PROVIDER must be gemini or deepgram." >&2
  exit 1
fi

# Developer secrets (GEMINI_API_KEY, DEEPGRAM_API_KEY, DASHBOARD_TOKEN, ...) live in
# the one JSON secret APP_SECRETS, managed with infra/app-secrets.py. This script
# only reads it: it never writes secret values. Odorik upload credentials are
# client data, encrypted per connection in Firestore.
if ! gcloud secrets describe APP_SECRETS --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "APP_SECRETS does not exist. Create it with 'python3 infra/app-secrets.py bootstrap' first." >&2
  exit 1
fi
if ! gcloud secrets describe CONNECTOR_CREDENTIAL_KEY --project="$PROJECT_ID" >/dev/null 2>&1; then
  echo "CONNECTOR_CREDENTIAL_KEY does not exist; odorik-ingest cannot verify uploads without it." >&2
  exit 1
fi

IMAGE="$REGION-docker.pkg.dev/$PROJECT_ID/$ARTIFACT_REPOSITORY/app:$(date -u +%Y%m%d%H%M%S)"

for account in odorik-api odorik-processor; do
  gcloud secrets add-iam-policy-binding APP_SECRETS \
    --member="serviceAccount:$account@$PROJECT_ID.iam.gserviceaccount.com" \
    --role=roles/secretmanager.secretAccessor \
    --project="$PROJECT_ID" >/dev/null
done
gcloud secrets add-iam-policy-binding CONNECTOR_CREDENTIAL_KEY \
  --member="serviceAccount:odorik-ingest@$PROJECT_ID.iam.gserviceaccount.com" \
  --role=roles/secretmanager.secretAccessor \
  --project="$PROJECT_ID" >/dev/null

gcloud builds submit --tag="$IMAGE" --project="$PROJECT_ID"

COMMON_ENV="PROJECT_ID=$PROJECT_ID,FIRESTORE_DATABASE_ID=$FIRESTORE_DATABASE_ID,GEMINI_MODEL=gemini-3.5-flash-lite"
PROCESSOR_ENV="$COMMON_ENV,TRANSCRIPTION_PROVIDER=$TRANSCRIPTION_PROVIDER,GEMINI_TRANSCRIPTION_MODEL=$GEMINI_TRANSCRIPTION_MODEL"

gcloud run deploy odorik-api \
  --image="$IMAGE" \
  --command=node \
  --args=dist/api.js \
  --region="$REGION" \
  --service-account="odorik-api@$PROJECT_ID.iam.gserviceaccount.com" \
  --set-env-vars="$COMMON_ENV" \
  --set-secrets="APP_SECRETS=APP_SECRETS:latest" \
  --allow-unauthenticated \
  --min=0 \
  --max=3 \
  --memory=512Mi \
  --project="$PROJECT_ID"

gcloud run deploy odorik-ingest \
  --image="$IMAGE" \
  --command=node \
  --args=dist/ingest.js \
  --region="$REGION" \
  --service-account="odorik-ingest@$PROJECT_ID.iam.gserviceaccount.com" \
  --set-env-vars="$COMMON_ENV,RECORDINGS_BUCKET=$RECORDINGS_BUCKET" \
  --set-secrets="CONNECTOR_CREDENTIAL_KEY=CONNECTOR_CREDENTIAL_KEY:latest" \
  --allow-unauthenticated \
  --min=0 \
  --max=3 \
  --memory=512Mi \
  --timeout=120 \
  --project="$PROJECT_ID"

gcloud run deploy odorik-processor \
  --image="$IMAGE" \
  --command=node \
  --args=dist/processor.js \
  --region="$REGION" \
  --service-account="odorik-processor@$PROJECT_ID.iam.gserviceaccount.com" \
  --set-env-vars="$PROCESSOR_ENV" \
  --set-secrets="APP_SECRETS=APP_SECRETS:latest" \
  --no-allow-unauthenticated \
  --min=0 \
  --max=3 \
  --memory=1Gi \
  --timeout=300 \
  --project="$PROJECT_ID"

PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
EVENTARC_SA="odorik-eventarc@$PROJECT_ID.iam.gserviceaccount.com"
if ! gcloud iam service-accounts describe "$EVENTARC_SA" --project="$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam service-accounts create odorik-eventarc \
    --display-name="Odorik Eventarc invoker" \
    --project="$PROJECT_ID"
fi
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$EVENTARC_SA" \
  --role=roles/eventarc.eventReceiver \
  --condition=None >/dev/null
gcloud run services add-iam-policy-binding odorik-processor \
  --region="$REGION" \
  --member="serviceAccount:$EVENTARC_SA" \
  --role=roles/run.invoker \
  --project="$PROJECT_ID" >/dev/null
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:service-$PROJECT_NUMBER@gcp-sa-pubsub.iam.gserviceaccount.com" \
  --role=roles/iam.serviceAccountTokenCreator \
  --condition=None >/dev/null
STORAGE_SA="$(gcloud storage service-agent --project="$PROJECT_ID")"
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$STORAGE_SA" \
  --role=roles/pubsub.publisher \
  --condition=None >/dev/null

if ! gcloud eventarc triggers describe recording-finalized --location="$REGION" --project="$PROJECT_ID" >/dev/null 2>&1; then
  gcloud eventarc triggers create recording-finalized \
    --location="$REGION" \
    --destination-run-service=odorik-processor \
    --destination-run-region="$REGION" \
    --destination-run-path=/events/storage \
    --event-filters="type=google.cloud.storage.object.v1.finalized" \
    --event-filters="bucket=$RECORDINGS_BUCKET" \
    --service-account="$EVENTARC_SA" \
    --project="$PROJECT_ID"
fi

API_URL="$(gcloud run services describe odorik-api --region="$REGION" --project="$PROJECT_ID" --format='value(status.url)')"
INGEST_URL="$(gcloud run services describe odorik-ingest --region="$REGION" --project="$PROJECT_ID" --format='value(status.url)')"

echo "API_URL=$API_URL"
echo "INGEST_URL=$INGEST_URL"
echo "IMAGE=$IMAGE"
