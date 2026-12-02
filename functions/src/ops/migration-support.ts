import { GoogleAuth } from "google-auth-library";

// Shared plumbing for the one-off operator migrations in functions/src/migrate-*.ts.
// They run from a workstation with Application Default Credentials
// (`gcloud auth application-default login`) and never print secret values.

export const projectId = process.env.PROJECT_ID?.trim()
  || process.env.GOOGLE_CLOUD_PROJECT?.trim()
  || "odorik-tx-260720-c58d";
process.env.GOOGLE_CLOUD_PROJECT ||= projectId;

/** Dry run unless `--write` is passed. */
export const write = process.argv.includes("--write");

export function argument(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

/** Read a Secret Manager payload with ADC. Returns null when the secret or version is absent. */
export async function readSecretPayload(
  secret: string,
  version = "latest",
): Promise<string | null> {
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
  const client = await auth.getClient();
  const url = `https://secretmanager.googleapis.com/v1/projects/${projectId}/secrets/${secret}/versions/${version}:access`;
  try {
    const response = await client.request<{ payload?: { data?: string } }>({ url });
    const data = response.data.payload?.data;
    return data ? Buffer.from(data, "base64").toString("utf8") : null;
  } catch (error) {
    const status = (error as { response?: { status?: number } }).response?.status;
    if (status === 404) return null;
    throw new Error(`Could not read secret ${secret}/${version}: ${status || (error as Error).message}`);
  }
}

/** CONNECTOR_CREDENTIAL_KEY from the environment, else from Secret Manager. */
export async function connectorCredentialKey(): Promise<string> {
  const key = process.env.CONNECTOR_CREDENTIAL_KEY?.trim()
    || (await readSecretPayload("CONNECTOR_CREDENTIAL_KEY"))?.trim();
  if (!key) throw new Error("CONNECTOR_CREDENTIAL_KEY is not available");
  return key;
}

export function banner(name: string): void {
  console.log(`${name} — project ${projectId}, database odorik — ${write ? "WRITE" : "dry run (pass --write to apply)"}`);
}
