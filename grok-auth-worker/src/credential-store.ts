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

type FirestoreValue = { stringValue?: string; integerValue?: string };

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
  };
}

async function patchCredential(input: GrokCredentialLocation & {
  accessToken: string;
  updateTime: string;
  fields: Record<string, FirestoreValue>;
  fetcher?: FetchLike;
}): Promise<void> {
  const query = new URLSearchParams();
  query.append("updateMask.fieldPaths", "credentialCiphertext");
  query.append("updateMask.fieldPaths", "credentialRevision");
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
