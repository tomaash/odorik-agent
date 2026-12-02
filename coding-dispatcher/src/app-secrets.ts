import { readFile } from "node:fs/promises";

// The GitHub App private key lives in the APP_SECRETS JSON bundle, which the
// Cloud Run job mounts as a file (APP_SECRETS_PATH). GITHUB_PRIVATE_KEY_PATH,
// a bare PEM file, remains for local runs.

export function githubPrivateKeyFromBundle(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("APP_SECRETS is not valid JSON");
  }
  const value = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>).GITHUB_APP_PRIVATE_KEY
    : undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("APP_SECRETS is missing or has empty keys: GITHUB_APP_PRIVATE_KEY");
  }
  return value;
}

export async function readGitHubPrivateKey(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const bundlePath = environment.APP_SECRETS_PATH?.trim();
  if (bundlePath) return githubPrivateKeyFromBundle(await readFile(bundlePath, "utf8"));
  const pemPath = environment.GITHUB_PRIVATE_KEY_PATH?.trim();
  if (pemPath) return readFile(pemPath, "utf8");
  throw new Error("Set APP_SECRETS_PATH (or GITHUB_PRIVATE_KEY_PATH for local runs)");
}
