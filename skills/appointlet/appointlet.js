#!/usr/bin/env node
"use strict";

/**
 * appointlet.js — minimal Appointlet scheduling API CLI (api.appointlet.com).
 *
 * Zero npm dependencies; uses Node's global `fetch` (Node 18+). Inside the
 * MarvinOS sandbox `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY` route every request
 * through the mbx-proxy sidecar, which swaps the
 * `Authorization: Bearer proxy-internal` sentinel for the vaulted Appointlet
 * OAuth2 access token (Sign in with Appointlet — Appointlet issues no API
 * keys). This script never sees or stores a token — do not add token
 * handling here.
 *
 * API facts this script leans on (no official public docs exist; established
 * by inspection — see README for what is confirmed vs inferred):
 *   - base URL https://api.appointlet.com, no version prefix, NO trailing
 *     slashes (`/bookings/` is a 404);
 *   - JSON over HTTPS; errors are DRF-style {detail: "..."};
 *   - every list except /organizations takes ?organization=<id>;
 *   - GET /bookings is paginated with an RFC-5988 Link header (rel="next");
 *     the other lists return one array;
 *   - rate limits are undocumented, so 429 / 5xx are retried with a
 *     Retry-After-aware, bounded backoff;
 *   - times are ISO-8601 UTC; bookings have no updated_at.
 *
 * Usage: node appointlet.js <resource> <action> [args] [--flags]   (see --help)
 */

const fs = require("fs");

const pkg = { name: "MarvinOS-Appointlet", version: "0.1.0" };

const API = "https://api.appointlet.com";
const AUTH_SENTINEL = "proxy-internal"; // swapped by mbx-proxy for the OAuth2 access token

const BOOKING_STATUSES = ["active", "cancelled", "pending", "declined"];
const DEFAULT_MAX_PAGES = 20;
const ISO_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Retry policy for 429 / 5xx: bounded attempts, Retry-After honoured but capped.
const RETRY = { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 20000 };

const HELP = `appointlet — Appointlet scheduling API CLI (auth injected by mbx-proxy)

Usage: node appointlet.js <resource> <action> [args] [--flags]

Me
  me                                         GET /users/me — the user behind the connected key

Organizations
  orgs list                                  Organizations the connected user belongs to
  orgs get <id>                              One organization

Services (meeting types)
  services list --org <id>                   Meeting types of an organization
  services get <id>                          One service

Bookables (hosts / members)
  bookables list --org <id>                  Hosts that can be booked in an organization
  bookables get <id>                         One bookable
  bookables available-times <id> --service <id> [--start <ISO>] [--end <ISO>] [--timezone <tz>]
                                             Open slots for a host + service (printed raw)

Fields (booking form)
  fields list --org <id>                     Form fields; slugs are the keys of --field on bookings create

Webhooks
  webhooks list --org <id>                   Webhook subscriptions of an organization
  webhooks create --org <id> --url <https://…> [--body '{json}' | --file hook.json] --allow-write
                                             WRITE: subscribe a URL (extra keys pass through verbatim)
  webhooks delete <id> --allow-write         WRITE: delete a subscription

Bookings
  bookings list --org <id> [--bookable <id>] [--service <id>] [--status active|cancelled|pending|declined]
                [--start-gte <ISO>] [--start-lte <ISO>] [--email <addr>] [--search <text>]
                [--all] [--max-pages ${DEFAULT_MAX_PAGES}]
                                             Bookings of an organization. One page by default; --all
                                             follows the Link: rel="next" header (bounded by --max-pages).
  bookings get <id>                          One booking with service, bookable and answered fields[]
  bookings count --org <id> [same filters]   Number of matching bookings (printed raw)
  bookings create --org <id> --service <id> --bookable <id> --start <ISO> --end <ISO> --email <addr>
                  --timezone <tz> [--field slug=value]... [--body '{json}' | --file b.json] --allow-write
                                             WRITE: create a booking (pick --start from available-times)
  bookings cancel <id> [--message "..."] --allow-write       WRITE: cancel
  bookings confirm <id> [--message "..."] --allow-write      WRITE: confirm a pending booking
  bookings reschedule <id> --start <ISO> --end <ISO> [--message "..."] --allow-write
                                             WRITE: move a booking

Conventions
  --allow-write  required for every write; only pass it when the user explicitly asked
  --dry-run      print the request that would be sent (method, url, body) and exit without calling
  --json         print the raw API response (this disables the small summaries the CLI adds, such
                 as counts around a paginated list)
  --compact      single-line JSON (default is pretty-printed)
  --body <json> / --file <path>   raw JSON body for the create / cancel / confirm / reschedule commands
                 (flags override keys in it)

Exit codes
  0 ok · 1 API error (400 validation, 403 not a member, 404) · 2 usage error · 3 network error ·
  4 auth (401/407: Sign in with Appointlet on the Appointlet App page) · 5 refused write (re-run with
  --allow-write only when the user explicitly asked) · 6 rate limited / Appointlet unavailable after
  ${RETRY.maxAttempts} attempts (429 / 5xx are retried automatically, honouring Retry-After)

Examples
  node appointlet.js me
  node appointlet.js orgs list
  node appointlet.js services list --org 12345
  node appointlet.js bookables available-times 777 --service 4242 --start 2026-03-02 --end 2026-03-06
  node appointlet.js bookings list --org 12345 --status active --start-gte 2026-03-01T00:00:00Z --all
  node appointlet.js bookings count --org 12345 --email jane@example.com
  node appointlet.js bookings create --org 12345 --service 4242 --bookable 777 \\
       --start 2026-03-02T15:00:00Z --end 2026-03-02T15:30:00Z --email jane@example.com \\
       --timezone America/New_York --field company=Acme --dry-run
  node appointlet.js bookings cancel 98765 --message "Sorry, need to move this" --allow-write
  node appointlet.js webhooks create --org 12345 --url https://example.com/hooks/appointlet --allow-write
`;

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set(["allow-write", "dry-run", "json", "compact", "all", "help", "h"]);
const REPEATABLE_FLAGS = new Set(["field"]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const push = (key, value) => {
    if (REPEATABLE_FLAGS.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = [];
      flags[key].push(value);
    } else flags[key] = value;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--([a-zA-Z][a-zA-Z0-9-]*)(?:=(.*))?$/.exec(a);
    if (!m) {
      positional.push(a);
      continue;
    }
    const key = m[1];
    if (m[2] !== undefined) {
      push(key, m[2]);
    } else if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
    } else if (i + 1 < argv.length && !/^--[a-zA-Z]/.test(argv[i + 1])) {
      push(key, argv[++i]);
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

class UsageError extends Error {
  constructor(msg) {
    super(msg);
    this.code = 2;
  }
}

function fail(msg, code = 2) {
  process.stderr.write(`appointlet: ${msg}\n`);
  process.exit(code);
}

function note(msg) {
  process.stderr.write(`appointlet: ${msg}\n`);
}

function str(v) {
  return v === undefined || v === true ? undefined : String(v);
}

function int(v, label, fallback) {
  if (v === undefined || v === true) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new UsageError(`${label} must be an integer`);
  return n;
}

function requireArg(v, label) {
  if (v === undefined || v === true || String(v).trim() === "") throw new UsageError(`missing <${label}>`);
  return String(v).trim();
}

function enc(s) {
  return encodeURIComponent(String(s));
}

/** An id as Appointlet uses it in paths and ?organization= (integer or opaque string; never empty). */
function requireId(v, label) {
  const s = requireArg(v, label);
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new UsageError(`${label} "${s}" is not an id (letters, digits, - and _ only)`);
  return s;
}

/** An id for a JSON body: integers stay integers (DRF primary keys), anything else is a string. */
function idValue(v, label) {
  const s = requireId(v, label);
  return /^\d+$/.test(s) ? Number(s) : s;
}

function requireOrg(flags) {
  return requireId(flags.org, "--org");
}

function requireIso(v, label) {
  const s = requireArg(v, label);
  if (!ISO_RE.test(s)) throw new UsageError(`${label} must be an ISO-8601 date or date-time (e.g. 2026-03-02T15:00:00Z)`);
  return s;
}

function optionalIso(v, label) {
  return v === undefined ? undefined : requireIso(v, label);
}

// ---------------------------------------------------------------------------
// pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Parse a JSON object from text; arrays and scalars are rejected. */
function parseJsonObject(text, label) {
  let v;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new UsageError(`${label}: invalid JSON (${e.message})`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new UsageError(`${label}: expected a JSON object`);
  return v;
}

/**
 * Query for GET /bookings and GET /bookings/count from flags: organization
 * (required) plus the optional filters. Validates the status enum and the
 * ISO windows client-side.
 */
function buildBookingsQuery(flags) {
  const q = { organization: requireOrg(flags) };
  if (flags.bookable !== undefined) q.bookable = requireId(flags.bookable, "--bookable");
  if (flags.service !== undefined) q.service = requireId(flags.service, "--service");
  const status = str(flags.status);
  if (status !== undefined) {
    if (!BOOKING_STATUSES.includes(status)) throw new UsageError(`--status must be one of ${BOOKING_STATUSES.join(", ")}`);
    q.status = status;
  }
  const gte = optionalIso(flags["start-gte"], "--start-gte");
  const lte = optionalIso(flags["start-lte"], "--start-lte");
  if (gte !== undefined) q.start__gte = gte;
  if (lte !== undefined) q.start__lte = lte;
  if (gte && lte && Date.parse(gte) > Date.parse(lte)) throw new UsageError("--start-gte must not be after --start-lte");
  const email = str(flags.email);
  if (email !== undefined) {
    if (!EMAIL_RE.test(email)) throw new UsageError("--email must be an email address");
    q.email = email;
  }
  const search = str(flags.search);
  if (search !== undefined) q.search = search;
  return q;
}

/** Parse repeated --field slug=value into {slug: value}. */
function parseFieldFlags(values) {
  const out = {};
  const list = values === undefined ? [] : Array.isArray(values) ? values : [values];
  for (const raw of list) {
    if (raw === true) throw new UsageError("--field needs slug=value");
    const s = String(raw);
    const eq = s.indexOf("=");
    if (eq < 1) throw new UsageError(`--field "${s}" must be slug=value`);
    const slug = s.slice(0, eq).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(slug)) throw new UsageError(`--field slug "${slug}" must be letters, digits, - or _`);
    out[slug] = s.slice(eq + 1);
  }
  return out;
}

/** Body for POST /bookings from flags (merged over a raw --body / --file object). */
function buildBookingCreateBody(flags, base) {
  const body = { ...(base || {}) };
  if (flags.org !== undefined) body.organization = idValue(flags.org, "--org");
  if (flags.service !== undefined) body.service = idValue(flags.service, "--service");
  if (flags.bookable !== undefined) body.bookable = idValue(flags.bookable, "--bookable");
  if (flags.start !== undefined) body.start = requireIso(flags.start, "--start");
  if (flags.end !== undefined) body.end = requireIso(flags.end, "--end");
  if (flags.email !== undefined) body.email = requireArg(flags.email, "--email");
  if (flags.timezone !== undefined) body.timezone = requireArg(flags.timezone, "--timezone");
  const fields = parseFieldFlags(flags.field);
  if (Object.keys(fields).length || body.fields === undefined) body.fields = { ...((base && base.fields) || {}), ...fields };
  for (const k of ["organization", "service", "bookable", "start", "end", "email", "timezone"]) {
    if (body[k] === undefined || body[k] === null || body[k] === "") throw new UsageError(`bookings create: ${k} is required (--${k === "organization" ? "org" : k})`);
  }
  if (!EMAIL_RE.test(String(body.email))) throw new UsageError("bookings create: email must be an email address");
  for (const k of ["start", "end"]) if (!ISO_RE.test(String(body[k]))) throw new UsageError(`bookings create: ${k} must be ISO-8601`);
  if (Date.parse(body.start) >= Date.parse(body.end)) throw new UsageError("bookings create: start must be before end");
  if (!body.fields || typeof body.fields !== "object" || Array.isArray(body.fields)) throw new UsageError("bookings create: fields must be an object of {slug: value}");
  return body;
}

/** Body for PUT /bookings/{id}/cancel and /confirm: {message?}. */
function buildMessageBody(flags, base) {
  const body = { ...(base || {}) };
  if (flags.message !== undefined) body.message = requireArg(flags.message, "--message");
  if (body.message !== undefined && typeof body.message !== "string") throw new UsageError("message must be a string");
  return body;
}

/** Body for PUT /bookings/{id}/reschedule: {start, end, message?}. */
function buildRescheduleBody(flags, base) {
  const body = buildMessageBody(flags, base);
  if (flags.start !== undefined) body.start = requireIso(flags.start, "--start");
  if (flags.end !== undefined) body.end = requireIso(flags.end, "--end");
  for (const k of ["start", "end"]) {
    if (body[k] === undefined || body[k] === "") throw new UsageError(`bookings reschedule: --${k} is required`);
    if (!ISO_RE.test(String(body[k]))) throw new UsageError(`bookings reschedule: ${k} must be ISO-8601`);
  }
  if (Date.parse(body.start) >= Date.parse(body.end)) throw new UsageError("bookings reschedule: start must be before end");
  return body;
}

/** Body for POST /webhooks: {organization, url, …}. */
function buildWebhookBody(flags, base) {
  const body = { ...(base || {}) };
  if (flags.org !== undefined) body.organization = idValue(flags.org, "--org");
  if (flags.url !== undefined) body.url = requireArg(flags.url, "--url");
  if (body.organization === undefined) throw new UsageError("webhooks create: --org is required");
  if (!body.url) throw new UsageError("webhooks create: --url is required");
  if (!/^https:\/\/\S+$/.test(String(body.url))) throw new UsageError("webhooks create: --url must be an https:// URL");
  return body;
}

/**
 * The rel="next" target of an RFC-5988 Link header, or null. Only an
 * absolute https URL on the API host is followed (defence against a
 * surprising header steering the sentinel elsewhere).
 */
function parseNextLink(header, api = API) {
  if (!header) return null;
  for (const part of String(header).split(",")) {
    const m = /<([^>]*)>\s*(.*)$/.exec(part.trim());
    if (!m) continue;
    const params = m[2];
    if (!/;\s*rel\s*=\s*"?next"?\s*(;|$)/i.test(params)) continue;
    const target = m[1].trim();
    let u;
    try {
      u = new URL(target, api);
    } catch {
      return null;
    }
    const base = new URL(api);
    if (u.protocol !== "https:" || u.host !== base.host) return null;
    return u.toString();
  }
  return null;
}

/**
 * Delay before retry `attempt` (1-based) of a 429 / 5xx. Honours a numeric
 * or HTTP-date Retry-After header, otherwise exponential backoff; always
 * bounded by RETRY.maxDelayMs.
 */
function retryDelayMs(attempt, retryAfter, policy = RETRY, now = Date.now()) {
  let ms;
  if (retryAfter !== undefined && retryAfter !== null && String(retryAfter).trim() !== "") {
    const s = String(retryAfter).trim();
    if (/^\d+$/.test(s)) ms = Number(s) * 1000;
    else {
      const t = Date.parse(s);
      if (!Number.isNaN(t)) ms = t - now;
    }
  }
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) ms = policy.baseDelayMs * 2 ** (attempt - 1);
  return Math.min(policy.maxDelayMs, Math.max(0, Math.round(ms)));
}

/** Is this response worth retrying (429 and 5xx; rate limits are undocumented so stay bounded)? */
function isRetryable(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Map a failed call to an exit code + guidance. 401/407 → 4 (connect /
 * reconnect Appointlet), exhausted 429/5xx → 6, everything else → 1.
 */
function classifyFailure(result) {
  const status = result && result.status;
  const detail = result && result.body && typeof result.body.detail === "string" ? result.body.detail : undefined;
  if (status === 407 || status === 401) {
    return { code: 4, note: "401/407 — no Appointlet connection (407 missing_secret) or the OAuth2 token expired / was revoked (401). Ask the user to click Connect (or Reconnect) on the Appointlet App page in MarvinOS — Sign in with Appointlet. Never ask for a token or credential in chat." };
  }
  if (status === 429) return { code: 6, note: "429 — still rate limited after retries (Appointlet does not document its limits). Wait before retrying; do not loop." };
  if (status >= 500) return { code: 6, note: `${status} — Appointlet is unavailable after ${RETRY.maxAttempts} attempts. Retry later; reads are safe to repeat, check with bookings get before re-sending a write.` };
  if (status === 403) return { code: 1, note: `403 ${detail || "forbidden"} — the signed-in Appointlet user is not a member of that organization (or lacks the role for this action). Check orgs list.` };
  if (status === 404) return { code: 1, note: `404 ${detail || "Not found."} — no such id visible to this user. Remember: no trailing slash on paths, and ids come from the matching list command.` };
  if (status === 400) return { code: 1, note: `400 ${detail || "validation error"} — Appointlet rejected the request body / query (DRF field errors are in the JSON above, keyed by field name).` };
  return { code: 1 };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function baseHeaders() {
  return {
    Authorization: `Bearer ${AUTH_SENTINEL}`,
    Accept: "application/json",
    "User-Agent": `${pkg.name}/${pkg.version}`,
  };
}

function withQuery(url, params) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "" || v === false) continue;
    u.searchParams.set(k, String(v));
  }
  return u.toString();
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One API call with bounded retries on 429 / 5xx. Resolves to
 * {ok, status, url, body, next?, proxyHint?, attempts}; never throws on
 * HTTP errors. Throws {code: 3} on a network failure. `path` may be an
 * absolute URL on the API host (a Link rel="next" target). `fetchImpl` /
 * `sleep` are injectable for tests.
 */
async function request(method, path, { query, body, fetchImpl = fetch, sleep = sleepMs, policy = RETRY, onRetry } = {}) {
  const url = withQuery(/^https:\/\//.test(path) ? path : `${API}${path}`, query);
  const init = { method, headers: baseHeaders() };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let attempt = 0;
  for (;;) {
    attempt++;
    let res;
    try {
      res = await fetchImpl(url, init);
    } catch (e) {
      const err = new Error(`network error calling ${url}: ${e.message}`);
      err.code = 3;
      throw err;
    }
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    const getHeader = (k) => (res.headers && typeof res.headers.get === "function" ? res.headers.get(k) : null);
    const hint = getHeader("x-marvinos-proxy-hint");
    const next = parseNextLink(getHeader("link"));
    const result = { ok: res.ok, status: res.status, url, body: data, attempts: attempt, ...(next ? { next } : {}), ...(hint ? { proxyHint: hint } : {}) };
    if (res.ok || !isRetryable(res.status) || attempt >= policy.maxAttempts) return result;
    const retryAfter = getHeader("retry-after");
    const delay = retryDelayMs(attempt, retryAfter, policy);
    if (onRetry) onRetry({ status: res.status, attempt, delay, retryAfter });
    await sleep(delay);
  }
}

/** CLI wrapper: run the request, print + exit on failure, return the whole result on success. */
async function callRaw(method, path, opts = {}) {
  let result;
  try {
    result = await request(method, path, {
      ...opts,
      onRetry: ({ status, attempt, delay }) => note(`${status} on attempt ${attempt} — retrying in ${delay} ms`),
    });
  } catch (e) {
    if (e.code === 3) fail(e.message, 3);
    throw e;
  }
  if (!result.ok) {
    const { ok, attempts, next, ...err } = result;
    process.stderr.write(JSON.stringify(err, null, 2) + "\n");
    const c = classifyFailure(result);
    if (c.note) note(c.note);
    process.exit(c.code);
  }
  return result;
}

async function call(method, path, opts = {}) {
  return (await callRaw(method, path, opts)).body;
}

// ---------------------------------------------------------------------------
// output + input
// ---------------------------------------------------------------------------

function print(data, flags) {
  process.stdout.write(flags.compact ? JSON.stringify(data) + "\n" : JSON.stringify(data, null, 2) + "\n");
}

function readInput(spec) {
  if (spec === "-") return fs.readFileSync(0, "utf8");
  try {
    return fs.readFileSync(spec, "utf8");
  } catch (e) {
    throw new UsageError(`cannot read ${spec}: ${e.message}`);
  }
}

/** Raw body from --body '<json>' or --file <path>, or undefined. */
function rawBodyFromFlags(flags, label) {
  if (flags.body !== undefined && flags.file !== undefined) throw new UsageError(`${label}: pass either --body or --file, not both`);
  if (flags.body !== undefined) return parseJsonObject(requireArg(flags.body, "--body"), `${label}: --body`);
  if (flags.file !== undefined) return parseJsonObject(readInput(requireArg(flags.file, "--file")), `${label}: --file`);
  return undefined;
}

function requireWrite(flags, what) {
  if (flags["dry-run"]) return;
  if (!flags["allow-write"]) {
    fail(`${what} changes the Appointlet account — re-run with --allow-write only if the user explicitly asked for this change (or --dry-run to preview)`, 5);
  }
}

function dryRun(method, path, body, flags, query) {
  print({ dryRun: true, method, url: withQuery(`${API}${path}`, query), headers: { ...baseHeaders(), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, ...(body !== undefined ? { body } : {}) }, flags);
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

async function cmdMe(pos, flags) {
  print(await call("GET", "/users/me"), flags);
}

async function cmdOrgsList(pos, flags) {
  print(await call("GET", "/organizations"), flags);
}

async function cmdOrgsGet(pos, flags) {
  const id = requireId(pos[2], "organization id");
  print(await call("GET", `/organizations/${enc(id)}`), flags);
}

async function cmdServicesList(pos, flags) {
  print(await call("GET", "/services", { query: { organization: requireOrg(flags) } }), flags);
}

async function cmdServicesGet(pos, flags) {
  const id = requireId(pos[2], "service id");
  print(await call("GET", `/services/${enc(id)}`), flags);
}

async function cmdBookablesList(pos, flags) {
  print(await call("GET", "/bookables", { query: { organization: requireOrg(flags) } }), flags);
}

async function cmdBookablesGet(pos, flags) {
  const id = requireId(pos[2], "bookable id");
  print(await call("GET", `/bookables/${enc(id)}`), flags);
}

async function cmdBookablesAvailableTimes(pos, flags) {
  const id = requireId(pos[2], "bookable id");
  const query = { service: requireId(flags.service, "--service") };
  const start = optionalIso(flags.start, "--start");
  const end = optionalIso(flags.end, "--end");
  if (start !== undefined) query.start = start;
  if (end !== undefined) query.end = end;
  const timezone = str(flags.timezone);
  if (timezone !== undefined) query.timezone = timezone;
  print(await call("GET", `/bookables/${enc(id)}/available_times`, { query }), flags);
}

async function cmdFieldsList(pos, flags) {
  print(await call("GET", "/fields", { query: { organization: requireOrg(flags) } }), flags);
}

async function cmdWebhooksList(pos, flags) {
  print(await call("GET", "/webhooks", { query: { organization: requireOrg(flags) } }), flags);
}

async function cmdWebhooksCreate(pos, flags) {
  const body = buildWebhookBody(flags, rawBodyFromFlags(flags, "webhooks create"));
  requireWrite(flags, "webhooks create");
  if (flags["dry-run"]) return dryRun("POST", "/webhooks", body, flags);
  print(await call("POST", "/webhooks", { body }), flags);
}

async function cmdWebhooksDelete(pos, flags) {
  const id = requireId(pos[2], "webhook id");
  requireWrite(flags, "webhooks delete");
  if (flags["dry-run"]) return dryRun("DELETE", `/webhooks/${enc(id)}`, undefined, flags);
  const raw = await call("DELETE", `/webhooks/${enc(id)}`);
  print(Object.keys(raw).length ? raw : { deleted: id }, flags);
}

async function cmdBookingsList(pos, flags) {
  const query = buildBookingsQuery(flags);
  const maxPages = int(flags["max-pages"], "--max-pages", DEFAULT_MAX_PAGES);
  if (maxPages < 1) throw new UsageError("--max-pages must be ≥ 1");
  const bookings = [];
  let pages = 0;
  let result = await callRaw("GET", "/bookings", { query });
  for (;;) {
    pages++;
    const rows = Array.isArray(result.body) ? result.body : Array.isArray(result.body.results) ? result.body.results : [];
    bookings.push(...rows);
    if (!flags.all || !result.next) break;
    if (pages >= maxPages) {
      note(`stopped after ${maxPages} page(s) with a next link still present — raise --max-pages or narrow the filters`);
      break;
    }
    result = await callRaw("GET", result.next);
  }
  if (flags.json && !flags.all) return print(result.body, flags);
  const { organization, ...filters } = query;
  print({ organization, ...filters, pages, count: bookings.length, bookings, next: result.next || null }, flags);
}

async function cmdBookingsGet(pos, flags) {
  const id = requireId(pos[2], "booking id");
  print(await call("GET", `/bookings/${enc(id)}`), flags);
}

async function cmdBookingsCount(pos, flags) {
  const query = buildBookingsQuery(flags);
  print(await call("GET", "/bookings/count", { query }), flags);
}

async function cmdBookingsCreate(pos, flags) {
  const body = buildBookingCreateBody(flags, rawBodyFromFlags(flags, "bookings create"));
  requireWrite(flags, "bookings create");
  if (flags["dry-run"]) return dryRun("POST", "/bookings", body, flags);
  const raw = await call("POST", "/bookings", { body });
  print(raw, flags);
  if (raw && raw.service && raw.service.manual_confirm && !raw.confirmed) note("this service needs manual confirmation — the booking is pending until `bookings confirm <id>`");
}

async function cmdBookingsCancel(pos, flags) {
  const id = requireId(pos[2], "booking id");
  const body = buildMessageBody(flags, rawBodyFromFlags(flags, "bookings cancel"));
  requireWrite(flags, "bookings cancel");
  if (flags["dry-run"]) return dryRun("PUT", `/bookings/${enc(id)}/cancel`, body, flags);
  print(await call("PUT", `/bookings/${enc(id)}/cancel`, { body }), flags);
}

async function cmdBookingsConfirm(pos, flags) {
  const id = requireId(pos[2], "booking id");
  const body = buildMessageBody(flags, rawBodyFromFlags(flags, "bookings confirm"));
  requireWrite(flags, "bookings confirm");
  if (flags["dry-run"]) return dryRun("PUT", `/bookings/${enc(id)}/confirm`, body, flags);
  print(await call("PUT", `/bookings/${enc(id)}/confirm`, { body }), flags);
}

async function cmdBookingsReschedule(pos, flags) {
  const id = requireId(pos[2], "booking id");
  const body = buildRescheduleBody(flags, rawBodyFromFlags(flags, "bookings reschedule"));
  requireWrite(flags, "bookings reschedule");
  if (flags["dry-run"]) return dryRun("PUT", `/bookings/${enc(id)}/reschedule`, body, flags);
  print(await call("PUT", `/bookings/${enc(id)}/reschedule`, { body }), flags);
}

const COMMANDS = {
  me: { "": cmdMe },
  orgs: { list: cmdOrgsList, get: cmdOrgsGet },
  services: { list: cmdServicesList, get: cmdServicesGet },
  bookables: { list: cmdBookablesList, get: cmdBookablesGet, "available-times": cmdBookablesAvailableTimes },
  fields: { list: cmdFieldsList },
  webhooks: { list: cmdWebhooksList, create: cmdWebhooksCreate, delete: cmdWebhooksDelete },
  bookings: {
    list: cmdBookingsList,
    get: cmdBookingsGet,
    count: cmdBookingsCount,
    create: cmdBookingsCreate,
    cancel: cmdBookingsCancel,
    confirm: cmdBookingsConfirm,
    reschedule: cmdBookingsReschedule,
  },
};

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const resource = positional[0];
  if (!resource || flags.help || flags.h || resource === "help") {
    process.stdout.write(HELP);
    return;
  }
  const group = COMMANDS[resource];
  if (!group) fail(`unknown command "${resource}" (see --help)`);
  const action = group[""] ? "" : positional[1];
  const fn = group[action];
  if (!fn) fail(`unknown action "${action || ""}" for ${resource} — expected one of ${Object.keys(group).join(", ")} (see --help)`);
  try {
    await fn(positional, flags);
  } catch (e) {
    if (e instanceof UsageError) fail(e.message, 2);
    throw e;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    fail(e && e.stack ? e.stack : String(e), 1);
  });
}

module.exports = {
  API,
  AUTH_SENTINEL,
  RETRY,
  BOOKING_STATUSES,
  UsageError,
  parseArgs,
  parseJsonObject,
  parseFieldFlags,
  buildBookingsQuery,
  buildBookingCreateBody,
  buildMessageBody,
  buildRescheduleBody,
  buildWebhookBody,
  parseNextLink,
  retryDelayMs,
  isRetryable,
  classifyFailure,
  baseHeaders,
  withQuery,
  request,
};
