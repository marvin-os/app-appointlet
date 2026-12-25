#!/usr/bin/env node
"use strict";

/**
 * validate.js — standalone consistency checks for this app bundle.
 *
 * Mirrors the parts of the core repo's validators (app-manifest-schema.js,
 * connection-requirements-lint.js, connection-recipe-schema.js,
 * check-recipes.js) that can be expressed without the core checkout, plus
 * cross-file invariants specific to a single-skill OAuth2 app:
 *
 *   - every JSON manifest parses;
 *   - app-manifest.json required fields / enums (schemaVersion 2, slug, name,
 *     description, category, kind, auth modes, ownerOrg);
 *   - app.skills[] names ↔ skills/<name>/ directories ↔ skill manifest name;
 *   - routes[].auth.secretName ⊆ setup.secrets[].name (apiKey routes);
 *   - routes[].baseUrl hosts ⊆ requires.apis;
 *   - requiredConnections providerKey ↔ connections/<providerKey>/ recipe;
 *   - recipe method authType satisfies the requirement's authentication type;
 *   - recipe scopes == setup.oauth scopes (oauth2) / recipe fields ⊇ requirement fields (api_key);
 *   - app.authenticationMethods[] API_KEY secretName ⊆ setup.secrets[].name;
 *   - app.dataSources[] (engine "declared") ↔ sources/<source>/marvinos-source.json
 *     (a port of source-declaration-schema.js: identity = app slug, https
 *     baseUrl / hosts map, auth references resolve to recipe fields, closed
 *     resource vocabulary, pagination styles + inheritance, one-level parent
 *     fan-out using {parent.<field>} with parentKey / shape / composite keys);
 *   - SKILL.md frontmatter `name` matches the skill directory;
 *   - `node skills/<skill>/<cli>.js --help` exits 0.
 *
 * Dependency-free; exits 1 on the first failure list.
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const errors = [];
const checks = [];
const setupOauth = [];

function ok(msg) {
  checks.push(msg);
}
function err(msg) {
  errors.push(msg);
}

function readJson(rel) {
  const abs = path.join(ROOT, rel);
  let text;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch (e) {
    err(`${rel}: cannot read (${e.message})`);
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    ok(`${rel}: valid JSON`);
    return parsed;
  } catch (e) {
    err(`${rel}: invalid JSON (${e.message})`);
    return null;
  }
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VALID_CATEGORIES = new Set(["INTEGRATION", "ANALYTICS", "AUTOMATION", "CUSTOM"]);
const VALID_KINDS = new Set(["integration", "model_provider", "channel"]);
const VALID_AUTH_MODES = new Set(["shared", "per_user", "optional_per_user"]);
const RECIPE_AUTH_FOR_REQUIREMENT = {
  oauth2: ["oauth2", "mcp_oauth"],
  api_key: ["api_key", "basic"],
  basic: ["basic", "api_key"],
};

// ---------------------------------------------------------------------------
// app-manifest.json
// ---------------------------------------------------------------------------
const app = readJson("app-manifest.json");
if (app) {
  if (app.schemaVersion !== 2) err(`app-manifest.json: schemaVersion must be 2 (got ${app.schemaVersion})`);
  for (const f of ["slug", "name", "description"]) {
    if (!app[f] || typeof app[f] !== "string") err(`app-manifest.json: missing/invalid "${f}"`);
  }
  if (app.slug && !SLUG_RE.test(app.slug)) err(`app-manifest.json: slug "${app.slug}" is not kebab-case`);
  if (app.category !== undefined && !VALID_CATEGORIES.has(app.category)) err(`app-manifest.json: invalid category ${app.category}`);
  if (app.kind !== undefined && !VALID_KINDS.has(app.kind)) err(`app-manifest.json: invalid kind ${app.kind}`);
  if (app.defaultAuthMode && !VALID_AUTH_MODES.has(app.defaultAuthMode)) err(`app-manifest.json: invalid defaultAuthMode`);
  if (app.allowedAuthModes !== undefined) {
    if (!Array.isArray(app.allowedAuthModes)) err("app-manifest.json: allowedAuthModes must be an array");
    else {
      for (const m of app.allowedAuthModes) if (!VALID_AUTH_MODES.has(m)) err(`app-manifest.json: invalid auth mode ${m}`);
      if (app.defaultAuthMode && !app.allowedAuthModes.includes(app.defaultAuthMode)) {
        err(`app-manifest.json: defaultAuthMode ${app.defaultAuthMode} not in allowedAuthModes`);
      }
    }
  }
  const org = app.ownerOrg;
  if (!org || typeof org !== "object") err("app-manifest.json: missing ownerOrg object");
  else {
    for (const f of ["slug", "name"]) if (!org[f] || typeof org[f] !== "string") err(`app-manifest.json: ownerOrg missing "${f}"`);
    if (org.slug && !SLUG_RE.test(org.slug)) err(`app-manifest.json: ownerOrg.slug not kebab-case`);
  }
  if (!Array.isArray(app.skills) || app.skills.length === 0) err("app-manifest.json: skills[] must be a non-empty array");
  for (const s of app.skills || []) {
    if (!s || typeof s.name !== "string") err("app-manifest.json: skill entry missing name");
    if (s.enabledByDefault !== undefined && typeof s.enabledByDefault !== "boolean") err(`app-manifest.json: skill ${s.name}: enabledByDefault must be boolean`);
    if (s.tags !== undefined && (!Array.isArray(s.tags) || s.tags.some((t) => typeof t !== "string" || !t))) err(`app-manifest.json: skill ${s.name}: tags must be non-empty strings`);
  }
  if (app.modelProviders && app.modelProviders.length && app.kind !== "model_provider") err("app-manifest.json: modelProviders[] only allowed for kind=model_provider");
  if (app.workflows && app.workflows.length) err("app-manifest.json: inline workflows[] is retired");
  for (const am of app.authenticationMethods || []) {
    if (!am || !["OAuth", "API_KEY"].includes(am.type)) err(`app-manifest.json: authenticationMethods entry has invalid type ${am && am.type}`);
    if (am && am.type === "OAuth" && !am.provider) err("app-manifest.json: OAuth authenticationMethod needs a provider");
  }
  // The pilot's spec: the published app must be active & published.
  if (app.isPublished !== true) err("app-manifest.json: isPublished must be true");
  if (app.isActive !== true) err("app-manifest.json: isActive must be true");
  ok("app-manifest.json: required fields + enums");
}

// ---------------------------------------------------------------------------
// skills
// ---------------------------------------------------------------------------
const skillsDir = path.join(ROOT, "skills");
const skillDirs = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir).filter((d) => fs.statSync(path.join(skillsDir, d)).isDirectory()) : [];
const declared = new Set((app && app.skills ? app.skills : []).map((s) => s.name));
for (const d of skillDirs) if (!declared.has(d)) err(`skills/${d}/ exists but is not listed in app-manifest.json skills[]`);
for (const name of declared) if (!skillDirs.includes(name)) err(`app-manifest.json lists skill "${name}" but skills/${name}/ does not exist`);
if (skillDirs.length && [...declared].every((n) => skillDirs.includes(n))) ok("app.skills[] ↔ skills/ directories");

const requirements = []; // { providerKey, requirementSlug, type, scopes, fields }
const allSecretFields = new Set(); // connectionField names referenced by routes
const appSecretNames = new Set(); // setup.secrets[].name across skills
for (const skill of skillDirs) {
  const rel = `skills/${skill}/marvinos-manifest.json`;
  const sm = readJson(rel);
  if (!sm) continue;
  if (sm.name !== skill) err(`${rel}: name "${sm.name}" ≠ directory "${skill}"`);
  else ok(`${rel}: name matches directory`);
  for (const f of ["version", "description", "publishedAt"]) if (!sm[f] || typeof sm[f] !== "string") err(`${rel}: missing "${f}"`);
  if (!sm.author || !sm.author.type || !sm.author.id || !sm.author.name) err(`${rel}: author {type,id,name} required`);
  if (!sm.requires || !Array.isArray(sm.requires.apis)) err(`${rel}: requires.apis[] required`);
  if (!sm.setup || !Array.isArray(sm.setup.secrets)) err(`${rel}: setup.secrets[] required`);

  const apis = new Set((sm.requires && sm.requires.apis) || []);
  const oauthNames = new Set();
  const oauthScopes = {};
  for (const o of (sm.setup && sm.setup.oauth) || []) {
    setupOauth.push(o);
    if (!o.name || !SLUG_RE.test(o.name)) err(`${rel}: setup.oauth entry has invalid name "${o.name}"`);
    if (!o.provider) err(`${rel}: setup.oauth ${o.name}: missing provider`);
    // scopes[] may be empty: Appointlet's Django OAuth Toolkit documents no
    // scopes and the core IDP entry (`allowEmptyScopes`) mints a scope-less
    // auth URL for it.
    if (!Array.isArray(o.scopes)) err(`${rel}: setup.oauth ${o.name}: scopes[] required (may be empty)`);
    if (!o.clientResolution || typeof o.clientResolution.marvinosDefault !== "boolean") err(`${rel}: setup.oauth ${o.name}: clientResolution.marvinosDefault required`);
    if (o.credentialSetupGuide) {
      const g = o.credentialSetupGuide;
      if (g.url !== undefined && typeof g.url !== "string") err(`${rel}: setup.oauth ${o.name}: credentialSetupGuide.url must be a string`);
      if (!Array.isArray(g.steps) || !g.steps.every((s) => typeof s === "string" && s)) err(`${rel}: setup.oauth ${o.name}: credentialSetupGuide.steps must be strings`);
    }
    if (o.openclawDummyValue !== "proxy-internal") err(`${rel}: setup.oauth ${o.name}: openclawDummyValue should be "proxy-internal"`);
    oauthNames.add(o.name);
    oauthScopes[o.name] = o.scopes || [];
  }
  const secretNames = new Set();
  for (const sec of (sm.setup && sm.setup.secrets) || []) {
    if (!sec.name || !SLUG_RE.test(sec.name)) err(`${rel}: setup.secrets entry has invalid name "${sec.name}"`);
    if (!sec.description) err(`${rel}: setup.secrets ${sec.name}: description required`);
    if (typeof sec.required !== "boolean") err(`${rel}: setup.secrets ${sec.name}: required must be boolean`);
    if (sec.openclawDummyValue !== "proxy-internal") err(`${rel}: setup.secrets ${sec.name}: openclawDummyValue should be "proxy-internal"`);
    secretNames.add(sec.name);
    appSecretNames.add(sec.name);
  }

  for (const r of sm.routes || []) {
    const label = `${rel}: route "${r.group}"`;
    if (!r.group || !r.baseUrl || !r.auth || !Array.isArray(r.endpoints) || !r.endpoints.length) err(`${label}: group, baseUrl, auth, endpoints[] required`);
    let host;
    try {
      host = new URL(r.baseUrl).host;
    } catch {
      err(`${label}: baseUrl "${r.baseUrl}" is not a URL`);
    }
    if (host && !apis.has(host)) err(`${label}: baseUrl host "${host}" is not in requires.apis`);
    if (r.auth) {
      if (r.auth.type === "oauth") {
        if (!oauthNames.has(r.auth.oauthName)) err(`${label}: auth.oauthName "${r.auth.oauthName}" not declared in setup.oauth`);
      } else if (r.auth.type === "apiKey" || r.auth.type === "bearer" || r.auth.type === "api_key" || r.auth.type === "secret") {
        if (!secretNames.has(r.auth.secretName)) err(`${label}: auth.secretName "${r.auth.secretName}" not declared in setup.secrets`);
        if (r.auth.type === "apiKey" && !r.auth.in && !r.auth.headerName) err(`${label}: apiKey auth needs headerName (or in: "query" + paramName)`);
        if (r.auth.connectionField) allSecretFields.add(r.auth.connectionField);
      } else {
        err(`${label}: unknown auth.type "${r.auth.type}"`);
      }
    }
    for (const e of r.endpoints || []) {
      if (!e.method || !e.path || !e.description) err(`${label}: endpoint ${e.method} ${e.path} needs method, path, description`);
      if (e.path && !e.path.startsWith("/")) err(`${label}: endpoint path "${e.path}" must start with /`);
      if (["POST", "PUT", "PATCH", "DELETE"].includes(e.method) && !/^(WRITE|.*WRITE when)/.test(e.description || "")) {
        err(`${label}: mutating endpoint ${e.method} ${e.path} must be labelled "WRITE" in its description`);
      }
    }
  }
  if ((sm.routes || []).length) ok(`${rel}: routes[] hosts ⊆ requires.apis, auth ⊆ setup.*, WRITE labels`);

  for (const rc of sm.requiredConnections || []) {
    if (rc.requirementKey) continue; // reference entry
    const label = `${rel}: requiredConnections "${rc.requirementSlug}"`;
    if (!rc.requirementSlug || !SLUG_RE.test(rc.requirementSlug)) err(`${label}: requirementSlug missing/not kebab-case`);
    if (!rc.displayName) err(`${label}: displayName required`);
    if (!["oauth2", "api_key", "basic", "bot_token", "private_key", "webhook_secret", "none"].includes(rc.connectionAuthenticationType)) err(`${label}: invalid connectionAuthenticationType`);
    if (!rc.fieldShape || !Array.isArray(rc.fieldShape.fields)) err(`${label}: fieldShape.fields[] required`);
    for (const f of (rc.fieldShape && rc.fieldShape.fields) || []) {
      if (typeof f.sensitive !== "boolean" || typeof f.required !== "boolean" || !f.name || !f.label) err(`${label}: field ${f.name} needs name, label, sensitive:boolean, required:boolean`);
    }
    if (rc.required !== undefined && typeof rc.required !== "boolean") err(`${label}: required must be boolean`);
    const providerKey = rc.providerKey || (app && app.slug);
    if (!SLUG_RE.test(providerKey || "")) err(`${label}: providerKey not kebab-case`);
    if (rc.connectionAuthenticationType === "oauth2") {
      // Expect an oauth block whose name equals the providerKey (GA / google-cloud convention).
      if (!oauthNames.has(providerKey)) err(`${label}: no setup.oauth entry named "${providerKey}" backs this oauth2 requirement`);
    }
    if (rc.connectionAuthenticationType === "api_key") {
      const fieldNames = ((rc.fieldShape && rc.fieldShape.fields) || []).map((f) => f.name);
      for (const cf of allSecretFields) if (!fieldNames.includes(cf)) err(`${label}: routes reference connectionField "${cf}" but fieldShape.fields has no such field`);
      if (!secretNames.size) err(`${label}: api_key requirement but setup.secrets[] is empty`);
    }
    requirements.push({ providerKey, requirementSlug: rc.requirementSlug, type: rc.connectionAuthenticationType, scopes: oauthScopes[providerKey] || [], fields: ((rc.fieldShape && rc.fieldShape.fields) || []).map((f) => f.name), source: rel });
  }

  // SKILL.md frontmatter
  const skillMd = path.join(ROOT, "skills", skill, "SKILL.md");
  if (!fs.existsSync(skillMd)) err(`skills/${skill}/SKILL.md missing`);
  else {
    const text = fs.readFileSync(skillMd, "utf8");
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
    if (!fm) err(`skills/${skill}/SKILL.md: missing YAML frontmatter`);
    else {
      const nameLine = /^name:\s*(.+)$/m.exec(fm[1]);
      const fmName = nameLine ? nameLine[1].trim().replace(/^["']|["']$/g, "") : null;
      if (fmName !== skill) err(`skills/${skill}/SKILL.md: frontmatter name "${fmName}" ≠ "${skill}"`);
      else ok(`skills/${skill}/SKILL.md: frontmatter name matches`);
      if (!/^description:\s*\S/m.test(fm[1])) err(`skills/${skill}/SKILL.md: frontmatter description missing`);
      const bins = (sm.requires && sm.requires.bins) || [];
      for (const b of bins) if (!fm[1].includes(`"${b}"`)) err(`skills/${skill}/SKILL.md: metadata.openclaw.requires.bins should list "${b}"`);
    }
    if (!/proxy-internal/.test(text)) err(`skills/${skill}/SKILL.md: missing the mbx-proxy preamble (proxy-internal sentinel)`);
  }

  // CLI smoke test
  const cli = fs.readdirSync(path.join(ROOT, "skills", skill)).filter((f) => f.endsWith(".js"));
  for (const f of cli) {
    const res = spawnSync(process.execPath, [path.join(ROOT, "skills", skill, f), "--help"], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
    if (res.status !== 0 || !/Usage:/.test(res.stdout)) err(`skills/${skill}/${f} --help failed (exit ${res.status}): ${res.stderr}`);
    else ok(`node skills/${skill}/${f} --help exits 0`);
  }
}

// ---------------------------------------------------------------------------
// connections/<providerKey>/marvinos-connection.json
// ---------------------------------------------------------------------------
const connDir = path.join(ROOT, "connections");
const recipeKeys = fs.existsSync(connDir) ? fs.readdirSync(connDir).filter((d) => fs.statSync(path.join(connDir, d)).isDirectory()) : [];
const recipes = {};
for (const key of recipeKeys) {
  const rel = `connections/${key}/marvinos-connection.json`;
  const rc = readJson(rel);
  if (!rc) continue;
  if (rc.schemaVersion !== 1) err(`${rel}: schemaVersion must be 1`);
  if (rc.providerKey !== key) err(`${rel}: providerKey "${rc.providerKey}" ≠ directory "${key}"`);
  for (const f of ["displayName", "methods", "sharing", "agentGuidance"]) if (rc[f] === undefined) err(`${rel}: missing "${f}"`);
  const allowedTop = new Set(["schemaVersion", "handEdited", "providerKey", "displayName", "docsUrl", "methods", "sharing", "agentGuidance"]);
  for (const k of Object.keys(rc)) if (!allowedTop.has(k)) err(`${rel}: unknown top-level key "${k}"`);
  if (rc.sharing) {
    if (!["organization", "user"].includes(rc.sharing.default)) err(`${rel}: sharing.default invalid`);
    if (!Array.isArray(rc.sharing.allowed) || !rc.sharing.allowed.includes(rc.sharing.default)) err(`${rel}: sharing.allowed must include sharing.default`);
  }
  for (const m of rc.methods || []) {
    const label = `${rel}: method "${m.id}"`;
    if (!m.id || !SLUG_RE.test(m.id)) err(`${label}: id missing/not kebab-case`);
    if (!["oauth2", "api_key", "basic", "mcp_oauth"].includes(m.authType)) err(`${label}: invalid authType`);
    if (!["member", "admin"].includes(m.audience)) err(`${label}: audience must be member|admin`);
    if (!m.label) err(`${label}: label required`);
    const hasSteps = Array.isArray(m.steps) && m.steps.length > 0;
    const hasWhere = Array.isArray(m.fields) && m.fields.some((f) => f.where);
    if (!hasSteps && !hasWhere) err(`${label}: needs steps[] or a fields[].where`);
    if (m.reconnect && !["oauth", "api_key", "none"].includes(m.reconnect)) err(`${label}: invalid reconnect`);
    if (m.authType === "oauth2" && m.reconnect && !["oauth", "none"].includes(m.reconnect)) err(`${label}: oauth2 reconnect must be oauth|none`);
    if (m.test && (!m.test.method || !m.test.path || !m.test.path.startsWith("/"))) err(`${label}: test needs method + absolute path`);
    // app-declared-oauth-provider-4e8b21d7 — the identity-provider descriptor
    // the core skill-OAuth broker interprets (connection-recipe-schema.js
    // $defs/oauth2Provider; the full rule set lives there).
    if (m.oauth2 !== undefined) {
      const o = m.oauth2;
      const PUBLIC_HTTPS = /^https:\/\/(?![^/@]*@)(?!localhost(?:[:/]|$))(?!\[)(?!\d+\.\d+\.\d+\.\d+(?:[:/]|$))[A-Za-z0-9.-]+(?::\d+)?(?:\/|$)/;
      if (!["oauth2", "mcp_oauth"].includes(m.authType)) err(`${label}: oauth2 descriptor is only valid on oauth2 / mcp_oauth methods`);
      if (!o || typeof o !== "object") err(`${label}: oauth2 must be an object`);
      else {
        if (!SLUG_RE.test(o.provider || "")) err(`${label}: oauth2.provider must be a kebab-case identity-provider key`);
        for (const k of ["authorizeUrl", "tokenUrl"]) if (!PUBLIC_HTTPS.test(o[k] || "")) err(`${label}: oauth2.${k} must be a public https URL (no http, userinfo, IP literal or localhost)`);
        const conventions = ["refresh_token", "authorize_params", "scope", "long_lived"];
        if (o.refresh !== undefined && !(o.refresh && conventions.includes(o.refresh.convention))) err(`${label}: oauth2.refresh.convention must be one of ${conventions.join(", ")}`);
        if (o.allowEmptyScopes !== undefined && typeof o.allowEmptyScopes !== "boolean") err(`${label}: oauth2.allowEmptyScopes must be a boolean`);
      }
    }
  }
  recipes[key] = rc;
  ok(`${rel}: shape`);
}

// app-declared-oauth-provider-4e8b21d7 — every setup.oauth[].provider the
// skill references is declared by this bundle's own recipe (an external
// bundle cannot rely on a core table any more).
{
  const declared = new Set();
  for (const rc of Object.values(recipes)) for (const m of rc.methods || []) if (m.oauth2 && typeof m.oauth2.provider === "string") declared.add(m.oauth2.provider);
  for (const o of setupOauth) {
    if (o && typeof o.provider === "string" && !declared.has(o.provider)) err(`skill setup.oauth "${o.name}": provider "${o.provider}" is declared by no connection recipe oauth2.provider in this bundle`);
    else if (o && typeof o.provider === "string") ok(`skill setup.oauth "${o.name}": provider "${o.provider}" declared by a recipe oauth2 block`);
  }
}

// recipe coverage (check-recipes.js semantics for a published app)
for (const r of requirements) {
  const rc = recipes[r.providerKey];
  if (!rc) {
    err(`${r.source}: requirement "${r.requirementSlug}" for provider "${r.providerKey}" has no recipe — add connections/${r.providerKey}/marvinos-connection.json`);
    continue;
  }
  const candidates = RECIPE_AUTH_FOR_REQUIREMENT[r.type] || [];
  const method = (rc.methods || []).find((m) => candidates.includes(m.authType));
  if (!method) err(`connections/${r.providerKey}/marvinos-connection.json: no method satisfies requirement "${r.requirementSlug}" (${r.type})`);
  else {
    ok(`recipe ${r.providerKey}: method "${method.id}" satisfies requirement "${r.requirementSlug}"`);
    if (r.type === "api_key") {
      const recipeFields = (method.fields || []).map((f) => f.name);
      const missing = r.fields.filter((f) => !recipeFields.includes(f));
      if (missing.length) err(`connections/${r.providerKey}: method "${method.id}" lacks field(s) ${missing.join(", ")} required by "${r.requirementSlug}"`);
      else ok(`recipe ${r.providerKey}: fields cover requirement "${r.requirementSlug}"`);
      for (const f of method.fields || []) {
        if (typeof f.sensitive !== "boolean" || typeof f.required !== "boolean" || !f.name || !f.label) err(`connections/${r.providerKey}: field ${f.name} needs name, label, sensitive:boolean, required:boolean`);
      }
    }
    if (r.type === "oauth2") {
      const a = [...(method.scopes || [])].sort().join(" ");
      const b = [...r.scopes].sort().join(" ");
      if (a !== b) err(`connections/${r.providerKey}: method "${method.id}" scopes ≠ setup.oauth scopes\n  recipe: ${a}\n  skill:  ${b}`);
      else ok(`recipe ${r.providerKey}: scopes match setup.oauth`);
    }
  }
}
for (const key of recipeKeys) {
  if (!requirements.some((r) => r.providerKey === key)) err(`connections/${key}: orphan recipe — no skill declares a requirement for provider "${key}"`);
}

// app.authenticationMethods[] API_KEY secretName must be a declared secret
for (const am of (app && app.authenticationMethods) || []) {
  if (am && am.type === "API_KEY") {
    if (!am.secretName) err("app-manifest.json: API_KEY authenticationMethod needs secretName");
    else if (!appSecretNames.has(am.secretName)) err(`app-manifest.json: authenticationMethods secretName "${am.secretName}" is not declared in any skill's setup.secrets`);
    else ok(`app-manifest.json: authenticationMethods secretName "${am.secretName}" ↔ setup.secrets`);
  }
}

// ---------------------------------------------------------------------------
// sources/<source>/marvinos-source.json (declared data sources)
// ---------------------------------------------------------------------------
// A faithful port of services/apollo-graphql/prisma/seeds/system-data/
// source-declaration-schema.js (marvin-os/marvin): closed vocabulary, auth
// shapes incl. oauth2_client_credentials, hosts map, pagination styles and
// inheritance (R4), parent fan-out with parentKey / shape / composite keys.
const SOURCE_PATTERN = /^[a-z][a-z0-9]{0,62}$/;
const RESOURCE_NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const REFERENCE_RE = /^(fields|config)\.([a-zA-Z0-9][a-zA-Z0-9_-]*)$/;
const PLACEHOLDER_RE = /\{([^{}]*)\}/g;
const HOSTS_PLACEHOLDER = "{hosts}";
const HOST_KEY_RE = /^[a-z0-9_-]+$/;
const POINTER_RE = /^(\/[^/]*)*$/;
const HEADER_RE = /^[A-Za-z0-9-]+$/;
const PARAM_RE = /^[A-Za-z0-9_.\-[\]]+$/;
const SCOPE_RE = /^[\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*$/;
const AUTH_SHAPES = {
  basic: { required: ["username", "password"] },
  bearer: { required: ["token"] },
  header: { required: ["name", "value"], plain: ["name"] },
  query: { required: ["name", "value"], plain: ["name"] },
  oauth2_client_credentials: { required: ["tokenUrl", "clientId", "clientSecret"], optional: ["scope"], plain: ["tokenUrl", "scope"] },
};
const PAGINATION_STYLES = {
  page: { required: ["pageParam", "sizeParam", "size"], optional: ["firstPage"] },
  offset: { required: ["offsetParam", "limitParam", "size"], optional: [] },
  cursor: { required: ["cursorParam", "cursorAt"], optional: ["sizeParam", "size"] },
  link: { required: [], optional: ["sizeParam", "size"] },
};
const END_KEYS = ["header", "totalHeader", "hasMoreAt", "lastPageAt"];
const INCREMENTAL_FORMATS = ["iso8601", "unix"];
const SHAPES = ["array", "object"];
const MAX_RESOURCES = 200;
const MAX_IN_FLIGHT = 4;
const MIN_KEY_FIELDS = 2;
const MAX_KEY_FIELDS = 8;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isPositiveInt = (v) => Number.isInteger(v) && v >= 1;
const isFieldName = (v) => typeof v === "string" && v.length > 0;

function recipeFieldMap(rc) {
  const out = new Map();
  for (const m of (rc && rc.methods) || []) {
    // An oauth2 / mcp_oauth method's connection serves its access token as the
    // sensitive field `token` (core source-declaration-schema.js, app-declared-
    // oauth-provider-4e8b21d7 Phase 0b).
    if (m && (m.authType === "oauth2" || m.authType === "mcp_oauth")) out.set("token", { sensitive: true });
    for (const f of m.fields || []) if (f && typeof f.name === "string") out.set(f.name, { sensitive: f.sensitive === true || (out.get(f.name) || {}).sensitive === true });
  }
  return out;
}

function splitHttpsUrl(url) {
  if (typeof url !== "string" || !url.startsWith("https://")) return null;
  const rest = url.slice("https://".length);
  const slash = rest.indexOf("/");
  return { host: slash === -1 ? rest : rest.slice(0, slash), path: slash === -1 ? "" : rest.slice(slash) };
}

/** Returns the schema's error list for one declaration (empty when valid). */
function validateSourceDeclaration(d, { appSlug, recipe }) {
  const errs = [];
  const checkKeys = (value, allowed, p) => { for (const k of Object.keys(value)) if (!allowed.includes(k)) errs.push(`${p}.${k}: unknown key`); };
  const checkReference = (ref, fields, p, { nonSensitiveOnly }) => {
    const m = typeof ref === "string" ? REFERENCE_RE.exec(ref) : null;
    if (!m) return errs.push(`${p}: "${ref}" must be fields.<name> or config.<name>`);
    const field = fields.get(m[2]);
    if (!field) return errs.push(`${p}: ${ref} does not exist in the connection recipe`);
    if (m[1] === "config" && field.sensitive) errs.push(`${p}: ${ref} names a sensitive recipe field`);
    else if (nonSensitiveOnly && field.sensitive) errs.push(`${p}: ${ref} is a sensitive recipe field and cannot appear in a URL`);
  };
  const validatePointer = (v, p) => { if (typeof v !== "string" || !POINTER_RE.test(v)) errs.push(`${p}: must be a JSON pointer such as /data`); };
  const validateStringMap = (map, p) => {
    if (!isObject(map)) return errs.push(`${p}: must be an object of string values`);
    for (const [k, v] of Object.entries(map)) {
      if (!PARAM_RE.test(k)) errs.push(`${p}.${k}: invalid parameter name`);
      if (typeof v !== "string") errs.push(`${p}.${k}: must be a string`);
    }
  };
  const validatePagination = (pg, p, { partial }) => {
    if (!isObject(pg)) return errs.push(`${p}: must be an object`);
    const spec = PAGINATION_STYLES[pg.style];
    if (!spec) return errs.push(`${p}.style: must be one of ${Object.keys(PAGINATION_STYLES).join(", ")}`);
    const keys = [...spec.required, ...spec.optional];
    checkKeys(pg, ["style", "end", ...keys], p);
    for (const k of spec.required) if (pg[k] === undefined && !partial) errs.push(`${p}.${k}: required for style "${pg.style}"`);
    for (const k of keys) {
      const v = pg[k];
      if (v === undefined) continue;
      if (k === "size") { if (!isPositiveInt(v)) errs.push(`${p}.size: must be an integer >= 1`); }
      else if (k === "firstPage") { if (v !== 0 && v !== 1) errs.push(`${p}.firstPage: must be 0 or 1`); }
      else if (k === "cursorAt") validatePointer(v, `${p}.cursorAt`);
      else if (typeof v !== "string" || !PARAM_RE.test(v)) errs.push(`${p}.${k}: invalid parameter name`);
    }
    if (pg.end === undefined) return;
    if (!isObject(pg.end)) return errs.push(`${p}.end: must be an object`);
    checkKeys(pg.end, END_KEYS, `${p}.end`);
    const present = END_KEYS.filter((k) => pg.end[k] !== undefined);
    if (present.length !== 1) return errs.push(`${p}.end: must set exactly one of ${END_KEYS.join(", ")}`);
    const [k] = present;
    if (k === "hasMoreAt" || k === "lastPageAt") validatePointer(pg.end[k], `${p}.end.${k}`);
    else if (typeof pg.end[k] !== "string" || !HEADER_RE.test(pg.end[k])) errs.push(`${p}.end.${k}: must be a header name`);
  };
  const validateIncremental = (inc, p) => {
    if (!isObject(inc)) return errs.push(`${p}: must be an object`);
    checkKeys(inc, ["param", "field", "format", "lookbackMinutes", "reconcileDays"], p);
    if (typeof inc.param !== "string" || !PARAM_RE.test(inc.param)) errs.push(`${p}.param: required parameter name`);
    if (typeof inc.field !== "string" || !inc.field.length) errs.push(`${p}.field: required record field name`);
    if (!INCREMENTAL_FORMATS.includes(inc.format)) errs.push(`${p}.format: must be one of ${INCREMENTAL_FORMATS.join(", ")}`);
    if (inc.lookbackMinutes !== undefined && !(Number.isInteger(inc.lookbackMinutes) && inc.lookbackMinutes >= 0)) errs.push(`${p}.lookbackMinutes: must be an integer >= 0`);
    if (inc.reconcileDays !== undefined && !isPositiveInt(inc.reconcileDays)) errs.push(`${p}.reconcileDays: must be an integer >= 1`);
  };
  const validateTokenUrl = (tokenUrl, baseUrl, hasHosts, p) => {
    const parts = splitHttpsUrl(tokenUrl);
    if (parts === null) return errs.push(`${p}: must be a string starting with https://`);
    const placeholders = [...parts.host.matchAll(PLACEHOLDER_RE)];
    const literal = placeholders.length === 0 && HOSTNAME_RE.test(parts.host);
    const placeholder = placeholders.length === 1 && placeholders[0][0] === parts.host;
    if (parts.host === HOSTS_PLACEHOLDER && !hasHosts) return errs.push(`${p}: {hosts} needs a $.hosts map in this declaration`);
    if (!literal && !placeholder) return errs.push(`${p}: host must be a fixed hostname, {hosts}, or exactly one {config.<field>} / {fields.<field>} placeholder`);
    const base = splitHttpsUrl(baseUrl);
    if (placeholder && (base === null || base.host !== parts.host)) errs.push(`${p}: placeholder host "${parts.host}" must be the $.baseUrl host`);
    if (/[{}?#\s]/.test(parts.path)) errs.push(`${p}: path must not contain a placeholder, query, fragment or whitespace`);
  };

  if (!isObject(d)) return ["$: declaration must be an object"];
  checkKeys(d, ["version", "source", "connectionProviderKey", "hosts", "baseUrl", "auth", "defaults", "limits", "resources"], "$");
  if (d.version !== 1) errs.push("$.version: must be 1");
  if (typeof d.source !== "string" || !SOURCE_PATTERN.test(d.source)) errs.push(`$.source: must match ${SOURCE_PATTERN}`);
  if (typeof d.connectionProviderKey !== "string" || !SOURCE_PATTERN.test(d.connectionProviderKey)) errs.push(`$.connectionProviderKey: must match ${SOURCE_PATTERN}`);
  if (d.connectionProviderKey !== appSlug) errs.push(`$.connectionProviderKey: "${d.connectionProviderKey}" must equal the app slug "${appSlug}"`);
  if (!SOURCE_PATTERN.test(String(appSlug))) errs.push(`appSlug: "${appSlug}" must match ${SOURCE_PATTERN} to declare a source`);
  if (!isObject(recipe) || recipe.providerKey !== d.connectionProviderKey) errs.push(`recipe: the app must ship a connection recipe for "${d.connectionProviderKey}"`);
  const fields = recipeFieldMap(recipe);

  // hosts
  const hasHosts = d.hosts !== undefined;
  if (hasHosts) {
    const p = "$.hosts";
    if (!isObject(d.hosts)) errs.push(`${p}: must be an object`);
    else {
      checkKeys(d.hosts, ["by", "default", "values"], p);
      checkReference(d.hosts.by, fields, `${p}.by`, { nonSensitiveOnly: true });
      if (!isObject(d.hosts.values) || !Object.keys(d.hosts.values).length) errs.push(`${p}.values: must be a non-empty object of hostnames`);
      else for (const [k, v] of Object.entries(d.hosts.values)) {
        if (!HOST_KEY_RE.test(k)) errs.push(`${p}.values.${k}: key must match ${HOST_KEY_RE}`);
        if (typeof v !== "string" || !HOSTNAME_RE.test(v)) errs.push(`${p}.values.${k}: must be a hostname`);
      }
      if (typeof d.hosts.default !== "string" || !isObject(d.hosts.values) || !Object.hasOwn(d.hosts.values, d.hosts.default)) errs.push(`${p}.default: must be one of the $.hosts.values keys`);
    }
  }

  // baseUrl
  {
    const p = "$.baseUrl";
    const parts = splitHttpsUrl(d.baseUrl);
    if (parts === null) errs.push(`${p}: must be a string starting with https://`);
    else if (!parts.host.length) errs.push(`${p}: host is required`);
    else {
      const hostPlaceholders = [...parts.host.matchAll(PLACEHOLDER_RE)];
      if (parts.host === HOSTS_PLACEHOLDER) { if (!hasHosts) errs.push(`${p}: {hosts} needs a $.hosts map in this declaration`); }
      else if (hostPlaceholders.length > 0) {
        if (hostPlaceholders.length > 1 || hostPlaceholders[0][0] !== parts.host) errs.push(`${p}: the host must be a fixed hostname, {hosts}, or exactly one {config.<field>} / {fields.<field>} placeholder`);
        else checkReference(hostPlaceholders[0][1], fields, `${p} host`, { nonSensitiveOnly: true });
      } else if (!HOSTNAME_RE.test(parts.host)) errs.push(`${p}: host "${parts.host}" is not a valid hostname`);
      if (hasHosts && parts.host !== HOSTS_PLACEHOLDER) errs.push(`${p}: a declaration with $.hosts must use {hosts} as its host`);
      for (const m of parts.path.matchAll(PLACEHOLDER_RE)) checkReference(m[1], fields, `${p} path`, { nonSensitiveOnly: true });
      if (/[?#\s]/.test(parts.path.replace(PLACEHOLDER_RE, ""))) errs.push(`${p}: must not contain a query, fragment or whitespace`);
    }
  }

  // auth
  {
    const p = "$.auth";
    if (!isObject(d.auth)) errs.push(`${p}: required object`);
    else {
      const shape = AUTH_SHAPES[d.auth.scheme];
      if (!shape) errs.push(`${p}.scheme: must be one of ${Object.keys(AUTH_SHAPES).join(", ")}`);
      else {
        const optional = shape.optional || [];
        const plain = shape.plain || [];
        checkKeys(d.auth, ["scheme", ...shape.required, ...optional], p);
        for (const k of [...shape.required, ...optional]) {
          if (d.auth[k] === undefined) { if (!optional.includes(k)) errs.push(`${p}.${k}: required for scheme "${d.auth.scheme}"`); }
          else if (k === "name") { if (typeof d.auth.name !== "string" || !(d.auth.scheme === "header" ? HEADER_RE : PARAM_RE).test(d.auth.name)) errs.push(`${p}.name: invalid ${d.auth.scheme} name`); }
          else if (k === "tokenUrl") validateTokenUrl(d.auth.tokenUrl, d.baseUrl, hasHosts, `${p}.tokenUrl`);
          else if (k === "scope") { if (typeof d.auth.scope !== "string" || !SCOPE_RE.test(d.auth.scope)) errs.push(`${p}.scope: must be one or more space-separated scope tokens`); }
          else if (!plain.includes(k)) checkReference(d.auth[k], fields, `${p}.${k}`, { nonSensitiveOnly: false });
        }
      }
    }
  }

  // defaults + limits
  if (d.defaults !== undefined) {
    const p = "$.defaults";
    if (!isObject(d.defaults)) errs.push(`${p}: must be an object`);
    else {
      checkKeys(d.defaults, ["pagination", "query", "recordsAt"], p);
      if (d.defaults.pagination !== undefined) validatePagination(d.defaults.pagination, `${p}.pagination`, { partial: false });
      if (d.defaults.query !== undefined) validateStringMap(d.defaults.query, `${p}.query`);
      if (d.defaults.recordsAt !== undefined) validatePointer(d.defaults.recordsAt, `${p}.recordsAt`);
    }
  }
  if (d.limits !== undefined) {
    const p = "$.limits";
    if (!isObject(d.limits)) errs.push(`${p}: must be an object`);
    else {
      checkKeys(d.limits, ["maxInFlight", "maxPages", "requestsPerSecond"], p);
      if (d.limits.maxInFlight !== undefined && (!isPositiveInt(d.limits.maxInFlight) || d.limits.maxInFlight > MAX_IN_FLIGHT)) errs.push(`${p}.maxInFlight: must be an integer between 1 and ${MAX_IN_FLIGHT}`);
      if (d.limits.maxPages !== undefined && !isPositiveInt(d.limits.maxPages)) errs.push(`${p}.maxPages: must be an integer >= 1`);
      if (d.limits.requestsPerSecond !== undefined && !(typeof d.limits.requestsPerSecond === "number" && d.limits.requestsPerSecond > 0)) errs.push(`${p}.requestsPerSecond: must be a number > 0`);
    }
  }

  // resources
  const defaults = isObject(d.defaults) ? d.defaults : {};
  if (!Array.isArray(d.resources) || !d.resources.length) { errs.push("$.resources: must be a non-empty array"); return errs; }
  if (d.resources.length > MAX_RESOURCES) errs.push(`$.resources: at most ${MAX_RESOURCES} resources are allowed`);
  const byName = new Map();
  for (const r of d.resources) if (isObject(r) && typeof r.name === "string") byName.set(r.name, r);
  const seen = new Set();
  d.resources.forEach((r, i) => {
    const p = `$.resources[${i}]`;
    if (!isObject(r)) return errs.push(`${p}: must be an object`);
    checkKeys(r, ["name", "path", "primaryKey", "query", "recordsAt", "pagination", "incremental", "parent", "parentKey", "shape"], p);
    if (typeof r.name !== "string" || !RESOURCE_NAME_RE.test(r.name)) errs.push(`${p}.name: must match ${RESOURCE_NAME_RE}`);
    else if (seen.has(r.name)) errs.push(`${p}.name: duplicate resource "${r.name}"`);
    else seen.add(r.name);
    const hasParent = r.parent !== undefined;
    const compositeKey = Array.isArray(r.primaryKey);
    if (compositeKey) {
      if (!hasParent) errs.push(`${p}.primaryKey: a composite key is only allowed on a resource with a parent`);
      if (r.primaryKey.length < MIN_KEY_FIELDS || r.primaryKey.length > MAX_KEY_FIELDS || !r.primaryKey.every(isFieldName) || new Set(r.primaryKey).size !== r.primaryKey.length) errs.push(`${p}.primaryKey: a composite key lists ${MIN_KEY_FIELDS} to ${MAX_KEY_FIELDS} distinct top-level field names`);
    } else if (!isFieldName(r.primaryKey)) errs.push(`${p}.primaryKey: required top-level field name`);
    const shape = r.shape === undefined ? "array" : r.shape;
    if (!SHAPES.includes(shape)) errs.push(`${p}.shape: must be one of ${SHAPES.join(", ")}`);
    if (r.parentKey !== undefined) {
      if (!isFieldName(r.parentKey)) errs.push(`${p}.parentKey: must be a top-level field name`);
      if (!hasParent) errs.push(`${p}.parentKey: only allowed on a resource with a parent`);
      if (compositeKey && isFieldName(r.parentKey) && !r.primaryKey.includes(r.parentKey)) errs.push(`${p}.primaryKey: a composite key must include the parentKey "${r.parentKey}"`);
    }
    if (shape === "object") {
      if (r.parentKey === undefined) errs.push(`${p}.shape: "object" needs a parentKey; the one record per parent is keyed by it`);
      else if (r.primaryKey !== r.parentKey) errs.push(`${p}.primaryKey: must equal the parentKey "${r.parentKey}" when shape is "object"`);
      if (r.pagination !== undefined) errs.push(`${p}.pagination: not allowed when shape is "object"; the record is read in one request`);
    }
    if (r.query !== undefined) validateStringMap(r.query, `${p}.query`);
    if (r.recordsAt !== undefined) validatePointer(r.recordsAt, `${p}.recordsAt`);
    if (r.pagination !== undefined) validatePagination(r.pagination, `${p}.pagination`, { partial: true });
    if (r.incremental !== undefined) validateIncremental(r.incremental, `${p}.incremental`);
    const inherited = defaults.pagination;
    const merged = !isObject(r.pagination) ? inherited : isObject(inherited) && inherited.style === r.pagination.style ? { ...inherited, ...r.pagination } : r.pagination;
    if (isObject(r.pagination) && merged && PAGINATION_STYLES[merged.style]) {
      for (const k of PAGINATION_STYLES[merged.style].required) if (merged[k] === undefined) errs.push(`${p}.pagination.${k}: required for style "${merged.style}"`);
    } else if (r.pagination === undefined && !inherited && shape !== "object") errs.push(`${p}: needs pagination here or in $.defaults.pagination`);
    let parentField = null;
    if (hasParent) {
      if (!isObject(r.parent)) errs.push(`${p}.parent: must be an object`);
      else {
        checkKeys(r.parent, ["resource", "field"], `${p}.parent`);
        const target = byName.get(r.parent.resource);
        if (!target) errs.push(`${p}.parent.resource: "${r.parent.resource}" is not a resource in this declaration`);
        else if (target === r) errs.push(`${p}.parent.resource: a resource cannot be its own parent`);
        else if (target.parent !== undefined) errs.push(`${p}.parent.resource: parent fan-out is one level only`);
        if (typeof r.parent.field !== "string" || !r.parent.field.length) errs.push(`${p}.parent.field: required parent field name`);
        else parentField = r.parent.field;
      }
      if (r.incremental !== undefined) errs.push(`${p}.incremental: not allowed on a resource with a parent; a child reads its parent's rows of the run`);
    }
    if (typeof r.path !== "string" || !r.path.startsWith("/")) errs.push(`${p}.path: must start with /`);
    else {
      const placeholders = [...r.path.matchAll(PLACEHOLDER_RE)].map((m) => m[1]);
      for (const ph of placeholders) if (parentField === null || ph !== `parent.${parentField}`) errs.push(`${p}.path: placeholder {${ph}} is only allowed as {parent.<field>} on a resource with a parent`);
      if (parentField !== null && !placeholders.includes(`parent.${parentField}`)) errs.push(`${p}.path: must use {parent.${parentField}}`);
      if (/[?#\s]/.test(r.path.replace(PLACEHOLDER_RE, ""))) errs.push(`${p}.path: must not contain a query, fragment or whitespace`);
    }
  });
  return errs;
}

const sourcesDir = path.join(ROOT, "sources");
const sourceDirs = fs.existsSync(sourcesDir) ? fs.readdirSync(sourcesDir).filter((d) => fs.statSync(path.join(sourcesDir, d)).isDirectory()) : [];
const dataSources = (app && Array.isArray(app.dataSources) ? app.dataSources : []);
for (const ds of dataSources) {
  const label = `app-manifest.json: dataSources "${ds && ds.source}"`;
  if (!ds || typeof ds.source !== "string" || typeof ds.connectionProviderKey !== "string") { err(`${label}: source + connectionProviderKey required`); continue; }
  if (ds.engine !== undefined && ds.engine !== "declared" && ds.engine !== "native") err(`${label}: engine must be "declared" or "native"`);
  const isDeclared = ds.engine === "declared";
  const rel = `sources/${ds.source}/marvinos-source.json`;
  const exists = fs.existsSync(path.join(ROOT, rel));
  if (isDeclared && !exists) { err(`${label}: engine "declared" but ${rel} is missing`); continue; }
  if (!isDeclared && exists) err(`${label}: ${rel} exists but the entry does not set engine "declared"`);
  if (!isDeclared) continue;
  const d = readJson(rel);
  if (!d) continue;
  if (d.source !== ds.source || d.connectionProviderKey !== ds.connectionProviderKey) err(`${rel}: source/connectionProviderKey differ from the app-manifest dataSources entry`);
  if (ds.authMethod !== undefined) {
    const rc = recipes[ds.connectionProviderKey];
    if (!rc || !(rc.methods || []).some((m) => m && m.id === ds.authMethod)) err(`${label}: authMethod "${ds.authMethod}" is not a method of the ${ds.connectionProviderKey} recipe`);
  }
  const schemaErrors = validateSourceDeclaration(d, { appSlug: app.slug, recipe: recipes[d.connectionProviderKey] || null });
  for (const e of schemaErrors) err(`${rel}: ${e}`);
  if (!schemaErrors.length) ok(`${rel}: declared source validates against source-declaration-schema (identity, baseUrl, auth ↔ recipe fields, pagination, resources)`);
}
for (const d of sourceDirs) if (!dataSources.some((ds) => ds && ds.source === d)) err(`sources/${d}/ exists but app-manifest.json dataSources[] has no entry for it`);

// slug consistency app ↔ skill ↔ connection ↔ routes (single-provider app)
if (app && app.slug) {
  const slug = app.slug;
  if (!declared.has(slug)) err(`app slug "${slug}" expected to have a skill of the same name (skills/${slug}/)`);
  if (!recipes[slug]) err(`app slug "${slug}" expected a recipe at connections/${slug}/marvinos-connection.json`);
  if (!requirements.some((r) => r.providerKey === slug)) err(`app slug "${slug}" expected a requiredConnections providerKey "${slug}"`);
  if (app.ownerOrg && app.ownerOrg.slug !== slug) err(`ownerOrg.slug "${app.ownerOrg.slug}" ≠ app slug (convention: ownerOrg.slug === app slug)`);
  if (!errors.some((e) => e.startsWith("app slug"))) ok(`slug "${slug}" consistent across app ↔ skill ↔ connection ↔ routes`);
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------
for (const c of checks) console.log(`✓ ${c}`);
if (errors.length) {
  console.error(`\n✗ ${errors.length} violation(s):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`\n✓ app-appointlet: ${checks.length} checks passed`);
