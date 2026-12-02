import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

// Stored client credentials are AES-256-GCM envelopes, base64url(JSON).
//
// v1 (legacy, read only): { v: 1, alg, iv, tag, ciphertext }.
// v2 (written today):     { v: 2, alg, kid, iv, tag, ciphertext }, where
//   * `kid` is a fingerprint of the key that encrypted it, so a key rotation can
//     tell which ciphertexts still need re-encrypting, and a wrong key fails with
//     a clear message instead of a bare GCM tag mismatch;
//   * the AAD is the `context` (the Firestore document path that stores the
//     ciphertext), so a ciphertext copied into another company's or connection's
//     document no longer decrypts there.
//
// Copy of functions/src/connectors/credentials.ts (also src/connectors/credentials.ts); keep in step.

type EnvelopeV1 = {
  v: 1;
  alg: "A256GCM";
  iv: string;
  tag: string;
  ciphertext: string;
};

type EnvelopeV2 = {
  v: 2;
  alg: "A256GCM";
  kid: string;
  iv: string;
  tag: string;
  ciphertext: string;
};

type Envelope = EnvelopeV1 | EnvelopeV2;

export const currentCredentialEnvelopeVersion = 2;

function decodeKey(encodedKey: string): Buffer {
  const key = Buffer.from(encodedKey.trim(), "base64");
  if (key.length !== 32) {
    throw new Error("CONNECTOR_CREDENTIAL_KEY must be a base64-encoded 32-byte key");
  }
  return key;
}

/** A non-secret fingerprint of the key: 16 hex chars of a domain-separated SHA-256. */
export function credentialKeyId(encodedKey: string): string {
  return createHash("sha256")
    .update("agent-erik/connector-credential-key/v1\0")
    .update(decodeKey(encodedKey))
    .digest("hex")
    .slice(0, 16);
}

/** The AAD for a credential stored on a connection document. */
export function connectionCredentialContext(companyId: string, connectionId: string): string {
  return `companies/${companyId}/connections/${connectionId}`;
}

function requireContext(context: string): Buffer {
  if (typeof context !== "string" || !context.trim()) {
    throw new Error("A credential context (the storing document path) is required");
  }
  return Buffer.from(context, "utf8");
}

function parseEnvelope(encrypted: string): Envelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encrypted, "base64url").toString("utf8"));
  } catch {
    throw new Error("Unsupported connector credential envelope");
  }
  const envelope = parsed as Partial<Omit<EnvelopeV2, "v">> & { v?: unknown };
  if (
    !envelope
    || typeof envelope !== "object"
    || (envelope.v !== 1 && envelope.v !== 2)
    || envelope.alg !== "A256GCM"
    || typeof envelope.iv !== "string"
    || typeof envelope.tag !== "string"
    || typeof envelope.ciphertext !== "string"
    || (envelope.v === 2 && typeof envelope.kid !== "string")
  ) {
    throw new Error("Unsupported connector credential envelope");
  }
  return envelope as Envelope;
}

export function credentialEnvelopeVersion(encrypted: string): 1 | 2 {
  return parseEnvelope(encrypted).v;
}

/** True when the ciphertext is not a v2 envelope under this key and should be rewritten. */
export function credentialNeedsReencryption(encrypted: string, encodedKey: string): boolean {
  const envelope = parseEnvelope(encrypted);
  return envelope.v !== 2 || envelope.kid !== credentialKeyId(encodedKey);
}

export function encryptCredentials(
  credentials: Record<string, string>,
  encodedKey: string,
  context: string,
): string {
  const aad = requireContext(context);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", decodeKey(encodedKey), iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(credentials), "utf8"),
    cipher.final(),
  ]);
  const envelope: EnvelopeV2 = {
    v: 2,
    alg: "A256GCM",
    kid: credentialKeyId(encodedKey),
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
  };
  return Buffer.from(JSON.stringify(envelope), "utf8").toString("base64url");
}

export function decryptCredentials(
  encrypted: string,
  encodedKey: string,
  context: string,
): Record<string, string> {
  const aad = requireContext(context);
  const envelope = parseEnvelope(encrypted);
  if (envelope.v === 2 && envelope.kid !== credentialKeyId(encodedKey)) {
    throw new Error(
      `Connector credential was encrypted with a different key (kid ${envelope.kid})`,
    );
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    decodeKey(encodedKey),
    Buffer.from(envelope.iv, "base64url"),
  );
  // v1 envelopes were written without AAD; only v2 binds the storing document.
  if (envelope.v === 2) decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64url")),
      decipher.final(),
    ]);
  } catch {
    throw new Error(
      envelope.v === 2
        ? "Connector credential failed authentication (wrong document context or tampered)"
        : "Connector credential failed authentication",
    );
  }
  const value = JSON.parse(plaintext.toString("utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid connector credentials");
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, String(child)]),
  );
}

/** Decrypt any supported envelope and return a v2 envelope bound to `context`. */
export function reencryptCredentials(
  encrypted: string,
  encodedKey: string,
  context: string,
): string {
  return encryptCredentials(decryptCredentials(encrypted, encodedKey, context), encodedKey, context);
}
