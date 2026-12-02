import assert from "node:assert/strict";
import test from "node:test";
import { refreshStoredGrokCredential } from "../credential-store.js";
import { encryptCredentials } from "../credentials.js";

const location = {
  projectId: "odorik-tx-260720-c58d",
  databaseId: "odorik",
  companyId: "explorers",
  connectionId: "grok_subscription",
};
const path = "companies/explorers/connections/grok_subscription";
const key = Buffer.alloc(32, 6).toString("base64");

type Value = { stringValue?: string; integerValue?: string; timestampValue?: string };
type Doc = { updateTime: string; fields: Record<string, Value> };

function session(generation: number): string {
  return JSON.stringify({ generation });
}

function cipher(generation: number): Value {
  return { stringValue: encryptCredentials({ authJson: session(generation) }, key, path) };
}

function fakeFirestore(initial: Record<string, Value>) {
  let clock = 0;
  let document: Doc = { updateTime: "t0", fields: { connectorId: { stringValue: "grok_subscription" }, ...initial } };
  const bump = (fields: Record<string, Value>) => {
    clock += 1;
    document = { updateTime: `t${clock}`, fields };
  };
  const fetcher = (async (url: string, init?: RequestInit) => {
    if ((init?.method || "GET") === "GET") return Response.json(document);
    const query = new URL(url).searchParams;
    if (query.get("currentDocument.updateTime") !== document.updateTime) {
      return Response.json({ error: { status: "FAILED_PRECONDITION" } }, { status: 400 });
    }
    const body = JSON.parse(String(init?.body)) as { fields: Record<string, Value> };
    const fields = { ...document.fields };
    for (const field of query.getAll("updateMask.fieldPaths")) {
      if (body.fields[field]) fields[field] = body.fields[field]!;
      else delete fields[field];
    }
    bump(fields);
    return Response.json(document);
  }) as typeof fetch;
  return {
    fetcher,
    current: () => document,
    /** A write by someone else (UI status change, another callback, ...). */
    externalWrite: (patch: Record<string, Value>, remove: string[] = []) => {
      const fields = { ...document.fields, ...patch };
      for (const field of remove) delete fields[field];
      bump(fields);
    },
  };
}

function run(firestore: ReturnType<typeof fakeFirestore>, refresh: (payload: Buffer) => Promise<Buffer>, extra: Record<string, unknown> = {}) {
  let calls = 0;
  const promise = refreshStoredGrokCredential({
    ...location,
    accessToken: "token",
    credentialKey: key,
    holder: "execution-a",
    fetcher: firestore.fetcher,
    needsRefresh: (payload) => (JSON.parse(payload.toString()) as { generation: number }).generation < 2,
    refresh: async (payload) => {
      calls += 1;
      return { payload: await refresh(payload), refreshed: true, account: { expiresAt: "2026-12-03T00:00:00.000Z" } };
    },
    expiresAtOf: () => "stored-expiry",
    sleep: async () => undefined,
    ...extra,
  });
  return { promise, calls: () => calls };
}

test("an unrelated write after the xAI call stores the same refreshed payload, without refreshing twice", async () => {
  const firestore = fakeFirestore({ credentialCiphertext: cipher(1), credentialRevision: { integerValue: "4" } });
  const { promise, calls } = run(firestore, async () => {
    firestore.externalWrite({ status: { stringValue: "active" } });
    return Buffer.from(session(2));
  });
  const outcome = await promise;
  assert.equal(calls(), 1);
  assert.deepEqual(outcome, { credentialRevision: 5, expiresAt: "2026-12-03T00:00:00.000Z", refreshed: true });
  assert.equal(firestore.current().fields.credentialRevision?.integerValue, "5");
  assert.equal(firestore.current().fields.credentialLeaseHolder, undefined);
  assert.equal(firestore.current().fields.status?.stringValue, "active");
});

test("a credential stored by someone else meanwhile wins and is not overwritten", async () => {
  const firestore = fakeFirestore({ credentialCiphertext: cipher(1), credentialRevision: { integerValue: "4" } });
  const { promise, calls } = run(firestore, async () => {
    firestore.externalWrite({ credentialCiphertext: cipher(3), credentialRevision: { integerValue: "5" } });
    return Buffer.from(session(2));
  });
  const outcome = await promise;
  assert.equal(calls(), 1);
  assert.deepEqual(outcome, { credentialRevision: 5, expiresAt: "stored-expiry", refreshed: false });
  assert.equal(firestore.current().fields.credentialRevision?.integerValue, "5");
});

test("a session that is still valid is returned without a lease or an xAI call", async () => {
  const firestore = fakeFirestore({ credentialCiphertext: cipher(2), credentialRevision: { integerValue: "7" } });
  const before = firestore.current().updateTime;
  const { promise, calls } = run(firestore, async () => Buffer.from(session(9)));
  assert.deepEqual(await promise, { credentialRevision: 7, expiresAt: "stored-expiry", refreshed: false });
  assert.equal(calls(), 0);
  assert.equal(firestore.current().updateTime, before);
});

test("a live lease held by another execution is waited out and its stored result reused", async () => {
  const firestore = fakeFirestore({
    credentialCiphertext: cipher(1),
    credentialRevision: { integerValue: "4" },
    credentialLeaseHolder: { stringValue: "execution-b" },
    credentialLeaseExpiresAt: { timestampValue: "2099-01-01T00:00:00.000Z" },
  });
  let waits = 0;
  const { promise, calls } = run(firestore, async () => Buffer.from(session(9)), {
    sleep: async () => {
      waits += 1;
      // The other execution finishes: it stores generation 2 and releases its lease.
      firestore.externalWrite(
        { credentialCiphertext: cipher(2), credentialRevision: { integerValue: "5" } },
        ["credentialLeaseHolder", "credentialLeaseExpiresAt"],
      );
    },
  });
  assert.deepEqual(await promise, { credentialRevision: 5, expiresAt: "stored-expiry", refreshed: false });
  assert.equal(waits, 1);
  assert.equal(calls(), 0);
});

test("a failed xAI call releases the lease and is not retried", async () => {
  const firestore = fakeFirestore({ credentialCiphertext: cipher(1), credentialRevision: { integerValue: "4" } });
  const { promise, calls } = run(firestore, async () => {
    throw new Error("Grok OAuth refresh failed (400)");
  });
  await assert.rejects(promise, /refresh failed/);
  assert.equal(calls(), 1);
  assert.equal(firestore.current().fields.credentialLeaseHolder, undefined);
  assert.equal(firestore.current().fields.credentialRevision?.integerValue, "4");
});
