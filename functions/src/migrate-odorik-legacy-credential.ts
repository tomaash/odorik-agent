import { FieldValue } from "firebase-admin/firestore";
import {
  connectionCredentialContext,
  decryptCredentials,
  encryptCredentials,
} from "./connectors/credentials.js";
import { legacyOdorikConnectionId } from "./connectors/odorik.js";
import { db } from "./firestore.js";
import {
  argument,
  banner,
  connectorCredentialKey,
  readSecretPayload,
  write,
} from "./ops/migration-support.js";

// Copy the global `odorik-upload-credentials` secret ({username, password}) onto
// the legacy company's Odorik connection as an encrypted per-connection
// credential. The SAME username/password are stored, so the Odorik phone
// configuration (URL and basic-auth pair) does not change. Run this BEFORE
// deploying the odorik-ingest build that drops the legacy fallback.
//
//   npm run migrate:odorik-legacy-credential                       # dry run
//   npm run migrate:odorik-legacy-credential -- --write            # apply
//   ... -- --company=explorers --connection=odorik-primary         # overrides

banner("migrate-odorik-legacy-credential");
const companyId = argument("company") || "explorers";
const connectionId = argument("connection")
  || process.env.ODORIK_CONNECTION_ID?.trim()
  || legacyOdorikConnectionId;
const path = connectionCredentialContext(companyId, connectionId);

const raw = await readSecretPayload("odorik-upload-credentials");
if (!raw) throw new Error("Secret odorik-upload-credentials has no accessible version");
const parsed = JSON.parse(raw) as { username?: unknown; password?: unknown };
if (typeof parsed.username !== "string" || !parsed.username
  || typeof parsed.password !== "string" || !parsed.password) {
  throw new Error("odorik-upload-credentials must hold non-empty username and password strings");
}
const credentials = { username: parsed.username, password: parsed.password };
const key = await connectorCredentialKey();

const reference = db.doc(path);
const snapshot = await reference.get();
const data = snapshot.data() || {};
console.log(`target ${path}: exists=${snapshot.exists} status=${String(data.status ?? "-")} `
  + `adapterId=${String(data.adapterId ?? "-")} connectorId=${String(data.connectorId ?? "-")} `
  + `credentialMode=${String(data.auth?.credentialMode ?? "-")} `
  + `hasCiphertext=${typeof data.credentialCiphertext === "string"}`);

if (typeof data.credentialCiphertext === "string") {
  const existing = decryptCredentials(data.credentialCiphertext, key, path);
  if (existing.username === credentials.username && existing.password === credentials.password) {
    console.log("Connection already stores the same credential; nothing to do.");
    process.exit(0);
  }
  if (!process.argv.includes("--overwrite")) {
    throw new Error("Connection already stores a DIFFERENT credential; refusing without --overwrite");
  }
}
if (data.status === "disconnected") {
  console.log("Note: the connection is disconnected; uploads stay rejected until it is reactivated.");
}

const update = {
  companyId,
  adapterId: data.adapterId || "odorik",
  ...(data.connectorId ? {} : { connectorId: "odorik", providerId: "odorik" }),
  ...(snapshot.exists ? {} : { status: "active", displayName: "Primary Odorik account", createdAt: FieldValue.serverTimestamp() }),
  auth: {
    kind: "basic_upload",
    credentialMode: "encrypted",
    usernameHint: credentials.username.slice(0, 10),
  },
  credentialCiphertext: encryptCredentials(credentials, key, path),
  credentialMigratedFrom: "secret:odorik-upload-credentials",
  updatedAt: FieldValue.serverTimestamp(),
};
if (!write) {
  console.log(`would write fields: ${Object.keys(update).join(", ")} (credential not printed)`);
  process.exit(0);
}
await reference.set(update, { merge: true });
const verify = (await reference.get()).get("credentialCiphertext");
const roundTrip = decryptCredentials(String(verify), key, path);
if (roundTrip.username !== credentials.username || roundTrip.password !== credentials.password) {
  throw new Error("Verification failed: stored credential does not round-trip");
}
console.log(`Wrote and verified the encrypted credential on ${path}.`);
