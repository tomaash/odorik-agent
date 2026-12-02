# Grok subscription auth worker

This package implements the short-lived device-OAuth worker behind **Sources →
Grok subscription**. It uses the pinned Grok Build CLI and a paid Grok
subscription session. It never accepts an xAI API key.

## Boundary

The worker runs as the dedicated `erik-grok-auth` Cloud Run Job service
account. The Grok session is **client data**: each company's credential is
stored encrypted on its own connection document,
`companies/{companyId}/connections/grok_subscription`, as `credentialCiphertext`
(the v2 AES-256-GCM envelope from `functions/src/connectors/credentials.ts`,
bound to that document path) plus a monotonically increasing
`credentialRevision`. The job therefore has:

- `roles/secretmanager.secretAccessor` on `CONNECTOR_CREDENTIAL_KEY` (mounted as
  an env var), and
- `roles/datastore.user` on the `odorik` Firestore database (IAM condition on
  the database resource).

It has no repository, GitHub, coding-artifact, or coding-runner permission.
Functions pass `GROK_AUTH_COMPANY_ID` / `GROK_AUTH_CONNECTION_ID` per execution.

For a connect operation it:

1. removes any inherited `XAI_API_KEY` and starts `grok login --device-auth`;
2. extracts only the exact `https://accounts.x.ai/oauth2/device` URL and its
   short-lived code;
3. calls the public Firebase callback with a Google-signed service identity;
4. validates that Grok produced subscription-OAuth state, never an API-key
   shaped document;
5. encrypts the document and writes it to the company's connection through the
   Firestore REST API, conditional on the document's `updateTime` (retried on a
   concurrent write); and
6. sends only account/status metadata and the new `credentialRevision` back to
   the callback, which refuses to activate a connection whose stored revision is
   older.

A refresh (the per-run OAuth preflight) decrypts the stored session and, when it
expires within five minutes, refreshes it **at most once**: xAI rotates the
refresh token on use, so a second attempt would spend a dead token. It first
takes a two-minute per-connection lease (`credentialLeaseHolder` /
`credentialLeaseExpiresAt`); a concurrent execution waits and then reuses the
stored result. After the xAI call it only ever writes that payload: on a
conflicting write it re-reads, rewrites the same payload if `credentialRevision`
is unchanged (the conflict was an unrelated field), or keeps the other writer's
credential if the revision advanced. A disconnect deletes the ciphertext. Neither revokes the OAuth grant
at xAI; provider-side revocation remains an operator action.

Raw CLI output and `auth.json` are never logged or sent to Firebase. The
browser receives only the device URL/code and safe connection metadata.

The coding runner never reads Firestore or the key: the control plane copies
the decrypted session to a short-lived per-run artifact object just before
dispatch and deletes it once the runner reports in.

## Resource size

The deployed job uses 1 vCPU and 1 GiB RAM with a 20-minute timeout, one task,
and zero retries. A production probe confirmed that 512 MiB is below the Grok
CLI startup floor and causes an out-of-memory exit before device authorization.
The coding runner remains a separate 2 vCPU / 4 GiB job because it also checks
out repositories and runs the agent sandbox.

## OAuth scope warning

The official Grok Build consent currently requests broad Grok.com and Grok
Projects read/write scopes in addition to identity and offline access. Erik
cannot narrow scopes controlled by xAI's OAuth client. Use a dedicated paid
Grok account rather than a personal account containing unrelated chats or
projects.

## Verification and deployment

```bash
npm install
npm test

infra/bootstrap-grok-auth-worker.sh
infra/deploy-grok-auth-worker.sh
```

`infra/configure-grok-subscription.sh` remains a local break-glass path. Normal
reconnection belongs in the authenticated Sources UI.
