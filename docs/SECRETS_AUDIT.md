# Secret Manager audit and consolidation plan

## Current policy (decided 2026-12-02)

This supersedes the per-vendor separation argued in section D below.

**Secret Manager holds only developer/platform secrets.** Anything a client
company provides through the app is client data, not a platform secret: it is
stored encrypted on that company's connection document in Firestore
(`credentialCiphertext`, AES-256-GCM, key `CONNECTOR_CREDENTIAL_KEY`). That
already applied to Google, Microsoft, Slack and Odorik connections; it now also
covers:

- the **Grok subscription session** (formerly the global `grok-subscription-auth`
  secret plus a `grokSubscriptionSecrets/grok-subscription-auth` owner lock that
  tied it to the first company). Each company now connects its own
  subscription; the session lives on
  `companies/{id}/connections/grok_subscription`. The `erik-grok-auth` job reads
  and writes it; the coding runner, which executes untrusted repository code,
  never gets Firestore or the key and instead receives a per-run copy through a
  short-lived signed URL that is deleted once it reports in;
- the **legacy Odorik upload credential** (formerly `odorik-upload-credentials`),
  now an ordinary encrypted credential on the legacy connection with the same
  username/password, so the phone configuration did not change.

**Developer secrets are one JSON secret, `APP_SECRETS`**, with these keys:
`GEMINI_API_KEY`, `DEEPGRAM_API_KEY`, `QDRANT_API_KEY`, `QDRANT_URL`,
`RESEND_API_KEY`, `GOOGLE_CONNECTOR_CLIENT_SECRET`,
`MICROSOFT_CONNECTOR_CLIENT_SECRET`, `MICROSOFT_TEAMS_BOT_CLIENT_SECRET`,
`SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`, `GITHUB_APP_PRIVATE_KEY`,
`GITHUB_WEBHOOK_SECRET`, `DASHBOARD_TOKEN`. Functions read it with
`defineJsonSecret` through `functions/src/app-secrets.ts`, which validates that
every key is a non-empty string and names the missing ones; the legacy Cloud
Run services use `src/app-secrets.ts`, and the coding dispatcher mounts it as a
file. `infra/app-secrets.py` builds, updates and grants it without printing
values.

Why this replaces section D: the parts of this app do not hide secrets from
each other — they are one product, deployed by the same people from the same
repository, and the Functions `api` service already mounted nearly all of them.
Section D's blast-radius argument assumed consumers that should be isolated
from one another; in practice there are none worth the cost of 13 separately
versioned, separately granted and separately pinned secrets. One bundle means
one grant per service account, one version to pin and prune, and one place to
look. The accepted trade-off: every consumer of `APP_SECRETS` can read every
key (including the coding dispatcher), and rotating any one vendor key adds a
version of the whole bundle (followed by a functions redeploy, since Firebase
pins versions).

Two lines are not crossed:

- **`CONNECTOR_CREDENTIAL_KEY` stays its own secret.** It encrypts client data;
  rotating it is a data migration (re-encrypt every ciphertext), not a value
  swap, and it must never be pruned. The v2 credential envelope records a key
  id (`kid`) so a future rotation can tell which ciphertexts still use the old
  key, and binds each ciphertext to its document path (AAD) so it cannot be
  replayed into another company's or connection's document.
- **The coding runner holds no secret.** It runs untrusted code with internet
  egress; it gets only its run's Grok session, by signed URL.

`SLACK_BOT_TOKEN` was dropped: it was unused, since each workspace's bot token
comes from Slack OAuth and is stored encrypted on its connection.

Target state: **two secrets** in this project, `APP_SECRETS` and
`CONNECTOR_CREDENTIAL_KEY`. Superseded versions are destroyed monthly by
`.github/workflows/prune-secrets.yml` (`infra/prune-secret-versions.sh`), which
scans every Cloud Run region in every project of the billing account, keeps
every referenced version and never touches the encryption-key secrets.

### Rollout order (secrets-bundle branch)

The order is forced by who can read what. The old `odorik-ingest` (main's
`src/connectors/credentials.ts`) reads only v1 envelopes, the new functions write
v2 from their first deploy, and the new ingest no longer accepts the global
legacy password. Run migrations from `functions/` with ADC; each one is a dry run
until `-- --write`.

0. **Prerequisites.** `infra/app-secrets.py bootstrap` then `keys` (13 keys, no
   `MISSING`); `infra/app-secrets.py grant` for `odorik-crm@`, `odorik-api@`,
   `odorik-processor@`, `erik-coding-dispatcher@`; apply
   `infra/coding-artifacts-lifecycle.json` to the coding artifact bucket.
1. **Drain.** No coding run in flight and no `erik-grok-auth` execution active
   (`gcloud run jobs executions list --job=erik-grok-auth --region=europe-west1`).
   (Production had no coding runs at review time; runs created before the
   functions deploy could not be dispatched afterwards.) A run started between
   steps 4 and 6 fails its OAuth preflight, so start no coding runs until step 7.
2. **`npm run migrate:odorik-legacy-credential -- --write`.** Copies the same
   username/password onto every `companies/*/connections/odorik-primary`
   document without a ciphertext (two at review time), as a v2 ciphertext. The
   old ingest accepted the global pair for that connection ID in any company, so
   all of them need it. This must precede step 3: the new ingest authenticates the
   legacy route only from that field, so without it legacy uploads get 401. The
   old ingest keeps working, because it checks the global secret first. One
   old reader of that field exists: the "Odorik setup address" admin action in
   the old functions, which cannot read v2 and fails for the legacy connection
   until step 4. Verify: every target prints "wrote and verified" and the
   final totals show `skipped: 0`.
3. **`infra/deploy.sh`** (new `src/`: reads v1 and v2, APP_SECRETS). Verify
   `scripts/smoke-test.sh` → 200 with the same pair, a wrong password → 401,
   dashboard login, a test recording transcribed; `odorik-ingest` mounts only
   `CONNECTOR_CREDENTIAL_KEY`.
4. **Merge** (CI deploys `functions:crm`). From here every reader accepts v2.
   Verify `api` mounts only `APP_SECRETS` and `CONNECTOR_CREDENTIAL_KEY`; smoke
   chat, a connector token refresh, a GitHub webhook redelivery, a Slack event.
5. **Jobs.** First re-run `infra/bootstrap-coding-dispatcher.sh` (APP_SECRETS
   accessor for the dispatcher) and `infra/bootstrap-grok-auth-worker.sh` (key
   accessor + `datastore.user` on the `odorik` database): the deploy scripts
   grant no IAM. Then
   `infra/deploy-grok-auth-worker.sh`, `infra/deploy-coding-dispatcher.sh`,
   `infra/deploy-coding-runner.sh`. After this nothing writes
   `grok-subscription-auth` any more.
6. **Grok migration.** Confirm again that no `erik-grok-auth` execution is
   active. Record `gcloud secrets versions list grok-subscription-auth
   --filter=state=ENABLED` before, run
   `npm run migrate:grok-subscription-credential -- --write`, record it after:
   the version must be unchanged (otherwise an old execution rotated the session
   mid-copy — stop and re-check). Verify "Wrote and verified revision N" and that
   the owner lock was deleted.
7. **Smoke a coding run:** `grokCredential.credentialRevision` on the run, the
   runner starts, `grok-auth.json` is gone from the run's artifact folder after the
   runner's first callback, a draft PR opens.
8. **`npm run migrate:credential-envelopes -- --write`** (all readers are new
   now). Verify `failed: 0`; a second dry run shows `alreadyV2 == scanned`.
9. **After a few stable days:** `DRY_RUN=1 infra/prune-secret-versions.sh` shows
   none of the superseded secrets in use; delete `GEMINI_API_KEY DEEPGRAM_API_KEY
   QDRANT_API_KEY QDRANT_URL RESEND_API_KEY GOOGLE_CONNECTOR_CLIENT_SECRET
   MICROSOFT_CONNECTOR_CLIENT_SECRET MICROSOFT_TEAMS_BOT_CLIENT_SECRET
   SLACK_CLIENT_SECRET SLACK_SIGNING_SECRET GITHUB_APP_PRIVATE_KEY
   GITHUB_WEBHOOK_SECRET dashboard-token odorik-upload-credentials
   grok-subscription-auth`.

---

The rest of this document is the history that led here.


Project `odorik-tx-260720-c58d`, audited 2026-08-02.

**Production update, 2026-09-02:** the remaining consolidation is complete.
Public Google, Microsoft, Teams, and Slack identifiers now use ordinary runtime
parameters; the Odorik upload username/password pair is one JSON secret; and the
eight superseded secrets were deleted after every live consumer was migrated.
Production now has **17 secrets with one active version each**. The detailed
consumer map below is the historical 2026-08-02 audit that motivated the work.

Secret Manager bills roughly **$0.06 per active secret version per month**, where
"active" means anything not `DESTROYED` — disabled versions still cost. Six
versions are free per billing account. Cost therefore tracks the *number of
secrets*, not how often they are read, so consolidation is the lever.

State as of 2026-08-03: **14 secrets, 14 versions** (down from 24 versions
before the 2026-08-02 prune, and 15 before the Gemini duplicate was deleted).
The plan below takes that to **12**.

## Consumer map

Derived from what is actually mounted, across both regions and across Cloud Run
**services and jobs**, including secret *volumes* as well as env vars. A
services-only scan misses the coding pipeline entirely: it runs as on-demand jobs
in `europe-west1` that mount their credentials as files.

| Secret | Consumers | Kind |
|---|---|---|
| `CONNECTOR_CREDENTIAL_KEY` | 7 — api, googleoauthcallback, odorik-ingest, recover{calendar,drive}sourcesyncs, sync{calendar,drive}sources | env |
| `GOOGLE_CONNECTOR_CLIENT_ID` | 6 — api, googleoauthcallback, recover{calendar,drive}sourcesyncs, sync{calendar,drive}sources | env |
| `GOOGLE_CONNECTOR_CLIENT_SECRET` | 6 — same six as above | env |
| `GITHUB_APP_PRIVATE_KEY` | 5 — api, processgithubwebhook, recovergithubsourcesyncs, syncgithubsources, **erik-coding-dispatcher** | env + volume |
| `GEMINI_API_KEY` | 4 — api, recoverknowledgeindexdeliveries, syncknowledgeindex, odorik-processor | env |
| `QDRANT_API_KEY` | 3 — api, recoverknowledgeindexdeliveries, syncknowledgeindex | env |
| `QDRANT_URL` | 3 — same three as above | env |
| `RESEND_API_KEY` | 2 — api, sendpartnerform | env |
| `GITHUB_WEBHOOK_SECRET` | 1 — githubwebhook | env |
| `DEEPGRAM_API_KEY` | 1 — odorik-processor | env |
| `dashboard-token` | 1 — odorik-api | env |
| `odorik-upload-user` | 1 — odorik-ingest | env |
| `odorik-upload-password` | 1 — odorik-ingest | env |
| `grok-subscription-auth` | 1 — **erik-coding-runner** (on-demand job, europe-west1) | volume |

## A. Move to a plain environment variable

### `GOOGLE_CONNECTOR_CLIENT_ID` → env var

Verified to be the standard `<digits>-<hash>.apps.googleusercontent.com` form.
That value is transmitted to **every user's browser** in the OAuth consent URL —
it is public by construction, and Google documents it as such. Storing it in
Secret Manager protects nothing. `GOOGLE_CONNECTOR_CLIENT_SECRET` stays a secret.

**Saves 1 version.**

### `QDRANT_URL` — keep it a secret after all

An earlier draft of this audit listed this as "just a URL, not a credential."
That was too glib. The stored value is
`https://<uuid>.<region>.<cloud>.cloud.qdrant.io` — a Qdrant Cloud managed
cluster whose 36-character UUID subdomain is unguessable and published nowhere.

It is genuinely *not a credential*: `QDRANT_API_KEY` is what grants access, and
knowing the hostname alone gets an attacker nothing directly. But "not a
credential" is not the same as "safe to broadcast." Demoting it to a plain env
var writes it into Cloud Run service specs readable by any principal with
`run.viewer`, into deploy logs, and into CI output — turning a targeted attack on
that specific cluster from "needs discovery" into "needs no work at all."

That is a real reduction in defence-in-depth to save $0.06/month. Not worth it.
The rule that separates the two cases: **public-by-construction** values (an
OAuth client ID) can be env vars; **non-public infrastructure identity** should
not be, even when it is not itself a credential.

## B. Duplicate holding the same credential — COMPLETED 2026-08-03

### `gemini-api-key` (legacy) vs `GEMINI_API_KEY`

**Status: done.** Both values were confirmed byte identical (SHA-256 match).
`odorik-processor` mounts `GEMINI_API_KEY:latest` (revision
`odorik-processor-00005-vhq`, Ready), the service account was granted
`secretAccessor` on it, and `deploy.sh` no longer creates or references the
lowercase secret. With no consumer left in either region and no reference left
in the repo, the duplicate was deleted on 2026-08-03:

```
gcloud secrets delete gemini-api-key --project=odorik-tx-260720-c58d
```

Note that `deploy.sh` deliberately does **not** upsert `GEMINI_API_KEY`. That
secret is owned by the Functions deploy, and letting two deploy paths write it
would let one rotate the version the other is pinned to.

Two secrets holding the same Gemini key, split only by naming convention: the
lowercase one predates the Firebase Functions migration and is read solely by the
legacy `odorik-processor` service; the uppercase one serves the three Functions
consumers.

Point `odorik-processor` at `GEMINI_API_KEY` (`infra/deploy.sh:97`), grant
`odorik-processor@` the `secretAccessor` role on it, then delete the lowercase
secret.

**Saves 1 version.**

## C. Bundle — same consumer *and* same rotation lifecycle

### `odorik-upload-user` + `odorik-upload-password` → `odorik-upload-credentials`

One consumer (`odorik-ingest`), one service account, and they are two halves of a
single credential pair that is always rotated together. Store as JSON
(`{"user": "...", "password": "..."}`) and parse at startup.

This is the only bundle worth doing: bundling pays off exactly when the members
share a consumer *and* a rotation event, because rotating the bundle then costs
one new version instead of two.

**Saves 1 version.**

## D. Deliberately *not* bundled — superseded 2026-12-02

*Superseded by the current policy at the top of this document: all developer
secrets are now bundled into `APP_SECRETS`. Kept for the record.*

`GEMINI_API_KEY`, `QDRANT_API_KEY` and `QDRANT_URL` have an identical consumer set
(api, recoverknowledgeindexdeliveries, syncknowledgeindex), so they look like an
obvious bundle. Don't:

- They are credentials for **different vendors** with independent rotation
  schedules. Bundling means rotating the Gemini key rewrites the Qdrant key's
  storage too, and any consumer needing one gets read access to both.
- The saving is $0.06/month per secret. That does not justify widening the blast
  radius of a leak or coupling two vendors' rotation procedures.

Same reasoning keeps `GITHUB_APP_PRIVATE_KEY` (5 consumers, spanning both
Functions and the coding dispatcher job) apart from `GITHUB_WEBHOOK_SECRET`
(1 consumer) — different consumer sets *and* different lifecycles.

`CONNECTOR_CREDENTIAL_KEY` stays alone regardless: it is the key encrypting stored
connector credentials, so rotating it is a data-migration event, not a
credential swap.

## The worker fix went live 2026-08-03

The destroy-instead-of-disable fix landed in `grok-auth-worker/src/protocol.ts`
on 2026-08-02, but for a day `erik-grok-auth` kept running the image built
before it (`erik-coding/grok-auth:20260801192956`), so the leak stayed active: a
Grok reconnect at 2026-08-02 17:25 — *after* that day's prune — created version
5 of `grok-subscription-auth` and left version 4 **disabled rather than
destroyed**, exactly the billable state the fix removes.

`infra/deploy-grok-auth-worker.sh` was run on 2026-08-03; the job now runs
`erik-coding/grok-auth:20260803080758`. Reconnects destroy the superseded
version from here on, so `infra/prune-secret-versions.sh` is no longer needed to
mop up behind the worker. The stranded version 4 has since been destroyed —
`grok-subscription-auth` is down to version 5 alone.

The general lesson: a fix to a job's source is not a fix to production until
the job is redeployed, and this repo deploys from working trees rather than
from tags, so the commit date says nothing about what is running.

## E. Everything has a consumer

Every one of the remaining 14 secrets is mounted by something. In particular
`grok-subscription-auth` is **not** an orphan: `erik-coding-runner` mounts it at
`/secrets/grok/auth.json` from version `latest`. That job is *on demand* — it
sits idle between coding runs, so its absence from a running-workload listing
says nothing about whether it is used. It also lives in `europe-west1`, which
`infra/deploy-coding-runner.sh:24-27` enforces, so a `europe-west3` query will
not see it.

The prune performed on 2026-08-02 was safe on this point:
`infra/collect-inuse-secret-versions.py` enumerates jobs and secret volumes in
both regions, and it correctly reported `grok-subscription-auth latest` as in
use.

## Result

| | Versions |
|---|---|
| Before the 2026-08-02 prune | 24 |
| After the prune | 15 |
| After the Gemini duplicate was deleted (2026-08-03) | 14 |
| After the remaining steps | **12** |

Verified live on 2026-08-03: 14 secrets, each holding exactly one non-destroyed
version. The unbounded growth is stopped at the source now that the worker fix
is deployed, so the count only moves when a secret is deliberately added or
merged. The last 2 are one each from section A (`GOOGLE_CONNECTOR_CLIENT_ID`
demoted to an env var) and section C (the `odorik-upload-*` bundle); both are
still open.

Across the billing account (4 projects) that moves the total from 42 → ~21, or
roughly **Kč 45/month → Kč 19/month**. The absolute numbers are small; the reason
to do it is that the growth was unbounded, not that the current bill hurts.

## Related: secret version pinning

`firebase deploy` does **not** deploy functions against `latest`. It resolves each
`defineSecret` to a concrete version number
(`firebase-tools/lib/deploy/functions/validate.js` calls
`getSecretVersion(projectId, secret, "latest")` and then sets
`s.version = sv.versionId`). A deployed function keeps reading the version that
was current at deploy time, so rotating a secret is a no-op until the next
deploy.

`GEMINI_API_KEY` was manually repointed to `latest` on api,
recoverknowledgeindexdeliveries and syncknowledgeindex on 2026-08-02. **The next
`firebase deploy --only functions` will re-pin it.** Re-run afterwards:

```
python3 infra/unpin-function-secrets.py GEMINI_API_KEY
```

The seven other secrets mounted on `api` remain pinned to version 1 by design; if
any of them should also track `latest`, add them to that command.
