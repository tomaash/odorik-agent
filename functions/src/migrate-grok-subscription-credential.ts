import { readFile } from "node:fs/promises";
import { FieldValue } from "firebase-admin/firestore";
import {
  connectionCredentialContext,
  decryptCredentials,
  encryptCredentials,
} from "./connectors/credentials.js";
import { grokSubscriptionConnectionId } from "./connectors/grok-subscription.js";
import { db } from "./firestore.js";
import {
  argument,
  banner,
  connectorCredentialKey,
  readSecretPayload,
  write,
} from "./ops/migration-support.js";

// Move the Grok subscription session from the global `grok-subscription-auth`
// secret into the owning company's connection document as an encrypted
// credential ({ authJson }), and drop the global owner lock document.
//
//   npm run migrate:grok-subscription-credential                       # dry run
//   npm run migrate:grok-subscription-credential -- --write            # apply
//   ... -- --company=explorers        # target when the owner lock is missing
//   ... -- --from-file=PATH --company=ID --activate --write
//                                     # break-glass: store a local auth.json
//                                     # (infra/configure-grok-subscription.sh)

banner("migrate-grok-subscription-credential");
const ownerPath = "grokSubscriptionSecrets/grok-subscription-auth";
const owner = await db.doc(ownerPath).get();
const ownerCompany = typeof owner.get("companyId") === "string" ? String(owner.get("companyId")) : "";
const requestedCompany = argument("company") || "";
const fromFile = argument("from-file");
const activate = process.argv.includes("--activate");

if (ownerCompany && requestedCompany && ownerCompany !== requestedCompany && !fromFile) {
  throw new Error(`Owner lock names ${ownerCompany}, not ${requestedCompany}; refusing`);
}
const companyId = requestedCompany || ownerCompany;
if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(companyId)) {
  throw new Error("No target company: pass --company=ID (no owner lock document found)");
}
console.log(`owner lock: ${owner.exists ? `exists (company ${ownerCompany || "?"})` : "absent"}; target company: ${companyId}`);

const authJson = fromFile
  ? await readFile(fromFile, "utf8")
  : await readSecretPayload("grok-subscription-auth");
if (!authJson) throw new Error("grok-subscription-auth has no accessible enabled version");
let parsed: unknown;
try {
  parsed = JSON.parse(authJson);
} catch {
  throw new Error("The Grok session is not valid JSON");
}
const issuers = parsed && typeof parsed === "object" && !Array.isArray(parsed)
  ? Object.keys(parsed as Record<string, unknown>)
  : [];
if (issuers.length !== 1 || !issuers[0]?.startsWith("https://auth.x.ai::")) {
  throw new Error("The Grok session does not look like a subscription OAuth auth.json");
}
console.log(`source: ${fromFile ? "local file" : "secret grok-subscription-auth (latest)"}, ${authJson.length} bytes`);

const key = await connectorCredentialKey();
const path = connectionCredentialContext(companyId, grokSubscriptionConnectionId);
const reference = db.doc(path);
const snapshot = await reference.get();
const data = snapshot.data() || {};
console.log(`target ${path}: exists=${snapshot.exists} status=${String(data.status ?? "-")} `
  + `subscription=${String(data.subscription?.state ?? "-")} revision=${Number(data.credentialRevision || 0)} `
  + `hasCiphertext=${typeof data.credentialCiphertext === "string"} credentialRef=${data.credentialRef ? "present" : "-"}`);
if (!snapshot.exists && !activate) {
  throw new Error("The company has no Grok connection document; pass --activate to create an active one");
}
if (snapshot.exists && data.connectorId !== "grok_subscription") {
  throw new Error("The target document is not a Grok subscription connection");
}
if (typeof data.credentialCiphertext === "string" && !fromFile) {
  const existing = decryptCredentials(data.credentialCiphertext, key, path);
  if (existing.authJson === authJson) {
    console.log("Connection already stores this credential.");
  } else {
    throw new Error("Connection already stores a DIFFERENT credential (a reconnect happened?); refusing");
  }
}

const revision = Number(data.credentialRevision || 0) + 1;
const update: Record<string, unknown> = {
  companyId,
  connectorId: "grok_subscription",
  providerId: "grok",
  auth: { kind: "subscription_oauth", credentialMode: "encrypted", scopes: [] },
  credentialCiphertext: encryptCredentials({ authJson }, key, path),
  credentialRevision: revision,
  credentialRef: FieldValue.delete(),
  credentialMigratedFrom: fromFile ? "file" : "secret:grok-subscription-auth",
  updatedAt: FieldValue.serverTimestamp(),
  ...(activate ? {
    displayName: data.displayName || "Grok subscription",
    status: "active",
    subscription: { ...(data.subscription || {}), state: "active", lastError: null },
    ...(snapshot.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
  } : {}),
};
if (!write) {
  console.log(`would write revision ${revision}; fields: ${Object.keys(update).join(", ")}`);
  if (owner.exists && !fromFile) console.log(`would delete ${ownerPath}`);
  process.exit(0);
}
await reference.set(update, { merge: true });
const stored = String((await reference.get()).get("credentialCiphertext"));
if (decryptCredentials(stored, key, path).authJson !== authJson) {
  throw new Error("Verification failed: stored credential does not round-trip");
}
console.log(`Wrote and verified revision ${revision} on ${path}.`);
if (owner.exists && !fromFile) {
  await db.doc(ownerPath).delete();
  console.log(`Deleted the global owner lock ${ownerPath}.`);
}
