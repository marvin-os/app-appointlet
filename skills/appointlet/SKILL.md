---
name: appointlet
description: "Appointlet scheduling API — who am I, the organizations the connected user belongs to, meeting types (services), hosts (bookables) and their available times, booking form fields, webhooks, and bookings: list with filters (host, service, status, start window, attendee email, search), one booking, a count; create / confirm / cancel / reschedule bookings, create / delete webhooks. Use when the user asks what meetings are booked, who booked with whom, open slots for a host, or wants a booking made, moved, confirmed or cancelled. Writes are confirm-first. Auth (Sign in with Appointlet, OAuth2) is injected by the proxy — no token handling needed."
user-invocable: true
metadata:
  {
    "openclaw":
      {
        "emoji": "📅",
        "requires": { "bins": ["node"] },
        "install": [],
      },
  }
---

> **MarvinOS:** This skill runs inside the MarvinOS sandbox. Auth is injected
> on the wire by the `mbx-proxy` sidecar from the org's (or the user's own)
> Appointlet connection — **Sign in with Appointlet** (OAuth2 via
> `accounts.appointlet.com`; Appointlet issues no API keys). `appointlet.js`
> sends `Authorization: Bearer proxy-internal` — a non-secret sentinel — and
> the proxy swaps in the real access token on outbound HTTPS to
> `api.appointlet.com`, refreshing it when it expires. The real token never
> reaches the sandbox, by design.
>
> Consequences you MUST internalise:
>
> - NEVER ask the user to paste an access token, refresh token, Client secret
>   or any credential into chat, and never put a token in a header, env var or
>   file yourself — just run the commands below.
> - If there is no connection the proxy fails the request with HTTP **407**
>   whose JSON body has `errorCode: "missing_secret"` and a `remedy` carrying
>   the Connect link — that is the only real evidence of a missing connection.
>   The user clicks **Connect** on the **Appointlet App page** in MarvinOS and
>   signs in to Appointlet. That needs a one-time admin step first: an org
>   admin registers an OAuth application in Appointlet
>   (`accounts.appointlet.com/oauth2/applications/register/`) and pastes its
>   Client ID + Client secret into the App page's Set up step; if that has not
>   happened, say who the org admins are and offer to file the request.
>   `appointlet.js` prints the `X-MarvinOS-Proxy-Hint` header as `proxyHint`.
> - The connection acts as **one Appointlet user** (whoever signed in): `me`
>   says who, `orgs list` says which organizations that user belongs to.
>   Everything else is scoped by `--org <id>`, so if a list looks empty check
>   the org id and whose account is connected (the connection label usually
>   says).
> - Appointlet errors are DRF-style `{detail: "..."}` (or `{field: [msgs]}`
>   on 400) with a real HTTP status. **401** = token expired / revoked (exit 4
>   → Reconnect on the App page). **403** = the signed-in user is not a member of that
>   organization. **404** `{detail: "Not found."}` = no such id for this user
>   — also what you get for a path with a trailing slash. **429** / **5xx**
>   are retried automatically by the CLI (bounded, honouring `Retry-After`);
>   exit 6 means it gave up — wait, don't loop. Rate limits are not
>   documented by Appointlet.
> - There is **no official public Appointlet API documentation**. The shapes
>   below were established by inspection; when a response does not look like
>   the description, trust the response and print it raw (`--json`).
> - To find out whether it works: **just run the command.**

# appointlet

Read and manage Appointlet scheduling from the sandbox. The CLI is
dependency-free and runs with `node` from this skill's directory (the `dir:`
that `marvin-caps skills` prints for `appointlet`):

```bash
node appointlet.js <resource> <action> [args] [--flags]
node appointlet.js --help
```

## When to use

✅ "What meetings do we have booked this week?", "who booked a demo with
Sam?", "when is Sam free for a 30-minute intro on Tuesday?", "book Jane
for the onboarding call at 3pm Thursday", "move Jane's call to Friday",
"cancel the 10am with Acme and tell them why", "confirm the pending bookings",
"how many bookings did we get in March?", "what questions does our booking
form ask?", "add a webhook so our system hears about new bookings".

❌ Editing meeting types, availability rules, team members or branding (do
that in the Appointlet UI — the API this app uses reads them only), hosting
a webhook receiver (the app subscribes URLs; it does not receive), or
anything about calendars synced to Appointlet (Google / Outlook) — Appointlet
owns that link.

## Workflow

1. **Orient.** `me` says whose Appointlet account is connected. `orgs list` gives the
   organization ids everything else needs (`--org`). Then `services list
   --org <id>` (meeting types: `duration` in minutes, `manual_confirm`,
   `location_type`) and `bookables list --org <id>` (the hosts / members who
   can be booked). Keep the ids — bookings reference them.
2. **Bookings.** `bookings list --org <id>` with filters: `--bookable`,
   `--service`, `--status active|cancelled|pending|declined`,
   `--start-gte` / `--start-lte` (ISO-8601, the meeting start), `--email`
   (attendee), `--search`. One page by default; `--all` follows the
   `Link: rel="next"` header (bounded by `--max-pages`, default 20).
   `bookings count --org <id>` takes the same filters and is the cheap way to
   answer "how many". `bookings get <id>` has the nested `service`,
   `bookable`, `organization` and the answered `fields[]`
   (`field.kwargs.label` + `value`). `start` / `end` are **UTC**; `timezone`
   is the attendee's — convert when you quote times. A booking has
   `confirmed` and `canceled` booleans and no `updated_at`.
3. **Availability.** `bookables available-times <bookable id> --service <id>
   [--start <ISO> --end <ISO>] [--timezone <tz>]` lists open slots for that
   host and meeting type. The entry shape is inferred — print it and read the
   start times from it; use one of them verbatim as `--start` when creating.
4. **Form fields.** `fields list --org <id>` gives the booking form's field
   `slug`s (and `kind`, `kwargs.label`). Pass answers to `bookings create`
   as `--field <slug>=<value>` (repeatable).
5. **Writes** (see Safety): `bookings create|cancel|confirm|reschedule`,
   `webhooks create|delete`. Preview with `--dry-run`, confirm with the
   user, then run with `--allow-write`.

## Commands

```bash
# Me / organizations
node appointlet.js me
node appointlet.js orgs list
node appointlet.js orgs get <id>

# Services (meeting types) and bookables (hosts)
node appointlet.js services list --org <id>
node appointlet.js services get <id>
node appointlet.js bookables list --org <id>
node appointlet.js bookables get <id>
node appointlet.js bookables available-times <bookable id> --service <service id> [--start 2026-03-02] [--end 2026-03-06] [--timezone America/New_York]

# Booking form fields
node appointlet.js fields list --org <id>

# Bookings
node appointlet.js bookings list --org <id> [--bookable <id>] [--service <id>] [--status active|cancelled|pending|declined] \
       [--start-gte 2026-03-01T00:00:00Z] [--start-lte 2026-03-31T23:59:59Z] [--email jane@example.com] [--search Acme] [--all] [--max-pages 20]
node appointlet.js bookings get <id>
node appointlet.js bookings count --org <id> [same filters as list]
node appointlet.js bookings create --org <id> --service <id> --bookable <id> --start <ISO> --end <ISO> \
       --email jane@example.com --timezone America/New_York [--field company=Acme] [--field phone=+1555…] --dry-run
node appointlet.js bookings create ... --allow-write                       # WRITE
node appointlet.js bookings cancel <id> [--message "..."] --allow-write     # WRITE
node appointlet.js bookings confirm <id> [--message "..."] --allow-write    # WRITE (services with manual_confirm)
node appointlet.js bookings reschedule <id> --start <ISO> --end <ISO> [--message "..."] --allow-write   # WRITE

# Webhooks
node appointlet.js webhooks list --org <id>
node appointlet.js webhooks create --org <id> --url https://example.com/hooks/appointlet [--body '{json}'] --allow-write   # WRITE
node appointlet.js webhooks delete <id> --allow-write                      # WRITE
```

Flags: `--json` prints the raw API response where the CLI otherwise adds a
small summary (the paginated `bookings list` wrapper with `pages`, `count`,
`next`); `--compact` single-line JSON; `--dry-run` prints the exact request
(method, url, headers with the sentinel, body) without sending;
`--body '<json>'` / `--file <path>` give a raw body for the write commands
(flags override keys in it — useful for webhook options or booking fields
the flags do not cover).

Exit codes: `0` ok · `1` API error (400 validation, 403 not a member, 404) ·
`2` usage · `3` network · `4` auth (401/407 → Connect on the App page) ·
`5` refused write · `6` rate limited / Appointlet unavailable after retries.

## Safety — writes are confirm-first

Bookings are real meetings on real people's calendars, and Appointlet emails
the attendee and the host on create / cancel / reschedule. Nothing here is
idempotent — sending `bookings create` twice makes two bookings.

1. **Never run `bookings create`, `cancel`, `confirm`, `reschedule`,
   `webhooks create` or `webhooks delete` without the user's explicit ask.**
   The CLI refuses them (exit 5) unless `--allow-write` is given; only add it
   when the user asked for exactly that change. Use `--dry-run` first and
   echo the payload (who, which service, which host, start–end in the
   attendee's timezone) so there is a record.
2. **`bookings create`** needs `organization`, `service`, `bookable`,
   `start`, `end`, `email`, `timezone` and `fields` (`{slug: value}`; may be
   empty). Take `start` from `available-times`; set `end` = start +
   `service.duration` minutes. A service with `manual_confirm` lands the
   booking as pending until `bookings confirm`. If the call times out, run
   `bookings list --email <addr> --start-gte <day>` before re-sending so you
   do not double-book.
3. **`bookings cancel`** notifies the attendee; put the reason in
   `--message`. **`reschedule`** needs both `--start` and `--end` (same
   duration unless the user says otherwise). **`confirm`** only applies to
   pending bookings.
4. **Webhooks** — `webhooks create` subscribes a third-party URL to the
   organization's events; make sure the user owns that URL. Options beyond
   `url` are passed through verbatim via `--body` (their names are
   inferred — list an existing webhook first to copy its shape).
5. **Rate limits are undocumented.** The CLI retries 429 / 5xx with bounded
   backoff honouring `Retry-After`; on exit 6, wait rather than loop. Prefer
   `bookings count` or one filtered `bookings list --all` over many `get`s.

## Data source

The Appointlet app is also a **read-only data source**. When an org admin
turns on sync for an Appointlet connection, the platform's declared-source
engine reads `sources/appointlet/marvinos-source.json` (this repo) with the
connection's OAuth access token and copies what the signed-in user can see
into the warehouse dataset `t_<org>_appointlet` on every scheduled run:

| Table | Source | Publication |
|---|---|---|
| `organizations` | `GET /organizations` | snapshot by `id` |
| `services` | `GET /services` | snapshot by `id` |
| `bookables` | `GET /bookables` | snapshot by `id` |
| `fields` | `GET /fields` | snapshot by `id` |
| `webhooks` | `GET /webhooks` | snapshot by `id` |
| `bookings` | `GET /bookings`, following `Link: rel="next"` | snapshot by `id` (nested `service` / `bookable` / `organization` / `fields` land as JSON) |

The list calls run **without** `?organization=` — the declared engine cannot
fan out a parent's id into a query parameter (see README). If Appointlet
requires the filter those tables come back empty or unavailable; the CLI
(`--org`) is the reliable path until the platform supports it.

Prefer the warehouse tables for history, joins and "last 90 days" questions;
use this CLI for *now* (open slots, today's bookings) and for writes.

## Notes

- Paths have **no trailing slash** (`/bookings/` is a 404). The CLI gets
  this right; keep it in mind when reading raw URLs.
- Every id is a plain integer in the responses seen so far; the CLI accepts
  letters, digits, `-` and `_` so an opaque id would still pass.
- Booking fields: `id`, `timezone`, `email`, `start`, `end` (ISO UTC),
  `date_created`, `confirmed`, `canceled`, `conference_data`,
  `conference_provider`, `utm_*`, `payment_*`, `url`, nested
  `service{id,name,slug,duration,price,manual_confirm,location_type}`,
  `organization{id,name}`, `bookable{id,name,slug,timezone}`,
  `fields[{field{id,kind,slug,kwargs{label}}, value}]`.
- `bookings count` prints the response raw — its exact shape (`{count}` vs a
  bare number) is inferred.
- Output is JSON by default so it can be piped into further processing.
