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
// legacy Odorik connections as an encrypted per-connection credential. The SAME
// username/password are stored, so the Odorik phone configuration (URL and
// basic-auth pair) does not change. Run this BEFORE deploying the odorik-ingest
// build that drops the legacy fallback.
//
// The old ingest accepted the global pair for a connection with the legacy ID
// in ANY company (also on /webhooks/odorik/{company}/{connection}/recordings),
// so by default every `companies/*/connections/<legacy id>` document without a
// ciphertext is a target, which preserves exactly what worked before.
//
//   npm run migrate:odorik-legacy-credential                       # dry run, all legacy docs
//   npm run migrate:odorik-legacy-credential -- --write            # apply
//   ... -- --company=explorers [--connection=odorik-primary]       # one document only

banner("migrate-odorik-legacy-credential");
const connectionId = argument("connection")
  || process.env.ODORIK_CONNECTION_ID?.trim()
  || legacyOdorikConnectionId;
const onlyCompany = argument("company");

const raw = await readSecretPayload("odorik-upload-credentials");
if (!raw) throw new Error("Secret odorik-upload-credentials has no accessible version");
const parsed = JSON.parse(raw) as { username?: unknown; password?: unknown };
if (typeof parsed.username !== "string" || !parsed.username
  || typeof parsed.password !== "string" || !parsed.password) {
  throw new Error("odorik-upload-credentials must hold non-empty username and password strings");
}
const credentials = { username: parsed.username, password: parsed.password };
const key = await connectorCredentialKey();

const companyIds = onlyCompany
  ? [onlyCompany]
  : (await db.collection("companies").listDocuments()).map((document) => document.id);

const totals = { checked: 0, written: 0, alreadyMigrated: 0, skipped: 0 };
for (const companyId of companyIds) {
  const path = connectionCredentialContext(companyId, connectionId);
  const reference = db.doc(path);
  const snapshot = await reference.get();
  if (!snapshot.exists && !onlyCompany) continue;
  totals.checked += 1;
  const data = snapshot.data() || {};
  console.log(`${path}: exists=${snapshot.exists} status=${String(data.status ?? "-")} `
    + `adapterId=${String(data.adapterId ?? "-")} connectorId=${String(data.connectorId ?? "-")} `
    + `credentialMode=${String(data.auth?.credentialMode ?? "-")} `
    + `hasCiphertext=${typeof data.credentialCiphertext === "string"}`);
  // Legacy docs may predate adapterId/connectorId; skip only an explicit other connector.
  const declared = [data.adapterId, data.connectorId].filter((value) => typeof value === "string" && value);
  if (declared.length > 0 && !declared.includes("odorik")) {
    console.log("  skipped: not an Odorik connection");
    totals.skipped += 1;
    continue;
  }
  if (typeof data.credentialCiphertext === "string") {
    const existing = decryptCredentials(data.credentialCiphertext, key, path);
    if (existing.username === credentials.username && existing.password === credentials.password) {
      console.log("  already stores the same credential");
      totals.alreadyMigrated += 1;
      continue;
    }
    if (!process.argv.includes("--overwrite")) {
      console.log("  skipped: stores a DIFFERENT credential (pass --overwrite to replace)");
      totals.skipped += 1;
      continue;
    }
  }
  if (data.status === "disconnected") {
    console.log("  note: disconnected; uploads stay rejected until it is reactivated");
  }
  const update = {
    companyId,
    adapterId: data.adapterId || "odorik",
    ...(data.connectorId ? {} : { connectorId: "odorik", providerId: "odorik" }),
    ...(snapshot.exists ? {} : {
      status: "active",
      displayName: "Primary Odorik account",
      createdAt: FieldValue.serverTimestamp(),
    }),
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
    console.log(`  would write: ${Object.keys(update).join(", ")} (credential not printed)`);
    totals.written += 1;
    continue;
  }
  await reference.set(update, { merge: true });
  const verify = (await reference.get()).get("credentialCiphertext");
  const roundTrip = decryptCredentials(String(verify), key, path);
  if (roundTrip.username !== credentials.username || roundTrip.password !== credentials.password) {
    throw new Error(`Verification failed on ${path}: stored credential does not round-trip`);
  }
  console.log("  wrote and verified the encrypted credential");
  totals.written += 1;
}
console.log(JSON.stringify(totals));
