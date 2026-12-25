"use strict";
// Pins the auth shape of the bundle: Sign in with Appointlet (OAuth2) — no API
// key secret anywhere, one oauth entry wired to the route group, the recipe's
// oauth2 method backed by an org-tier OAuth client prerequisite and declaring
// the identity provider itself (no core table), the declared data source
// reading the OAuth connection's token.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
const app = read("app-manifest.json");
const skill = read("skills/appointlet/marvinos-manifest.json");
const recipe = read("connections/appointlet/marvinos-connection.json");

test("app-manifest: the only authentication method is OAuth with provider appointlet; shared + per_user stay", () => {
  assert.deepEqual(app.authenticationMethods.map((m) => [m.type, m.provider]), [["OAuth", "appointlet"]]);
  assert.deepEqual(app.allowedAuthModes, ["shared", "per_user"]);
  assert.deepEqual(app.dataSources, [{ source: "appointlet", connectionProviderKey: "appointlet", engine: "declared" }]);
});

test("recipe: the oauth2 method declares the appointlet identity provider (app-declared-oauth-provider-4e8b21d7) — DOT endpoints with trailing slashes, refresh_token, no scopes", () => {
  const o = recipe.methods[0].oauth2;
  assert.deepEqual(o, {
    provider: "appointlet",
    authorizeUrl: "https://accounts.appointlet.com/oauth2/authorize/",
    tokenUrl: "https://accounts.appointlet.com/oauth2/token/",
    refresh: { convention: "refresh_token" },
    allowEmptyScopes: true,
  });
  assert.equal(o.provider, skill.setup.oauth[0].provider, "setup.oauth[].provider references the key the recipe declares");
  assert.equal(o.provider, app.authenticationMethods[0].provider);
});

test("declared source: bearer auth over the OAuth connection's access token (fields.token), snapshots of six resources", () => {
  const source = read("sources/appointlet/marvinos-source.json");
  assert.equal(source.connectionProviderKey, "appointlet");
  assert.deepEqual(source.auth, { scheme: "bearer", token: "fields.token" });
  assert.deepEqual(source.resources.map((r) => r.name), ["organizations", "services", "bookables", "fields", "webhooks", "bookings"]);
});

test("skill manifest: no secrets; one oauth entry (appointlet, DOT: no scopes, org/user client only) with a register-an-application guide", () => {
  assert.deepEqual(skill.setup.secrets, []);
  assert.equal(skill.setup.oauth.length, 1);
  const o = skill.setup.oauth[0];
  assert.equal(o.name, "appointlet");
  assert.equal(o.provider, "appointlet");
  assert.deepEqual(o.scopes, []);
  assert.deepEqual(o.clientResolution, { marvinosDefault: false, allowOrgOverride: true, allowUserOverride: true });
  assert.equal(o.required, true);
  assert.equal(o.openclawDummyValue, "proxy-internal");
  assert.equal(o.credentialSetupGuide.url, "https://accounts.appointlet.com/oauth2/applications/register/");
  const guide = o.credentialSetupGuide.steps.join("\n");
  for (const must of ["Confidential", "Authorization code", "No OIDC", "Redirect uris", "only once"]) assert.match(guide, new RegExp(must));
});

test("skill manifest: the route group authenticates with the appointlet oauth client; the oauth2 requirement has no manual fields", () => {
  assert.equal(skill.routes.length, 1);
  assert.deepEqual({ type: skill.routes[0].auth.type, oauthName: skill.routes[0].auth.oauthName }, { type: "oauth", oauthName: "appointlet" });
  assert.equal(skill.routes[0].auth.secretName, undefined);
  assert.deepEqual(skill.requiredConnections.map((r) => [r.requirementSlug, r.connectionAuthenticationType, r.providerKey, r.fieldShape.fields.length]), [["oauth", "oauth2", "appointlet", 0]]);
});

test("recipe: oauth2 member method 'Sign in with Appointlet' with an organization-tier org-oauth-client prerequisite (client_id + client_secret); test call GET /users/me", () => {
  assert.equal(recipe.methods.length, 1);
  const m = recipe.methods[0];
  assert.equal(m.id, "oauth");
  assert.equal(m.authType, "oauth2");
  assert.equal(m.audience, "member");
  assert.equal(m.label, "Sign in with Appointlet");
  assert.equal(m.reconnect, "oauth");
  assert.equal(m.fields, undefined);
  const pre = m.prerequisites[0];
  assert.equal(pre.id, "org-oauth-client");
  assert.equal(pre.tier, "organization");
  assert.equal(pre.audience, "admin");
  assert.deepEqual(pre.fields.map((f) => [f.name, f.sensitive]), [["client_id", false], ["client_secret", true]]);
  assert.deepEqual({ method: m.test.method, path: m.test.path, baseUrl: m.test.baseUrl }, { method: "GET", path: "/users/me", baseUrl: "https://api.appointlet.com" });
  assert.match(recipe.agentGuidance, /Never ask the user to paste an access token/);
  assert.doesNotMatch(JSON.stringify(recipe), /Settings → API key/);
});
