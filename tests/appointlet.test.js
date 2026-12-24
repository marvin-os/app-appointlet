"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { spawnSync } = require("child_process");

const CLI = path.join(__dirname, "..", "skills", "appointlet", "appointlet.js");
const ap = require(CLI);

function run(args, opts = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1", HTTPS_PROXY: "", HTTP_PROXY: "" }, ...opts });
}

function fakeResponse(status, body, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => h.get(String(k).toLowerCase()) ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

const CREATE_FLAGS = { org: "12345", service: "4242", bookable: "777", start: "2026-03-02T15:00:00Z", end: "2026-03-02T15:30:00Z", email: "jane@example.com", timezone: "America/New_York" };

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

test("parseArgs: positional, --flag value, --flag=value, boolean flags, repeatable --field, trailing --", () => {
  const { positional, flags } = ap.parseArgs(["bookings", "list", "--org", "1", "--status=active", "--all", "--json", "--field", "a=1", "--field=b=2", "--", "--not-a-flag"]);
  assert.deepEqual(positional, ["bookings", "list", "--not-a-flag"]);
  assert.equal(flags.org, "1");
  assert.equal(flags.status, "active");
  assert.equal(flags.all, true);
  assert.equal(flags.json, true);
  assert.deepEqual(flags.field, ["a=1", "b=2"]);
});

test("parseArgs: a value flag given last without a value becomes true", () => {
  const { flags } = ap.parseArgs(["bookings", "cancel", "x", "--message"]);
  assert.equal(flags.message, true);
});

// ---------------------------------------------------------------------------
// headers / url — the sentinel is the only credential ever sent
// ---------------------------------------------------------------------------

test("baseHeaders: Bearer proxy-internal sentinel, JSON accept, descriptive User-Agent; no version prefix on API", () => {
  const h = ap.baseHeaders();
  assert.equal(h.Authorization, "Bearer proxy-internal");
  assert.equal(h.Accept, "application/json");
  assert.match(h["User-Agent"], /MarvinOS-Appointlet/);
  assert.equal(ap.API, "https://api.appointlet.com");
});

test("withQuery: drops empty / undefined / false params", () => {
  assert.equal(ap.withQuery("https://api.appointlet.com/bookings", { organization: 1, status: undefined, x: "", y: false }), "https://api.appointlet.com/bookings?organization=1");
});

// ---------------------------------------------------------------------------
// input builders
// ---------------------------------------------------------------------------

test("buildBookingsQuery: organization required; filters map to Appointlet's DRF-style params", () => {
  assert.deepEqual(ap.buildBookingsQuery({ org: "12345" }), { organization: "12345" });
  assert.deepEqual(
    ap.buildBookingsQuery({ org: "12345", bookable: "777", service: "4242", status: "cancelled", "start-gte": "2026-03-01", "start-lte": "2026-03-31T23:59:59Z", email: "jane@example.com", search: "Acme" }),
    { organization: "12345", bookable: "777", service: "4242", status: "cancelled", start__gte: "2026-03-01", start__lte: "2026-03-31T23:59:59Z", email: "jane@example.com", search: "Acme" }
  );
  assert.throws(() => ap.buildBookingsQuery({}), /missing <--org>/);
  assert.throws(() => ap.buildBookingsQuery({ org: "1", status: "done" }), /active, cancelled, pending, declined/);
  assert.throws(() => ap.buildBookingsQuery({ org: "1", "start-gte": "yesterday" }), /ISO-8601/);
  assert.throws(() => ap.buildBookingsQuery({ org: "1", "start-gte": "2026-04-01", "start-lte": "2026-03-01" }), /must not be after/);
  assert.throws(() => ap.buildBookingsQuery({ org: "1", email: "nope" }), /email address/);
  assert.throws(() => ap.buildBookingsQuery({ org: "1 2" }), /not an id/);
});

test("parseFieldFlags: slug=value pairs (values may contain =)", () => {
  assert.deepEqual(ap.parseFieldFlags(undefined), {});
  assert.deepEqual(ap.parseFieldFlags("company=Acme"), { company: "Acme" });
  assert.deepEqual(ap.parseFieldFlags(["company=Acme", "note=a=b"]), { company: "Acme", note: "a=b" });
  assert.throws(() => ap.parseFieldFlags(["=x"]), /slug=value/);
  assert.throws(() => ap.parseFieldFlags(["bad slug=x"]), /letters, digits/);
  assert.throws(() => ap.parseFieldFlags([true]), /slug=value/);
});

test("buildBookingCreateBody: flags → body with integer ids and {slug: value} fields; base merged; validation", () => {
  const body = ap.buildBookingCreateBody({ ...CREATE_FLAGS, field: ["company=Acme"] });
  assert.deepEqual(body, { organization: 12345, service: 4242, bookable: 777, start: "2026-03-02T15:00:00Z", end: "2026-03-02T15:30:00Z", email: "jane@example.com", timezone: "America/New_York", fields: { company: "Acme" } });
  const merged = ap.buildBookingCreateBody({ email: "bob@example.com", field: "phone=1" }, { ...body, fields: { company: "Acme" } });
  assert.equal(merged.email, "bob@example.com");
  assert.deepEqual(merged.fields, { company: "Acme", phone: "1" });
  assert.deepEqual(ap.buildBookingCreateBody(CREATE_FLAGS).fields, {});
  assert.throws(() => ap.buildBookingCreateBody({ ...CREATE_FLAGS, timezone: undefined }), /timezone is required/);
  assert.throws(() => ap.buildBookingCreateBody({ ...CREATE_FLAGS, email: "nope" }), /email/);
  assert.throws(() => ap.buildBookingCreateBody({ ...CREATE_FLAGS, start: "3pm" }), /ISO-8601/);
  assert.throws(() => ap.buildBookingCreateBody({ ...CREATE_FLAGS, end: "2026-03-02T14:00:00Z" }), /start must be before end/);
  assert.throws(() => ap.buildBookingCreateBody(CREATE_FLAGS, { fields: [] }), /fields must be an object/);
});

test("buildMessageBody / buildRescheduleBody", () => {
  assert.deepEqual(ap.buildMessageBody({}), {});
  assert.deepEqual(ap.buildMessageBody({ message: "Sorry" }), { message: "Sorry" });
  assert.throws(() => ap.buildMessageBody({ message: "" }), /missing <--message>/);
  assert.deepEqual(ap.buildRescheduleBody({ start: "2026-03-03T15:00:00Z", end: "2026-03-03T15:30:00Z", message: "moved" }), { start: "2026-03-03T15:00:00Z", end: "2026-03-03T15:30:00Z", message: "moved" });
  assert.throws(() => ap.buildRescheduleBody({ start: "2026-03-03T15:00:00Z" }), /--end is required/);
  assert.throws(() => ap.buildRescheduleBody({ start: "2026-03-03T16:00:00Z", end: "2026-03-03T15:30:00Z" }), /start must be before end/);
});

test("buildWebhookBody: organization + https url required; extra keys pass through", () => {
  assert.deepEqual(ap.buildWebhookBody({ org: "12345", url: "https://example.com/h" }, { events: ["booking.created"] }), { events: ["booking.created"], organization: 12345, url: "https://example.com/h" });
  assert.throws(() => ap.buildWebhookBody({ url: "https://example.com/h" }), /--org is required/);
  assert.throws(() => ap.buildWebhookBody({ org: "1" }), /--url is required/);
  assert.throws(() => ap.buildWebhookBody({ org: "1", url: "http://example.com/h" }), /https:\/\//);
});

// ---------------------------------------------------------------------------
// Link pagination
// ---------------------------------------------------------------------------

test("parseNextLink: rel=next on the API host is followed verbatim; other rels / hosts are not", () => {
  const next = "https://api.appointlet.com/bookings?organization=1&page=2";
  assert.equal(ap.parseNextLink(`<${next}>; rel="next"`), next);
  assert.equal(ap.parseNextLink(`<https://api.appointlet.com/bookings?page=1>; rel="prev", <${next}>; rel=next`), next);
  assert.equal(ap.parseNextLink("/bookings?page=2; rel=\"next\""), null);
  assert.equal(ap.parseNextLink("</bookings?page=2>; rel=\"next\""), "https://api.appointlet.com/bookings?page=2");
  assert.equal(ap.parseNextLink(`<https://evil.example.com/x>; rel="next"`), null);
  assert.equal(ap.parseNextLink(`<${next}>; rel="prev"`), null);
  assert.equal(ap.parseNextLink(null), null);
});

// ---------------------------------------------------------------------------
// retry policy
// ---------------------------------------------------------------------------

test("retryDelayMs: Retry-After seconds / HTTP-date honoured, bounded; exponential fallback", () => {
  const policy = { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 20000 };
  assert.equal(ap.retryDelayMs(1, "3", policy), 3000);
  assert.equal(ap.retryDelayMs(1, "120", policy), 20000); // capped
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(ap.retryDelayMs(1, "Thu, 01 Jan 2026 00:00:05 GMT", policy, now), 5000);
  assert.equal(ap.retryDelayMs(1, undefined, policy), 1000);
  assert.equal(ap.retryDelayMs(2, null, policy), 2000);
  assert.equal(ap.retryDelayMs(3, "", policy), 4000);
  assert.equal(ap.retryDelayMs(1, "garbage", policy), 1000);
  assert.equal(ap.isRetryable(429), true);
  assert.equal(ap.isRetryable(503), true);
  assert.equal(ap.isRetryable(404), false);
});

test("request: retries 429 then succeeds, honouring Retry-After via injected sleep; surfaces the next link", async () => {
  const calls = [];
  const sleeps = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) return fakeResponse(429, { detail: "Request was throttled." }, { "Retry-After": "2" });
    return fakeResponse(200, [{ id: 1 }], { Link: '<https://api.appointlet.com/bookings?organization=1&page=2>; rel="next"' });
  };
  const res = await ap.request("GET", "/bookings", { query: { organization: 1 }, fetchImpl, sleep: async (ms) => sleeps.push(ms) });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.deepEqual(res.body, [{ id: 1 }]);
  assert.equal(res.next, "https://api.appointlet.com/bookings?organization=1&page=2");
  assert.deepEqual(sleeps, [2000]);
  assert.equal(calls[0].url, "https://api.appointlet.com/bookings?organization=1");
  assert.equal(calls[0].init.headers.Authorization, "Bearer proxy-internal");
  // an absolute next link on the API host is requested as-is
  const follow = await ap.request("GET", res.next, { fetchImpl: async (url) => (calls.push({ url }), fakeResponse(200, [])) });
  assert.equal(calls[calls.length - 1].url, res.next);
  assert.equal(follow.next, undefined);
});

test("request: gives up after maxAttempts on 5xx and returns the last failure", async () => {
  let n = 0;
  const fetchImpl = async () => (n++, fakeResponse(503, "<html>bad gateway</html>"));
  const res = await ap.request("GET", "/organizations", { fetchImpl, sleep: async () => {}, policy: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 } });
  assert.equal(res.ok, false);
  assert.equal(res.status, 503);
  assert.equal(res.attempts, 3);
  assert.equal(n, 3);
});

test("request: 4xx is not retried; JSON body sent with Content-Type; proxy hint surfaces; network errors throw code 3", async () => {
  let n = 0;
  const fetchImpl = async (url, init) => {
    n++;
    assert.equal(init.method, "PUT");
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(init.body), { message: "x" });
    return fakeResponse(407, "not json", { "X-MarvinOS-Proxy-Hint": "missing_secret" });
  };
  const res = await ap.request("PUT", "/bookings/1/cancel", { body: { message: "x" }, fetchImpl, sleep: async () => {} });
  assert.equal(n, 1);
  assert.equal(res.status, 407);
  assert.equal(res.proxyHint, "missing_secret");
  assert.deepEqual(res.body, { raw: "not json" });
  await assert.rejects(
    ap.request("GET", "/users/me", {
      fetchImpl: async () => {
        throw new Error("ECONNRESET");
      },
    }),
    (e) => e.code === 3 && /ECONNRESET/.test(e.message)
  );
});

test("classifyFailure: 401/407 → 4, 429/5xx → 6, 400/403/404 → 1 with DRF detail in the guidance", () => {
  assert.equal(ap.classifyFailure({ status: 407 }).code, 4);
  const auth = ap.classifyFailure({ status: 401, body: { detail: "Invalid token." } });
  assert.equal(auth.code, 4);
  // OAuth2 (Sign in with Appointlet): the fix is Connect / Reconnect on the App page, never a pasted credential.
  assert.match(auth.note, /Sign in with Appointlet/);
  assert.match(auth.note, /Reconnect/);
  assert.doesNotMatch(auth.note, /API key/i);
  assert.equal(ap.classifyFailure({ status: 429 }).code, 6);
  assert.equal(ap.classifyFailure({ status: 502 }).code, 6);
  const f = ap.classifyFailure({ status: 403, body: { detail: "You do not have permission to perform this action." } });
  assert.equal(f.code, 1);
  assert.match(f.note, /member/);
  const nf = ap.classifyFailure({ status: 404, body: { detail: "Not found." } });
  assert.equal(nf.code, 1);
  assert.match(nf.note, /Not found\./);
  assert.match(nf.note, /trailing slash/);
  assert.equal(ap.classifyFailure({ status: 400, body: { start: ["This field is required."] } }).code, 1);
});

// ---------------------------------------------------------------------------
// CLI end-to-end (offline: --help, --dry-run, usage errors, refused writes)
// ---------------------------------------------------------------------------

test("cli: --help exits 0 and documents every command", () => {
  const r = run(["--help"]);
  assert.equal(r.status, 0);
  for (const s of ["me", "orgs list", "orgs get", "services list", "services get", "bookables list", "bookables get", "bookables available-times", "fields list", "webhooks list", "webhooks create", "webhooks delete", "bookings list", "bookings get", "bookings count", "bookings create", "bookings cancel", "bookings confirm", "bookings reschedule", "--allow-write", "--dry-run"]) {
    assert.ok(r.stdout.includes(s), `help mentions ${s}`);
  }
});

test("cli: writes are refused without --allow-write (exit 5); --dry-run previews without sending", () => {
  const refused = run(["bookings", "cancel", "98765", "--message", "x"]);
  assert.equal(refused.status, 5);
  assert.match(refused.stderr, /--allow-write/);
  assert.equal(run(["webhooks", "delete", "5"]).status, 5);
  const dry = run(["bookings", "reschedule", "98765", "--start", "2026-03-03T15:00:00Z", "--end", "2026-03-03T15:30:00Z", "--message", "moved", "--dry-run", "--compact"]);
  assert.equal(dry.status, 0, dry.stderr);
  const out = JSON.parse(dry.stdout);
  assert.equal(out.dryRun, true);
  assert.equal(out.method, "PUT");
  assert.equal(out.url, "https://api.appointlet.com/bookings/98765/reschedule");
  assert.equal(out.headers.Authorization, "Bearer proxy-internal");
  assert.deepEqual(out.body, { start: "2026-03-03T15:00:00Z", end: "2026-03-03T15:30:00Z", message: "moved" });
  const del = run(["webhooks", "delete", "5", "--dry-run", "--compact"]);
  assert.equal(del.status, 0, del.stderr);
  assert.deepEqual(JSON.parse(del.stdout), { dryRun: true, method: "DELETE", url: "https://api.appointlet.com/webhooks/5", headers: ap.baseHeaders() });
});

test("cli: bookings create builds the body from flags / --file before any call; no trailing slashes anywhere", () => {
  const r1 = run(["bookings", "create", "--org", "12345", "--service", "4242", "--bookable", "777", "--start", "2026-03-02T15:00:00Z", "--end", "2026-03-02T15:30:00Z", "--email", "jane@example.com", "--timezone", "America/New_York", "--field", "company=Acme", "--dry-run", "--compact"]);
  assert.equal(r1.status, 0, r1.stderr);
  const out = JSON.parse(r1.stdout);
  assert.equal(out.url, "https://api.appointlet.com/bookings");
  assert.deepEqual(out.body, { organization: 12345, service: 4242, bookable: 777, start: "2026-03-02T15:00:00Z", end: "2026-03-02T15:30:00Z", email: "jane@example.com", timezone: "America/New_York", fields: { company: "Acme" } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "appointlet-"));
  const file = path.join(dir, "booking.json");
  fs.writeFileSync(file, JSON.stringify({ organization: 1, service: 2, bookable: 3, start: "2026-03-02T15:00:00Z", end: "2026-03-02T15:30:00Z", email: "a@b.co", timezone: "UTC", fields: { x: "y" } }));
  const r2 = run(["bookings", "create", "--file", file, "--email", "c@d.co", "--dry-run", "--compact"]);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(JSON.parse(r2.stdout).body.email, "c@d.co");
  assert.deepEqual(JSON.parse(r2.stdout).body.fields, { x: "y" });
  const r3 = run(["bookings", "create", "--org", "1", "--service", "2", "--bookable", "3", "--start", "2026-03-02T15:00:00Z", "--end", "2026-03-02T15:30:00Z", "--email", "a@b.co", "--allow-write"]);
  assert.equal(r3.status, 2);
  assert.match(r3.stderr, /timezone is required/);
  const r4 = run(["webhooks", "create", "--org", "1", "--url", "https://example.com/h", "--dry-run", "--compact"]);
  assert.equal(r4.status, 0, r4.stderr);
  assert.equal(JSON.parse(r4.stdout).url, "https://api.appointlet.com/webhooks");
  assert.deepEqual(JSON.parse(r4.stdout).body, { organization: 1, url: "https://example.com/h" });
});

test("cli: usage errors exit 2 with a helpful message", () => {
  assert.equal(run(["nope"]).status, 2);
  assert.equal(run(["bookings", "nope"]).status, 2);
  const r = run(["services", "list"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /missing <--org>/);
  const s = run(["bookings", "list", "--org", "1", "--status", "lost"]);
  assert.equal(s.status, 2);
  assert.match(s.stderr, /active, cancelled, pending, declined/);
  const a = run(["bookables", "available-times", "777"]);
  assert.equal(a.status, 2);
  assert.match(a.stderr, /missing <--service>/);
  const p = run(["bookings", "list", "--org", "1", "--max-pages", "x"]);
  assert.equal(p.status, 2);
  assert.match(p.stderr, /--max-pages must be an integer/);
  const b = run(["bookings", "get", "a/b"]);
  assert.equal(b.status, 2);
  assert.match(b.stderr, /not an id/);
});
