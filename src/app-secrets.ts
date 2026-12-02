// Developer/platform secrets come from ONE Secret Manager secret, APP_SECRETS,
// mounted as the APP_SECRETS env var (JSON). Same key list and validation as
// functions/src/app-secrets.ts; keep the two in step. Without APP_SECRETS (local
// dev) a key falls back to the plain env var of the same name.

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

export function parseAppSecrets(raw: string): AppSecrets {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("APP_SECRETS is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("APP_SECRETS must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  const missing = appSecretKeys.filter((key) => {
    const entry = record[key];
    return typeof entry !== "string" || entry.trim() === "";
  });
  if (missing.length > 0) {
    throw new Error(`APP_SECRETS is missing or has empty keys: ${missing.join(", ")}`);
  }
  return Object.freeze(Object.fromEntries(
    appSecretKeys.map((key) => [key, String(record[key])]),
  )) as AppSecrets;
}

let cached: { raw: string; value: AppSecrets } | null = null;

/** The value of one key; throws naming the key if it is unavailable. */
export function appSecret(
  key: AppSecretKey,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const raw = environment.APP_SECRETS;
  if (raw !== undefined) {
    if (!cached || cached.raw !== raw) cached = { raw, value: parseAppSecrets(raw) };
    return cached.value[key];
  }
  const plain = environment[key]?.trim();
  if (!plain) throw new Error(`Missing secret ${key}: set APP_SECRETS (or ${key} for local dev)`);
  return plain;
}

/** Like appSecret, but undefined instead of throwing when the key is not configured. */
export function optionalAppSecret(
  key: AppSecretKey,
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (environment.APP_SECRETS !== undefined) return appSecret(key, environment);
  return environment[key]?.trim() || undefined;
}
