# Agent Erik

Internal operating interface for company work: sources → agent conversation →
human approval → allowlisted actions.

**Live app (staging-like prod):** https://app.agenterik.cz · https://agent-erik-app.web.app  
**GCP:** `odorik-tx-260720-c58d` · `europe-west3` · Firestore DB `odorik`

---

## Run locally

**Preferred:** local UI against the live (staging-like) backend. No local secrets,
no Java, no emulators.

UI: **http://127.0.0.1:5173**

### Prerequisites

- **Node.js 22+**
- A Google account that is already a team member (or a live invitation)

### Install

```bash
npm install
npm --prefix functions install
npm --prefix frontend install
```

### Start (local UI → prod backend)

```bash
npm run dev          # alias: npm run dev:prod
```

1. Open http://127.0.0.1:5173
2. Sign in with Google (production Firebase Auth)
3. Work as usual — API and data are the live project

Vite proxies `/api` to `https://agent-erik-app.web.app` (override with
`VITE_API_TARGET` if needed). No `functions/.secret.local` or root `.env` is
required: secrets stay in the deployed Functions.

**Writes are real** (tasks, approvals, invites, connector changes, workflows).
Prod is still closer to shared staging than hardened multi-tenant production,
but treat it as shared live data.

Stop with `Ctrl+C`, or `npm run stop` from another shell.

---

### Optional: full emulators

Use only when you need an isolated Auth/Firestore/API stack (offline work,
destructive experiments, seedable tenancy). Requires **Java 21+**. Features that
call Gemini, Qdrant, connectors, or email also need local secrets.

```bash
npm run dev:emulator
```

1. Open http://127.0.0.1:5173 and sign in (Auth emulator).
2. With emulators still up, grant team access once:

   ```bash
   npm run seed:local
   ```

3. Refresh the app (or “check again” on `/pending`).
4. Stop with `Ctrl+C` or `npm run stop`.

Emulator data: `functions/.emulator-data` (import on start, export on exit).
Ports: Auth `9099`, Firestore `8085`, Functions `5001`, Hosting `5005`,
Emulator UI `4041`, Vite `5173`.

**Optional secrets** for full feature parity — create gitignored
`functions/.secret.local` (one `NAME=value` per line). Developer secrets are
one JSON secret, `APP_SECRETS`, written on a single line; every key must be a
non-empty string (use a placeholder such as `"unused"` for features you do not
exercise — the functions refuse a bundle with a missing key):

```text
APP_SECRETS={"GEMINI_API_KEY":"...","DEEPGRAM_API_KEY":"unused","QDRANT_API_KEY":"...","QDRANT_URL":"https://...","RESEND_API_KEY":"...","GOOGLE_CONNECTOR_CLIENT_SECRET":"...","MICROSOFT_CONNECTOR_CLIENT_SECRET":"...","MICROSOFT_TEAMS_BOT_CLIENT_SECRET":"...","SLACK_CLIENT_SECRET":"...","SLACK_SIGNING_SECRET":"...","GITHUB_APP_PRIVATE_KEY":"-----BEGIN ...","GITHUB_WEBHOOK_SECRET":"...","DASHBOARD_TOKEN":"unused"}
CONNECTOR_CREDENTIAL_KEY=...   # base64 of 32 random bytes
```

Public identifiers are ordinary parameters (`functions/.env.local`):
`GOOGLE_CONNECTOR_CLIENT_ID`, `MICROSOFT_CONNECTOR_CLIENT_ID`,
`MICROSOFT_TEAMS_APP_ID` (Teams install deep links),
`MICROSOFT_TEAMS_BOT_CLIENT_ID`, `MICROSOFT_TEAMS_BOT_TENANT_ID`,
`SLACK_CLIENT_ID`.

In production, `APP_SECRETS` is managed with `infra/app-secrets.py`
(`bootstrap`, `set KEY`, `keys`, `grant`); it never prints values. After
changing it, redeploy functions (Firebase pins the version at deploy time) and
let `infra/prune-secret-versions.sh` destroy the superseded version. Credentials
a client company provides through the app (OAuth tokens, Odorik upload
passwords, the Grok subscription session) are not secrets in Secret Manager:
they are encrypted per connection in Firestore with `CONNECTOR_CREDENTIAL_KEY`.
See [`docs/SECRETS_AUDIT.md`](docs/SECRETS_AUDIT.md), which also holds the
required rollout order for this change (legacy services before functions).

With ADC logged into the project, the emulator may also pull secrets from
Secret Manager. Google connector OAuth on emulators needs
`http://127.0.0.1:5173/oauth/google/callback` registered on the connectors
OAuth client; Vite proxies it into the Functions emulator.

The recording processor uses Gemini 3.5 Transcribe by default. Set
`TRANSCRIPTION_PROVIDER=deepgram` to temporarily restore the legacy Deepgram
Nova-3 path; `GEMINI_TRANSCRIPTION_MODEL` can override the default
`gemini-3.5-transcribe` model independently of the summary model.

For Slack direct conversation and Slack-native proposal decisions, configure the
Slack app's Event Subscriptions request URL as `/webhooks/slack` and its
Interactivity request URL as `/interactions/slack` on the same public origin.
Private proposal cards support approve, reject, and request changes. Approved
effects still execute only through Erik's canonical approval kernel; the first
conversation actions are one internal task and one provider-mailbox draft
(never send).

> **Teams is currently unavailable and cannot be tested in a real Teams
> client.** Microsoft must first resolve Partner Center support request
> `2608180010001212`; publisher enrollment and Teams Store publication must then
> complete. The deployed bot and automated tests do not replace that live-client
> acceptance gate.

For Teams personal conversation, set `MICROSOFT_TEAMS_APP_ID` in the Functions
environment, the bot client ID and tenant ID as parameters, and the bot client
secret in `APP_SECRETS`. Register the
bot messaging endpoint as `https://<app-origin>/webhooks/teams`, then publish or
sideload the production package at
[`teams-app/agent-erik-teams-1.0.0.zip`](teams-app/agent-erik-teams-1.0.0.zip),
or generate another environment's package from
[`teams-app/manifest.template.json`](teams-app/manifest.template.json). Its only
bot scope is `personal`. An administrator enables the separate Microsoft Teams
connection from an existing Microsoft account on Sources; each member then
installs the app, messages it privately, and follows the 15-minute exact-identity
link. Work and school accounts route by tenant; consumer accounts route only
after the linked Teams identity is known because Microsoft's consumer tenant is
shared. Teams Free cannot privately sideload a custom app, so that client needs a
Teams Store publication. Shared chats, teams, channels, and broad message-history
permissions are not used.

| | Prod backend (default) | Emulators |
| --- | --- | --- |
| Command | `npm run dev` / `dev:prod` | `npm run dev:emulator` |
| Local secrets | None | Optional, for Ask/connectors/etc. |
| Auth / data | Live project | Local emulators |
| Side effects | Real shared data | Local only (+ external APIs if secreted) |

Scripts force `VITE_USE_FIREBASE_EMULATORS` so a leftover `frontend/.env.local`
cannot point the UI at the wrong backend.

---

## Stack

| Layer | Tech |
| --- | --- |
| App UI | Vue 3, TypeScript, Pinia, PrimeVue, Tailwind, Vite |
| Auth | Firebase Auth (Google sign-in) |
| API | tRPC on Firebase Functions (Gen 2, Node 22) |
| Data | Firestore Enterprise (named DB `odorik`) |
| Search | Qdrant + Gemini embeddings |
| Models | Gemini (factual agent / embeddings), Deepgram (transcription) |
| Connectors | Odorik, Google Workspace, Slack, GitHub App, Grok subscription OAuth |
| Coding loop | Cloud Run Jobs: `coding-dispatcher`, `coding-runner`, `grok-auth-worker` |
| Ingest | Cloud Run services in `src/` (Odorik upload → storage → transcript) |
| Marketing site | Nuxt 4 static site in `web/` |
| Hosting / CI | Firebase Hosting + Functions; deploy on `main` via GitHub Actions |

### Repository map

| Path | Role |
| --- | --- |
| `frontend/` | Signed-in Vue app |
| `functions/` | Auth context, tRPC API, connectors, agent, workflows |
| `functions/shared/` | Dependency-free workflow schema (browser + Node) |
| `src/`, `infra/` | Recording ingest/transcription Cloud Run stack |
| `coding-dispatcher/`, `coding-runner/`, `grok-auth-worker/` | Isolated coding jobs |
| `web/` | Public marketing site |
| `docs/` | Product, architecture, multi-tenancy, RAG/evals |

---

## Tests

```bash
npm test                              # root recording/ingest
npm --prefix functions/shared test
npm --prefix functions test
npm --prefix frontend test
npm --prefix frontend run typecheck
npm --prefix frontend run build
```

Factual-agent evals (optional, needs Gemini):

```bash
npm --prefix functions run eval
npm --prefix functions run eval:live
```

---

## Agent model resilience

The company agent uses `gemini-3.1-flash-lite` with the existing Gemini Developer
API key and endpoint. Transient HTTP/network failures get at most two retries
with exponential backoff, jitter, and `Retry-After` support, followed by one
`gemini-3.5-flash-lite` fallback attempt. A 100-second budget spans model calls
in each agent instance; individual requests time out after at most 25 seconds.
Repeated failures temporarily bypass that model for at least 30 seconds within
the warm Functions instance. Authentication and invalid-request errors fail immediately.
Retries preserve the current tool evidence and do not re-execute tools.
Agent runs record the final model and model-attempt history; runtime logs contain
model names, outcomes, and latency without prompts or credentials.

## Deploy

Pushes to `main` that touch `frontend/`, `functions/`, or Firebase config deploy
via GitHub Actions. Manual CRM deploy:

```bash
functions/node_modules/.bin/firebase deploy \
  --only functions:crm,firestore:odorik,hosting:frontend,hosting:odorik-tx-260720-c58d \
  --project odorik-tx-260720-c58d
```

Recording ingest/coding jobs: `infra/`. Marketing site: `web/` +
`.github/workflows/deploy-web.yml`.

---

## Access model (short)

- Google sign-in identifies the user; it does **not** by itself grant company data.
- Active members invite verified Google emails (7-day tokens via Resend).
- Every company-scoped tRPC procedure resolves `companyId` from server-side
  membership. The browser never selects a tenant.
- Source (connector) configuration is admin-only. Direct Firestore client
  access is denied by rules.

---

## Notes

- Product/architecture docs: [`docs/`](docs/).
- Project id `odorik-tx-260720-c58d`, database id `odorik`, and
  `odorik-crm@...` are historical infra names. The product is Agent Erik;
  `odorik` is the telephony connector.
- `WORKFLOW_ENGINE_ENABLED=false` disables evaluation of enabled workflow
  programs without turning off the rest of the app.
