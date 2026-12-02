import assert from "node:assert/strict";
import test from "node:test";
import {
  AppSecretsError,
  appSecret,
  appSecretKeys,
  bundledAppSecrets,
  parseAppSecrets,
} from "../app-secrets.js";
import { qdrantConfigurationFromEnvironment } from "../agent/search.js";

function complete(): Record<string, string> {
  return Object.fromEntries(appSecretKeys.map((key) => [key, `value-of-${key}`]));
}

test("APP_SECRETS parses a complete bundle", () => {
  const parsed = parseAppSecrets(complete());
  assert.equal(parsed.GEMINI_API_KEY, "value-of-GEMINI_API_KEY");
  assert.equal(parseAppSecrets(JSON.stringify(complete())).DASHBOARD_TOKEN, "value-of-DASHBOARD_TOKEN");
});

test("APP_SECRETS names every missing or empty key and never a value", () => {
  const bundle = complete();
  delete bundle.QDRANT_URL;
  bundle.SLACK_SIGNING_SECRET = "  ";
  (bundle as Record<string, unknown>).RESEND_API_KEY = 42;
  assert.throws(() => parseAppSecrets(bundle), (error: unknown) => {
    assert.ok(error instanceof AppSecretsError);
    assert.deepEqual([...error.missingKeys].sort(), ["QDRANT_URL", "RESEND_API_KEY", "SLACK_SIGNING_SECRET"]);
    assert.match(error.message, /QDRANT_URL/);
    assert.doesNotMatch(error.message, /value-of-/);
    return true;
  });
  assert.throws(() => parseAppSecrets("not json"), /not valid JSON/);
  assert.throws(() => parseAppSecrets([]), /JSON object/);
});

test("APP_SECRETS handles read the bundle from the runtime environment", () => {
  const previous = process.env.APP_SECRETS;
  try {
    delete process.env.APP_SECRETS;
    assert.equal(bundledAppSecrets(), null);
    assert.throws(() => appSecret("GEMINI_API_KEY").value());

    process.env.APP_SECRETS = JSON.stringify(complete());
    assert.equal(appSecret("GITHUB_WEBHOOK_SECRET").value(), "value-of-GITHUB_WEBHOOK_SECRET");
    assert.deepEqual(qdrantConfigurationFromEnvironment(), {
      url: "value-of-QDRANT_URL",
      apiKey: "value-of-QDRANT_API_KEY",
    });

    process.env.APP_SECRETS = JSON.stringify({ ...complete(), GEMINI_API_KEY: "" });
    assert.throws(() => appSecret("RESEND_API_KEY").value(), /GEMINI_API_KEY/);
  } finally {
    if (previous === undefined) delete process.env.APP_SECRETS;
    else process.env.APP_SECRETS = previous;
  }
});
