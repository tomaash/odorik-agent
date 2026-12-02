import { defineJsonSecret } from "firebase-functions/params";

// Developer/platform secrets live in ONE Secret Manager secret, APP_SECRETS,
// holding a JSON object. Every consumer can read every key: the parts of this
// app do not hide secrets from each other (decision 2026-12-02, see
// docs/SECRETS_AUDIT.md). Credentials a client company provides are NOT here;
// they are encrypted per connection in Firestore (connectors/credentials.ts).
//
// CONNECTOR_CREDENTIAL_KEY stays a separate secret: it is the encryption key
// for that client data, and rotating it is a data migration.

export const appSecretKeys = [
  "GEMINI_API_KEY",
  "DEEPGRAM_API_KEY",
  "QDRANT_API_KEY",
  "QDRANT_URL",
  "RESEND_API_KEY",
  "GOOGLE_CONNECTOR_CLIENT_SECRET",
  "MICROSOFT_CONNECTOR_CLIENT_SECRET",
  "MICROSOFT_TEAMS_BOT_CLIENT_SECRET",
  "SLACK_CLIENT_SECRET",
  "SLACK_SIGNING_SECRET",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_WEBHOOK_SECRET",
  "DASHBOARD_TOKEN",
] as const;

export type AppSecretKey = typeof appSecretKeys[number];
export type AppSecrets = Readonly<Record<AppSecretKey, string>>;

export class AppSecretsError extends Error {
  constructor(message: string, readonly missingKeys: readonly string[] = []) {
    super(message);
    this.name = "AppSecretsError";
  }
}

/**
 * Validate a parsed APP_SECRETS payload. Every key must be a non-empty string;
 * the error names every missing key (never a value) so nothing undefined ever
 * reaches a vendor SDK.
 */
export function parseAppSecrets(raw: unknown): AppSecrets {
  const value = typeof raw === "string" ? parseJson(raw) : raw;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppSecretsError("APP_SECRETS must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  const missing = appSecretKeys.filter((key) => {
    const entry = record[key];
    return typeof entry !== "string" || entry.trim() === "";
  });
  if (missing.length > 0) {
    throw new AppSecretsError(
      `APP_SECRETS is missing or has empty keys: ${missing.join(", ")}`,
      missing,
    );
  }
  return Object.freeze(Object.fromEntries(
    appSecretKeys.map((key) => [key, String(record[key])]),
  )) as AppSecrets;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new AppSecretsError("APP_SECRETS is not valid JSON");
  }
}

/** Add this to a function's `secrets` option to make `appSecrets()` usable in it. */
export const appSecretsParam = defineJsonSecret<unknown>("APP_SECRETS");

let cached: { raw: string; value: AppSecrets } | null = null;

/** The validated bundle for the running function. Throws AppSecretsError if invalid. */
export function appSecrets(): AppSecrets {
  const raw = process.env[appSecretsParam.name];
  if (cached && raw !== undefined && cached.raw === raw) return cached.value;
  const value = parseAppSecrets(appSecretsParam.value());
  if (raw !== undefined) cached = { raw, value };
  return value;
}

export type AppSecretHandle = {
  readonly key: AppSecretKey;
  value(): string;
};

/** A `.value()` accessor for one key, so call sites read like a SecretParam. */
export function appSecret(key: AppSecretKey): AppSecretHandle {
  return { key, value: () => appSecrets()[key] };
}

/**
 * The bundle when this process has APP_SECRETS (a deployed function that
 * declared it), else null (local CLIs and tests that use plain env vars).
 * A present but invalid bundle still throws.
 */
export function bundledAppSecrets(): AppSecrets | null {
  return process.env[appSecretsParam.name] === undefined ? null : appSecrets();
}
