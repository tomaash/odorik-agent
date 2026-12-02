import { connectionCredentialContext, decryptCredentials, encryptCredentials } from "./credentials.js";

// The Grok subscription credential is stored per company, encrypted on the
// connection document (companies/{companyId}/connections/{connectionId}) as
// `credentialCiphertext` = v2 envelope of `{ authJson }`, with a monotonically
// increasing `credentialRevision`. This module talks to the Firestore REST API
// with the job's metadata access token, so the worker needs no SDK.

type FetchLike = typeof fetch;

export type GrokCredentialLocation = {
  projectId: string;
  databaseId: string;
  companyId: string;
  connectionId: string;
};

export type GrokConnectionState = {
  updateTime: string;
  connectorId: string | null;
  status: string | null;
  credentialCiphertext: string | null;
  credentialRevision: number;
  /** Refresh lease: which worker execution may call xAI, and until when. */
  leaseHolder: string | null;
  leaseExpiresAt: string | null;
};

export class FirestorePreconditionError extends Error {}

const companyPattern = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const connectionPattern = /^[A-Za-z0-9_-]{1,100}$/;
const projectPattern = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const databasePattern = /^[a-z][a-z0-9-]{0,62}$|^\(default\)$/;

export function assertLocation(location: GrokCredentialLocation): void {
  if (!projectPattern.test(location.projectId)) throw new Error("Unsafe GCP project ID");
  if (!databasePattern.test(location.databaseId)) throw new Error("Unsafe Firestore database ID");
  if (!companyPattern.test(location.companyId)) throw new Error("Unsafe company ID");
  if (!connectionPattern.test(location.connectionId)) throw new Error("Unsafe connection ID");
}

export function connectionDocumentPath(location: GrokCredentialLocation): string {
  return connectionCredentialContext(location.companyId, location.connectionId);
}

function documentUrl(location: GrokCredentialLocation): string {
  assertLocation(location);
  return `https://firestore.googleapis.com/v1/projects/${location.projectId}/databases/${
    encodeURIComponent(location.databaseId)}/documents/${connectionDocumentPath(location)}`;
}

type FirestoreValue = { stringValue?: string; integerValue?: string; timestampValue?: string };

const credentialMask = ["credentialCiphertext", "credentialRevision"];
const leaseMask = ["credentialLeaseHolder", "credentialLeaseExpiresAt"];

async function firestoreError(response: Response): Promise<Error> {
  let status = "";
  try {
    const body = await response.json() as { error?: { status?: string } };
    status = String(body.error?.status || "");
  } catch {
    // ignore: the HTTP status is enough
  }
  if (status === "FAILED_PRECONDITION" || status === "ABORTED" || response.status === 412) {
    return new FirestorePreconditionError("The Grok connection changed concurrently");
  }
  return new Error(`Firestore request failed (${response.status}${status ? ` ${status}` : ""})`);
}

export async function readGrokConnection(input: GrokCredentialLocation & {
  accessToken: string;
  fetcher?: FetchLike;
}): Promise<GrokConnectionState> {
  const response = await (input.fetcher || fetch)(documentUrl(input), {
    method: "GET",
    headers: { authorization: `Bearer ${input.accessToken}` },
  });
  if (response.status === 404) throw new Error("Grok connection document not found");
  if (!response.ok) throw await firestoreError(response);
  const body = await response.json() as {
    updateTime?: string;
    fields?: Record<string, FirestoreValue>;
  };
  const fields = body.fields || {};
  if (typeof body.updateTime !== "string") throw new Error("Firestore returned no updateTime");
  const revision = Number(fields.credentialRevision?.integerValue || 0);
  return {
    updateTime: body.updateTime,
    connectorId: fields.connectorId?.stringValue ?? null,
    status: fields.status?.stringValue ?? null,
    credentialCiphertext: fields.credentialCiphertext?.stringValue ?? null,
    credentialRevision: Number.isSafeInteger(revision) && revision > 0 ? revision : 0,
    leaseHolder: fields.credentialLeaseHolder?.stringValue ?? null,
    leaseExpiresAt: fields.credentialLeaseExpiresAt?.timestampValue ?? null,
  };
}

async function patchCredential(input: GrokCredentialLocation & {
  accessToken: string;
  updateTime: string;
  fields: Record<string, FirestoreValue>;
  mask?: string[];
  fetcher?: FetchLike;
}): Promise<void> {
  const query = new URLSearchParams();
  for (const field of input.mask || credentialMask) query.append("updateMask.fieldPaths", field);
  query.append("currentDocument.updateTime", input.updateTime);
  const response = await (input.fetcher || fetch)(`${documentUrl(input)}?${query.toString()}`, {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${input.accessToken}`,
      "content-type": "application/json",
    },
    // A masked field that is absent from `fields` is deleted.
    body: JSON.stringify({ fields: input.fields }),
  });
  if (!response.ok) throw await firestoreError(response);
}

function requireGrokConnection(state: GrokConnectionState): void {
  if (state.connectorId !== "grok_subscription") {
    throw new Error("The target document is not a Grok subscription connection");
  }
}

/** Encrypt and store a new credential, conditional on the document not having changed since `state` was read. */
export async function storeGrokCredential(input: GrokCredentialLocation & {
  accessToken: string;
  credentialKey: string;
  state: GrokConnectionState;
  authJson: Buffer;
  fetcher?: FetchLike;
}): Promise<number> {
  requireGrokConnection(input.state);
  const revision = input.state.credentialRevision + 1;
  const ciphertext = encryptCredentials(
    { authJson: input.authJson.toString("utf8") },
    input.credentialKey,
    connectionDocumentPath(input),
  );
  await patchCredential({
    ...input,
    updateTime: input.state.updateTime,
    fields: {
      credentialCiphertext: { stringValue: ciphertext },
      credentialRevision: { integerValue: String(revision) },
    },
  });
  return revision;
}

/** Remove the stored credential (disconnect). */
export async function clearGrokCredential(input: GrokCredentialLocation & {
  accessToken: string;
  state: GrokConnectionState;
  fetcher?: FetchLike;
}): Promise<number> {
  requireGrokConnection(input.state);
  const revision = input.state.credentialRevision + 1;
  await patchCredential({
    ...input,
    updateTime: input.state.updateTime,
    fields: { credentialRevision: { integerValue: String(revision) } },
  });
  return revision;
}

/** The decrypted auth.json bytes held in `state`. The caller must zero the buffer. */
export function decryptGrokCredential(input: GrokCredentialLocation & {
  credentialKey: string;
  state: GrokConnectionState;
}): Buffer {
  requireGrokConnection(input.state);
  if (!input.state.credentialCiphertext) throw new Error("The Grok connection has no stored credential");
  const { authJson } = decryptCredentials(
    input.state.credentialCiphertext,
    input.credentialKey,
    connectionDocumentPath(input),
  );
  if (!authJson) throw new Error("The stored Grok credential is incomplete");
  return Buffer.from(authJson, "utf8");
}

/** Retry `operation` when another writer changed the document between read and write. */
export async function withPreconditionRetry<T>(operation: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof FirestorePreconditionError) || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
    }
  }
}

export type RefreshOutcome = {
  credentialRevision: number;
  expiresAt: string | null;
  refreshed: boolean;
};

export type RefreshDocument = (payload: Buffer) => Promise<{
  payload: Buffer;
  refreshed: boolean;
  account: { expiresAt: string | null };
}>;

export type RefreshNeeded = (payload: Buffer) => boolean;

const leaseMs = 2 * 60 * 1000;

function leaseActive(state: GrokConnectionState, holder: string, now: number): boolean {
  return Boolean(
    state.leaseHolder
    && state.leaseHolder !== holder
    && state.leaseExpiresAt
    && Date.parse(state.leaseExpiresAt) > now,
  );
}

/**
 * Refresh the stored Grok session at most once per call, and never with a
 * refresh token that has already been spent.
 *
 * xAI rotates the refresh token on every refresh, so the one irreversible step
 * is the xAI call. Everything before it (taking the lease) may be retried
 * freely; everything after it only ever writes the payload already obtained:
 *
 *  1. If the stored session does not need refreshing, return its revision.
 *  2. Take a short per-connection lease (conditional write). If another
 *     execution holds a live lease, wait for it and re-read: its stored result
 *     usually makes a refresh unnecessary.
 *  3. Call xAI once.
 *  4. Store the result conditionally. On a concurrent write, re-read: if
 *     credentialRevision is unchanged the conflict was an unrelated field, so
 *     write the same refreshed payload against the new updateTime; if it
 *     advanced, someone else stored a credential, so keep theirs.
 */
export async function refreshStoredGrokCredential(input: GrokCredentialLocation & {
  accessToken: string;
  credentialKey: string;
  holder: string;
  needsRefresh: RefreshNeeded;
  refresh: RefreshDocument;
  expiresAtOf: (payload: Buffer) => string | null;
  fetcher?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxWaitMs?: number;
}): Promise<RefreshOutcome> {
  const now = input.now || Date.now;
  const sleep = input.sleep || ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const read = () => readGrokConnection(input);
  const fromStored = (state: GrokConnectionState): RefreshOutcome => {
    const payload = decryptGrokCredential({ ...input, state });
    try {
      return { credentialRevision: state.credentialRevision, expiresAt: input.expiresAtOf(payload), refreshed: false };
    } finally {
      payload.fill(0);
    }
  };

  // 1-2: acquire the lease, or discover that no refresh is needed.
  const deadline = now() + (input.maxWaitMs ?? leaseMs + 30_000);
  let state: GrokConnectionState;
  for (;;) {
    state = await read();
    requireGrokConnection(state);
    const current = decryptGrokCredential({ ...input, state });
    const needed = input.needsRefresh(current);
    current.fill(0);
    if (!needed) return fromStored(state);
    if (leaseActive(state, input.holder, now())) {
      if (now() > deadline) throw new Error("Another Grok credential refresh is still holding the lease");
      await sleep(2_000);
      continue;
    }
    try {
      await patchCredential({
        ...input,
        updateTime: state.updateTime,
        mask: leaseMask,
        fields: {
          credentialLeaseHolder: { stringValue: input.holder },
          credentialLeaseExpiresAt: { timestampValue: new Date(now() + leaseMs).toISOString() },
        },
      });
    } catch (error) {
      if (error instanceof FirestorePreconditionError) continue; // nothing spent yet
      throw error;
    }
    state = await read();
    if (state.leaseHolder !== input.holder) continue;
    break;
  }

  // 3: the single xAI call.
  const basedOn = state.credentialRevision;
  const current = decryptGrokCredential({ ...input, state });
  let result: Awaited<ReturnType<RefreshDocument>>;
  try {
    result = await input.refresh(current);
  } catch (error) {
    current.fill(0);
    await releaseLease(input, read).catch(() => undefined);
    throw error;
  }
  current.fill(0);
  if (!result.refreshed) {
    result.payload.fill(0);
    await releaseLease(input, read).catch(() => undefined);
    return fromStored(state);
  }

  // 4: store exactly this payload; never refresh again.
  try {
    const ciphertext = encryptCredentials(
      { authJson: result.payload.toString("utf8") },
      input.credentialKey,
      connectionDocumentPath(input),
    );
    for (let attempt = 1; ; attempt += 1) {
      if (state.credentialRevision !== basedOn) {
        // Someone else stored a newer credential (e.g. a reconnect); keep it.
        return fromStored(state);
      }
      try {
        await patchCredential({
          ...input,
          updateTime: state.updateTime,
          mask: [...credentialMask, ...leaseMask],
          fields: {
            credentialCiphertext: { stringValue: ciphertext },
            credentialRevision: { integerValue: String(basedOn + 1) },
          },
        });
        return { credentialRevision: basedOn + 1, expiresAt: result.account.expiresAt, refreshed: true };
      } catch (error) {
        if (!(error instanceof FirestorePreconditionError) || attempt >= 20) throw error;
        await sleep(100 * Math.min(attempt, 10));
        state = await read();
      }
    }
  } finally {
    result.payload.fill(0);
  }
}

async function releaseLease(
  input: GrokCredentialLocation & { accessToken: string; holder: string; fetcher?: FetchLike },
  read: () => Promise<GrokConnectionState>,
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const state = await read();
    if (state.leaseHolder !== input.holder) return;
    try {
      await patchCredential({ ...input, updateTime: state.updateTime, mask: leaseMask, fields: {} });
      return;
    } catch (error) {
      if (!(error instanceof FirestorePreconditionError)) throw error;
    }
  }
}
