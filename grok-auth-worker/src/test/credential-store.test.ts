import assert from "node:assert/strict";
import test from "node:test";
import {
  FirestorePreconditionError,
  clearGrokCredential,
  decryptGrokCredential,
  readGrokConnection,
  storeGrokCredential,
  withPreconditionRetry,
} from "../credential-store.js";

const location = {
  projectId: "odorik-tx-260720-c58d",
  databaseId: "odorik",
  companyId: "explorers",
  connectionId: "grok_subscription",
};
const key = Buffer.alloc(32, 4).toString("base64");

type Stored = { updateTime: string; fields: Record<string, { stringValue?: string; integerValue?: string }> };

function fakeFirestore(initial: Stored) {
  let document = initial;
  const requests: Array<{ method: string; url: string }> = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    const method = init?.method || "GET";
    requests.push({ method, url });
    assert.match(url, /^https:\/\/firestore\.googleapis\.com\/v1\/projects\/odorik-tx-260720-c58d\/databases\/odorik\/documents\/companies\/explorers\/connections\/grok_subscription/);
    if (method === "GET") return Response.json({ name: "doc", ...document });
    const query = new URL(url).searchParams;
    if (query.get("currentDocument.updateTime") !== document.updateTime) {
      return Response.json({ error: { status: "FAILED_PRECONDITION" } }, { status: 400 });
    }
    const masked = query.getAll("updateMask.fieldPaths");
    const body = JSON.parse(String(init?.body)) as Stored;
    const fields = { ...document.fields };
    for (const field of masked) {
      if (body.fields[field]) fields[field] = body.fields[field]!;
      else delete fields[field];
    }
    document = { updateTime: `${document.updateTime}+`, fields };
    return Response.json(document);
  }) as typeof fetch;
  return { fetcher, requests, current: () => document };
}

const authJson = Buffer.from(JSON.stringify({ "https://auth.x.ai::client": { refresh_token: "r" } }));

test("the worker stores, reads and clears an encrypted per-company Grok credential", async () => {
  const firestore = fakeFirestore({
    updateTime: "t1",
    fields: { connectorId: { stringValue: "grok_subscription" }, status: { stringValue: "configuring" } },
  });
  const common = { ...location, accessToken: "token", fetcher: firestore.fetcher };
  const revision = await storeGrokCredential({
    ...common,
    credentialKey: key,
    state: await readGrokConnection(common),
    authJson,
  });
  assert.equal(revision, 1);
  const stored = firestore.current().fields.credentialCiphertext?.stringValue || "";
  assert.ok(stored);
  assert.doesNotMatch(Buffer.from(stored, "base64url").toString("utf8"), /refresh_token/);

  const state = await readGrokConnection(common);
  assert.equal(state.credentialRevision, 1);
  assert.deepEqual(decryptGrokCredential({ ...location, credentialKey: key, state }), authJson);
  // Bound to the company document: another company cannot decrypt it.
  assert.throws(() => decryptGrokCredential({ ...location, companyId: "other-co", credentialKey: key, state }));

  assert.equal(await clearGrokCredential({ ...common, state }), 2);
  assert.equal(firestore.current().fields.credentialCiphertext, undefined);
  assert.equal(firestore.current().fields.credentialRevision?.integerValue, "2");
});

test("a concurrent write is detected and retried from a fresh read", async () => {
  const firestore = fakeFirestore({
    updateTime: "t1",
    fields: { connectorId: { stringValue: "grok_subscription" } },
  });
  const common = { ...location, accessToken: "token", fetcher: firestore.fetcher };
  const stale = await readGrokConnection(common);
  await storeGrokCredential({ ...common, credentialKey: key, state: stale, authJson });
  await assert.rejects(
    storeGrokCredential({ ...common, credentialKey: key, state: stale, authJson }),
    FirestorePreconditionError,
  );
  let attempts = 0;
  const revision = await withPreconditionRetry(async () => {
    attempts += 1;
    const state = attempts === 1 ? stale : await readGrokConnection(common);
    return storeGrokCredential({ ...common, credentialKey: key, state, authJson });
  });
  assert.equal(attempts, 2);
  assert.equal(revision, 2);
});

test("the worker refuses non-Grok documents and unsafe identifiers", async () => {
  const firestore = fakeFirestore({ updateTime: "t1", fields: { connectorId: { stringValue: "slack" } } });
  const common = { ...location, accessToken: "token", fetcher: firestore.fetcher };
  await assert.rejects(
    storeGrokCredential({ ...common, credentialKey: key, state: await readGrokConnection(common), authJson }),
    /not a Grok subscription connection/,
  );
  await assert.rejects(readGrokConnection({ ...common, companyId: "../x" }), /Unsafe company ID/);
});
