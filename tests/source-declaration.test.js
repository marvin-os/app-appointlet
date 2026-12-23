"use strict";

// The declared data source (sources/appointlet/marvinos-source.json) is read
// by the platform's generic DeclaredAdapter; these tests pin the read
// contract it encodes (endpoints, keys, paging, limits) against what is known
// of the Appointlet API so an edit cannot silently change what lands in the
// warehouse. They also pin the one limitation: the list calls run without
// ?organization= because the schema has no parent → query substitution.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const app = require(path.join(ROOT, "app-manifest.json"));
const recipe = require(path.join(ROOT, "connections", "appointlet", "marvinos-connection.json"));
const decl = require(path.join(ROOT, "sources", "appointlet", "marvinos-source.json"));

const byName = Object.fromEntries(decl.resources.map((r) => [r.name, r]));

test("app-manifest dataSources entry uses the declared engine", () => {
  assert.deepEqual(app.dataSources, [{ source: "appointlet", connectionProviderKey: "appointlet", engine: "declared" }]);
});

test("declaration identity matches the app slug and the connection recipe; no version prefix, no trailing slash", () => {
  assert.equal(decl.version, 1);
  assert.equal(decl.source, app.slug);
  assert.equal(decl.connectionProviderKey, recipe.providerKey);
  assert.equal(decl.baseUrl, "https://api.appointlet.com");
  for (const r of decl.resources) assert.ok(!r.path.endsWith("/"), `${r.name}: Appointlet 404s on trailing slashes`);
});

test("auth: the API key goes out as Authorization: Bearer from the recipe's apiKey field; the recipe test call is GET /users/me", () => {
  assert.deepEqual(decl.auth, { scheme: "bearer", token: "fields.apiKey" });
  const field = recipe.methods[0].fields.find((f) => f.name === "apiKey");
  assert.ok(field && field.sensitive === true && field.required === true);
  assert.deepEqual(recipe.methods[0].test, { method: "GET", path: "/users/me", baseUrl: "https://api.appointlet.com" });
});

test("organizations, services, bookables, fields, webhooks: single-response full reads keyed by id", () => {
  assert.deepEqual(decl.defaults.pagination, { style: "link" });
  for (const name of ["organizations", "services", "bookables", "fields", "webhooks"]) {
    assert.deepEqual(byName[name], { name, path: `/${name}`, primaryKey: "id" }, `${name} inherits the link default and is otherwise bare`);
  }
});

test("bookings: GET /bookings keyed by id, following the RFC-5988 Link rel=next header", () => {
  assert.deepEqual(byName.bookings, { name: "bookings", path: "/bookings", primaryKey: "id", pagination: { style: "link" } });
});

test("limitation: lists run without ?organization= — the schema cannot fan a parent id into a query parameter", () => {
  for (const r of decl.resources) {
    assert.equal(r.parent, undefined, `${r.name}: no parent fan-out (only {parent.<field>} in path is supported, not query)`);
    assert.equal(r.query, undefined, `${r.name}: a literal organization id would bind the declaration to one org`);
  }
  // Pin the platform rule this works around, with the validator shipped in scripts/validate.js
  // (a port of source-declaration-schema.js): a child whose path has no {parent.id} is rejected.
  const src = require("fs").readFileSync(path.join(ROOT, "scripts", "validate.js"), "utf8");
  assert.match(src, /must use \{parent\.\$\{parentField\}\}/);
});

test("nothing else is declared: no writes, no detail / available_times / count paths, no incremental filters", () => {
  assert.deepEqual(Object.keys(byName).sort(), ["bookables", "bookings", "fields", "organizations", "services", "webhooks"]);
  for (const r of decl.resources) {
    assert.equal(r.incremental, undefined, `${r.name}: bookings have no updated_at, so there is no change filter`);
    assert.ok(!/\{id\}|available_times|count|cancel|confirm|reschedule|users\/me/.test(r.path), `${r.name}: read-only list paths only`);
  }
  assert.ok(decl.limits.requestsPerSecond <= 4, "rate limits are undocumented — stay conservative");
  assert.ok(decl.limits.maxInFlight <= 2);
});

test("scripts/validate.js accepts the declaration", () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "validate.js")], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /marvinos-source\.json: declared source validates/);
});
