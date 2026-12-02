import { createHash } from "node:crypto";
import { FieldValue, Timestamp } from "@google-cloud/firestore";
import { parseBasicAuth, secureEquals } from "../auth.js";
import { db } from "../firestore.js";
import { connectionCredentialContext, decryptCredentials } from "./credentials.js";

export const legacyCompanyId = "explorers";
export const legacyConnectionId =
  process.env.ODORIK_CONNECTION_ID?.trim() || "odorik-primary";

type ResourceAudience =
  | { visibility: "company" }
  | { visibility: "restricted"; memberIds: string[] };

function resourceAudience(value: unknown): ResourceAudience {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const candidate = value as Record<string, unknown>;
    if (candidate.visibility === "restricted" && Array.isArray(candidate.memberIds)) {
      return {
        visibility: "restricted",
        memberIds: [...new Set(candidate.memberIds.map(String).map((item) => item.trim()).filter(Boolean))]
          .sort(),
      };
    }
  }
  return { visibility: "company" };
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function odorikResourceIdentity(fields: Record<string, string>): {
  externalId: string;
  displayName: string;
  resourceId: string;
} {
  const lineName = fields.line_name?.trim();
  const number = fields.to?.trim();
  const externalId = lineName
    ? `line:${lineName}`
    : number
      ? `number:${number}`
      : "line:unassigned";
  return {
    externalId,
    displayName: lineName || number || "Unassigned line",
    resourceId: `phone_${hash(externalId).slice(0, 24)}`,
  };
}

export function odorikStoredCallId(connectionId: string, externalCallId: string): string {
  if (connectionId === legacyConnectionId) return externalCallId;
  return `odorik_${hash(`${connectionId}:${externalCallId}`).slice(0, 32)}`;
}

// Every Odorik upload, including the legacy `/odorik/recordings` route for
// `legacyCompanyId`/`legacyConnectionId`, authenticates against the encrypted
// credential stored on its connection document. The former global
// `odorik-upload-credentials` secret was copied onto the legacy connection by
// functions/src/migrate-odorik-legacy-credential.ts.
export async function authorizeOdorikUpload(input: {
  companyId: string;
  connectionId: string;
  authorization: string | undefined;
}): Promise<{ connectionId: string; credentialMode: "encrypted" }> {
  const credentials = parseBasicAuth(input.authorization);
  if (!credentials) throw new Error("Unauthorized");

  const path = connectionCredentialContext(input.companyId, input.connectionId);
  const snapshot = await db().doc(path).get();
  const connection = snapshot.data();
  if (
    !snapshot.exists
    || (connection?.adapterId !== "odorik" && connection?.connectorId !== "odorik")
    || connection?.status !== "active"
    || typeof connection.credentialCiphertext !== "string"
  ) {
    throw new Error("Unauthorized");
  }
  const key = process.env.CONNECTOR_CREDENTIAL_KEY?.trim();
  if (!key) throw new Error("Connector credential key is not configured");
  const decrypted = decryptCredentials(connection.credentialCiphertext, key, path);
  if (
    !decrypted.username
    || !decrypted.password
    || !secureEquals(credentials.username, decrypted.username)
    || !secureEquals(credentials.password, decrypted.password)
  ) {
    throw new Error("Unauthorized");
  }
  return { connectionId: input.connectionId, credentialMode: "encrypted" };
}

export async function observeOdorikResource(input: {
  companyId: string;
  connectionId: string;
  fields: Record<string, string>;
}): Promise<{
  resourceId: string;
  contextEnabled: boolean;
  audience: ResourceAudience;
  audienceRevision: number;
}> {
  const identity = odorikResourceIdentity(input.fields);
  const connectionRef = db().doc(
    `companies/${input.companyId}/connections/${input.connectionId}`,
  );
  const resourceRef = connectionRef.collection("resources").doc(identity.resourceId);
  const [connection, resource] = await Promise.all([
    connectionRef.get(),
    resourceRef.get(),
  ]);
  const contextEnabled = !resource.exists || resource.data()?.status !== "disabled";
  const audience = resourceAudience(resource.data()?.audience);
  const audienceRevision = Math.max(1, Number(resource.data()?.audienceRevision || 1));
  const now = Timestamp.now();
  const batch = db().batch();
  batch.set(db().doc(`companies/${input.companyId}`), {
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  batch.set(connectionRef, {
    companyId: input.companyId,
    adapterId: "odorik",
    ...(!connection.exists ? {
      displayName: input.connectionId === legacyConnectionId
        ? "Primary Odorik account"
        : input.connectionId,
    } : {}),
    status: "active",
    auth: {
      kind: "basic_upload",
      credentialMode: "encrypted",
    },
    stats: {
      lastObservedAt: now,
      lastError: null,
    },
    ...(!connection.exists ? { createdAt: now } : {}),
    updatedAt: now,
  }, { merge: true });
  batch.set(resourceRef, {
    connectionId: input.connectionId,
    resourceType: "phone_line",
    externalId: identity.externalId,
    displayName: identity.displayName,
    status: resource.exists ? resource.data()?.status || "enabled" : "enabled",
    audience,
    audienceRevision,
    lastObservedAt: now,
    createdAt: resource.exists ? resource.data()?.createdAt || now : now,
    updatedAt: now,
  }, { merge: true });
  await batch.commit();
  return { resourceId: identity.resourceId, contextEnabled, audience, audienceRevision };
}
