import { FieldValue } from "firebase-admin/firestore";
import {
  credentialEnvelopeVersion,
  credentialNeedsReencryption,
  reencryptCredentials,
} from "./connectors/credentials.js";
import { db } from "./firestore.js";
import { banner, connectorCredentialKey, write } from "./ops/migration-support.js";

// Re-encrypt every stored connector credential to the v2 envelope (key id +
// AAD bound to the storing document). Idempotent: v2 ciphertexts under the
// current key are skipped. The write is conditional on the ciphertext not having
// changed since it was read, so a concurrent token refresh is never clobbered.
//
//   npm run migrate:credential-envelopes            # dry run
//   npm run migrate:credential-envelopes -- --write # apply

banner("migrate-credential-envelopes");
const key = await connectorCredentialKey();

const totals = { scanned: 0, alreadyV2: 0, rewritten: 0, failed: 0, raced: 0 };
const snapshot = await db.collectionGroup("connections").get();
for (const document of snapshot.docs) {
  const ciphertext = document.get("credentialCiphertext");
  if (typeof ciphertext !== "string") continue;
  totals.scanned += 1;
  const path = document.ref.path;
  try {
    if (!credentialNeedsReencryption(ciphertext, key)) {
      totals.alreadyV2 += 1;
      continue;
    }
    const from = credentialEnvelopeVersion(ciphertext);
    const next = reencryptCredentials(ciphertext, key, path);
    if (!write) {
      console.log(`would rewrite ${path} (v${from} -> v2)`);
      totals.rewritten += 1;
      continue;
    }
    const committed = await db.runTransaction(async (transaction) => {
      const current = await transaction.get(document.ref);
      if (current.get("credentialCiphertext") !== ciphertext) return false;
      transaction.update(document.ref, {
        credentialCiphertext: next,
        credentialEnvelopeMigratedAt: FieldValue.serverTimestamp(),
      });
      return true;
    });
    if (committed) {
      totals.rewritten += 1;
      console.log(`rewrote ${path} (v${from} -> v2)`);
    } else {
      totals.raced += 1;
      console.log(`skipped ${path}: changed concurrently (its writer already stores v2)`);
    }
  } catch (error) {
    totals.failed += 1;
    console.error(`FAILED ${path}: ${(error as Error).message}`);
  }
}

console.log(JSON.stringify(totals));
if (totals.failed > 0) process.exitCode = 1;
