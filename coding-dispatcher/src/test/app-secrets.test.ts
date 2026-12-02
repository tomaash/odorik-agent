import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { githubPrivateKeyFromBundle, readGitHubPrivateKey } from "../app-secrets.js";

test("the GitHub App key is read from the mounted APP_SECRETS bundle", async () => {
  const directory = await mkdtemp(join(tmpdir(), "app-secrets-"));
  try {
    const bundle = join(directory, "app-secrets.json");
    await writeFile(bundle, JSON.stringify({ GITHUB_APP_PRIVATE_KEY: "-----BEGIN KEY-----", OTHER: "x" }));
    assert.equal(await readGitHubPrivateKey({ APP_SECRETS_PATH: bundle }), "-----BEGIN KEY-----");
    const pem = join(directory, "key.pem");
    await writeFile(pem, "pem-body");
    assert.equal(await readGitHubPrivateKey({ GITHUB_PRIVATE_KEY_PATH: pem }), "pem-body");
    await assert.rejects(readGitHubPrivateKey({}), /APP_SECRETS_PATH/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a bundle without the GitHub App key fails by name", () => {
  assert.throws(() => githubPrivateKeyFromBundle("{}"), /GITHUB_APP_PRIVATE_KEY/);
  assert.throws(() => githubPrivateKeyFromBundle('{"GITHUB_APP_PRIVATE_KEY":" "}'), /GITHUB_APP_PRIVATE_KEY/);
  assert.throws(() => githubPrivateKeyFromBundle("nope"), /valid JSON/);
});
