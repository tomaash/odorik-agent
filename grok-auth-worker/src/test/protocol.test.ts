import assert from "node:assert/strict";
import test from "node:test";
import {
  extractDeviceAuthorization,
  refreshGrokAuthDocument,
  validateGrokAuthDocument,
} from "../protocol.js";

test("extracts only the pinned Grok HTTPS device flow", () => {
  assert.deepEqual(extractDeviceAuthorization(`
    To sign in, open this URL in your browser:
    https://accounts.x.ai/oauth2/device?user_code=3DHX-65CK
    Confirm this code: 3DHX-65CK
  `), {
    verificationUri: "https://accounts.x.ai/oauth2/device?user_code=3DHX-65CK",
    userCode: "3DHX-65CK",
  });
  assert.equal(extractDeviceAuthorization(
    "https://evil.example/oauth2/device?user_code=3DHX-65CK",
  ), null);
});

test("accepts subscription OAuth auth.json and rejects API-key shaped state", () => {
  const valid = Buffer.from(JSON.stringify({
    "https://auth.x.ai::client": {
      auth_mode: "oidc",
      oidc_issuer: "https://auth.x.ai",
      refresh_token: "refresh-token-value-that-is-long-enough",
      email: "operator@example.com",
      principal_id: "principal-1",
      team_id: "team-1",
      expires_at: "2026-08-01T12:00:00.000Z",
    },
  }));
  assert.deepEqual(validateGrokAuthDocument(valid), {
    accountLabel: "operator@example.com",
    principalId: "principal-1",
    teamId: "team-1",
    expiresAt: "2026-08-01T12:00:00.000Z",
  });
  assert.throws(() => validateGrokAuthDocument(Buffer.from(JSON.stringify({
    "https://auth.x.ai::client": {
      auth_mode: "oidc",
      oidc_issuer: "https://auth.x.ai",
      refresh_token: "refresh-token-value-that-is-long-enough",
      email: "operator@example.com",
      principal_id: "principal-1",
      api_key: "forbidden",
    },
  }))));
  assert.throws(() => validateGrokAuthDocument(Buffer.from(JSON.stringify({
    "https://auth.x.ai::client": {
      auth_mode: "oauth",
      oidc_issuer: "https://auth.x.ai",
      refresh_token: "refresh-token-value-that-is-long-enough",
      email: "operator@example.com",
      principal_id: "principal-1",
    },
  }))), /not subscription OAuth/);
});

test("refreshes and preserves a rotating official Grok OIDC credential", async () => {
  const requests: Array<{ url: string; body: string }> = [];
  const current = Buffer.from(JSON.stringify({
    "https://auth.x.ai::client": {
      auth_mode: "oidc",
      oidc_issuer: "https://auth.x.ai",
      oidc_client_id: "client-1",
      key: "expired-access-token",
      refresh_token: "old-refresh-token-value-that-is-long-enough",
      email: "operator@example.com",
      principal_type: "User",
      principal_id: "principal-1",
      expires_at: "2026-08-01T12:00:00.000Z",
    },
  }));
  const result = await refreshGrokAuthDocument({
    payload: current,
    now: new Date("2026-08-01T13:00:00.000Z"),
    fetcher: async (url, init) => {
      requests.push({ url: String(url), body: String(init?.body || "") });
      if (String(url).endsWith("/.well-known/openid-configuration")) {
        return new Response(JSON.stringify({
          token_endpoint: "https://auth.x.ai/oauth2/token",
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        access_token: "fresh-access-token",
        refresh_token: "rotated-refresh-token-value-that-is-long-enough",
        expires_in: 21_600,
      }), { status: 200 });
    },
  });
  assert.equal(result.refreshed, true);
  assert.equal(result.account.expiresAt, "2026-08-01T19:00:00.000Z");
  const account = Object.values(JSON.parse(result.payload.toString("utf8")))[0] as Record<string, unknown>;
  assert.equal(account.key, "fresh-access-token");
  assert.equal(account.refresh_token, "rotated-refresh-token-value-that-is-long-enough");
  assert.match(requests[1]?.body || "", /principal_type=User/);
  assert.match(requests[1]?.body || "", /principal_id=principal-1/);
});

test("does not rotate a Grok credential that remains valid beyond the safety window", async () => {
  const current = Buffer.from(JSON.stringify({
    "https://auth.x.ai::client": {
      auth_mode: "oidc",
      oidc_issuer: "https://auth.x.ai",
      oidc_client_id: "client-1",
      refresh_token: "refresh-token-value-that-is-long-enough",
      email: "operator@example.com",
      principal_id: "principal-1",
      expires_at: "2026-08-01T20:00:00.000Z",
    },
  }));
  const result = await refreshGrokAuthDocument({
    payload: current,
    now: new Date("2026-08-01T13:00:00.000Z"),
    fetcher: async () => {
      throw new Error("network must not be used for a fresh credential");
    },
  });
  assert.equal(result.refreshed, false);
  assert.deepEqual(result.payload, current);
});
