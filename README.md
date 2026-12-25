# Appointlet App for MarvinOS

[Appointlet](https://www.appointlet.com) (api.appointlet.com) — scheduling
SaaS: meeting types, hosts, availability and bookings — in MarvinOS. Bundles
the `appointlet` skill (a dependency-free Node CLI,
`skills/appointlet/appointlet.js`, over the Appointlet REST API; reads
documented below, writes confirm-first), its connection recipe —
**Sign in with Appointlet** (OAuth2; Appointlet issues no API keys), which
also declares the Appointlet identity provider itself — and the
`appointlet` **read-only data source** declaration
(`sources/appointlet/marvinos-source.json`: organizations, services,
bookables, fields, webhooks, bookings → `t_<org>_appointlet`).

> **No official public API documentation exists for Appointlet.** The
> endpoint shapes in this bundle were established by inspection of the API
> behind the Appointlet web app. See [Confirmed vs inferred](#confirmed-vs-inferred)
> below before relying on a detail; the CLI prints responses raw so a
> surprise is visible rather than hidden.

## What it covers

- **Me & organizations:** who the connection acts as (`GET /users/me`);
  the organizations that user belongs to — every other list is scoped by
  `?organization=<id>`.
- **Services & bookables:** meeting types (`duration`, `price`,
  `manual_confirm`, `location_type`) and the hosts / members that can be
  booked, plus a host's open slots for a service (`available_times`).
- **Fields & webhooks:** the booking form's fields (their `slug`s are the
  keys of a booking's answers) and the organization's webhook subscriptions.
- **Bookings:** list with filters (host, service, status
  `active|cancelled|pending|declined`, `start__gte` / `start__lte` window,
  attendee email, free-text search), following the `Link: rel="next"`
  header; one booking with its nested service / bookable / organization /
  answered fields; a count.
- **Writes (gated behind `--allow-write`, `--dry-run` to preview):**
  `bookings create|cancel|confirm|reschedule`, `webhooks create|delete`.
  Nothing is idempotent — creating twice books twice.

## Authentication — Sign in with Appointlet (OAuth2)

Appointlet has **no API keys**. Its REST API (`api.appointlet.com`) takes a
Bearer OAuth2 access token issued by Appointlet's account server
(`accounts.appointlet.com`, Django OAuth Toolkit): authorize
`https://accounts.appointlet.com/oauth2/authorize/`, token
`https://accounts.appointlet.com/oauth2/token/` (trailing slashes required
on these two, none on the API), authorization-code grant, confidential
client, no OIDC, **no scopes** (none are documented; the auth URL carries
no `scope`). The code exchange returns a `refresh_token`; refresh is the
standard `grant_type=refresh_token` with client id + secret in the POST
body. **This bundle declares all of that itself** — the recipe's oauth2
method carries an `oauth2` block (`provider: "appointlet"`, `authorizeUrl`,
`tokenUrl`, `refresh: { convention: "refresh_token" }`,
`allowEmptyScopes: true`) that the core skill-OAuth runtime interprets
(`idp-provider-registry.js` in
[`marvin-os/marvin`](https://github.com/marvin-os/marvin), concept
app-declared-oauth-provider-4e8b21d7). Nothing about Appointlet lives in
core. The recipe's `test` call (`GET /users/me`, `connectedAs: $.email`)
doubles as the "connected as" lookup after sign-in. Because the bundle is
ingested from GitHub (org tier, not platform-attested), its descriptor can
only drive flows against organization- or user-uploaded OAuth clients —
which is the only kind this app has.

There is no MarvinOS-platform client (`clientResolution.marvinosDefault:
false`), so connecting is two steps:

1. **Org admin, once — register an application in Appointlet** and store
   it as the org's `appointlet` OAuth client (the App page's **Set up**
   step; `connections/appointlet/marvinos-connection.json` prerequisite
   `org-oauth-client`, fields `client_id` / `client_secret`). While signed
   in to Appointlet open
   <https://accounts.appointlet.com/oauth2/applications/register/>:
   - Name: `MarvinOS`
   - keep the generated Client id / Client secret — **copy the secret now,
     it is shown only once**
   - Client type: **Confidential**
   - Authorization grant type: **Authorization code**
   - Redirect uris: the MarvinOS redirect URL shown on the App page's Set
     up step (`https://auth-<env>.marvinos.ai/connect/oauth/callback/appointlet`)
   - Algorithm: **No OIDC support**
   - Save, then paste Client ID + Client secret into MarvinOS.
   A user may upload their own client instead (`allowUserOverride`).
2. **Member — Connect.** On the Appointlet App page click Connect, sign in
   to Appointlet, authorize. The connection acts as that Appointlet user and
   sees every organization the user belongs to; shared org-wide by default
   or per user. The access + refresh tokens are vaulted; `mbx-proxy` injects
   `Authorization: Bearer <token>` on the wire and refreshes it, the CLI
   sends the `Authorization: Bearer proxy-internal` sentinel and never
   handles a token. The connection test is
   `GET https://api.appointlet.com/users/me`.

Errors are DRF-style `{"detail": "..."}` (field errors as
`{"<field>": ["..."]}` on 400). 401 → token expired / revoked → Reconnect
(exit 4); 403 → the signed-in user is not a member of that organization;
404 `{"detail": "Not found."}` —
also what a trailing slash produces. Rate limits are **not documented**; the
CLI retries 429 and 5xx with bounded backoff honouring `Retry-After` (exit 6
when it gives up).

## Skill

`skills/appointlet/` — one route group, `baseUrl` `https://api.appointlet.com`
(no version prefix, **no trailing slashes** — `/bookings/` is a 404),
`auth: { type: "oauth", oauthName: "appointlet" }` (the `setup.oauth[]`
entry above, `scopes: []`). 19 endpoints are routed:

| Read | Write (confirm with the user first) |
|---|---|
| `GET /users/me` | `POST /bookings` |
| `GET /organizations`, `GET /organizations/{id}` | `PUT /bookings/{id}/cancel` |
| `GET /services?organization=`, `GET /services/{id}` | `PUT /bookings/{id}/confirm` |
| `GET /bookables?organization=`, `GET /bookables/{id}`, `GET /bookables/{id}/available_times?service=` | `PUT /bookings/{id}/reschedule` |
| `GET /fields?organization=` | `POST /webhooks` |
| `GET /webhooks?organization=` | `DELETE /webhooks/{id}` |
| `GET /bookings?organization=…` (Link-paginated), `GET /bookings/{id}`, `GET /bookings/count?organization=…` | |

CLI: `me` · `orgs list|get` · `services list|get` ·
`bookables list|get|available-times` · `fields list` ·
`webhooks list|create|delete` ·
`bookings list|get|count|create|cancel|confirm|reschedule`
(`node skills/appointlet/appointlet.js --help`).

## Data source

`app-manifest.json` declares
`dataSources: [{ source: "appointlet", connectionProviderKey: "appointlet", engine: "declared" }]`
and `sources/appointlet/marvinos-source.json` is the whole sync definition:
the platform's generic declared-source engine (no Appointlet code in the
core repo) reads it with the OAuth connection's access token (`auth: { scheme:
"bearer", token: "fields.token" }` — the virtual `token` field every
oauth2 recipe method exposes) as `Authorization: Bearer`. One run per connection (= per signed-in Appointlet user),
dataset `t_<org>_appointlet`, one scheduled snapshot per run:

| Table | Endpoint | Publication |
|---|---|---|
| `organizations` | `GET /organizations` | snapshot by `id` |
| `services` | `GET /services` | snapshot by `id` |
| `bookables` | `GET /bookables` | snapshot by `id` |
| `fields` | `GET /fields` | snapshot by `id` |
| `webhooks` | `GET /webhooks` | snapshot by `id` |
| `bookings` | `GET /bookings`, following `Link: rel="next"` until it stops | snapshot by `id` (nested `service`, `bookable`, `organization`, `fields[]` land as JSON columns) |

Not synced: `users/me`, the `/{id}` detail reads (the lists carry the same
rows), `available_times` (a live computation, not a record set),
`bookings/count`, and every write. The engine paces itself at 4 requests/s
with at most 2 in flight (Appointlet publishes no limits), retries 429/5xx
with backoff, and marks a table unavailable on a 4xx without failing the
rest of the run. Bookings carry no `updated_at`, so there is no incremental
filter — every run is a full snapshot.

### Limitation: per-organization lists

Every Appointlet list except `/organizations` expects `?organization=<id>`.
The declared-source schema (`source-declaration-schema.js`) supports a
one-level parent fan-out, but **only as a `{parent.<field>}` placeholder in
the child's `path`** (ManyCo uses it as `GET /payouts/{parent.id}`); resource
`query` values are literal strings with no substitution, and a child without
`{parent.<field>}` in its path is rejected (`path: must use {parent.id}`).
There is no documented nested route such as `/organizations/{id}/services`
to use instead, and a literal `query: {organization: "…"}` would bind the
declaration to one organization for every connection.

So the declaration lists `services`, `bookables`, `fields`, `webhooks` and
`bookings` **unfiltered**. Whether Appointlet answers an unfiltered list
with everything the user can see, an empty array, or a 400 is **not
confirmed**; in the last two cases those tables land empty / unavailable
while `organizations` still syncs, and the CLI (`--org <id>`) remains the
reliable path. The fix is a platform feature — `{parent.<field>}`
substitution in `query` (or a per-connection `config.<field>` in `query`) —
after which the per-org tables become `parent: {resource: "organizations",
field: "id"}` children with `query: {organization: "{parent.id}"}` and no
other change.

`node scripts/validate.js` checks the declaration with a faithful port of
`source-declaration-schema.js` (`marvin-os/marvin`); `node --test` pins the
read contract above.

### Webhooks (informational)

Appointlet can push booking events to a URL subscribed through
`POST /webhooks` (the skill creates / deletes subscriptions). **This app
does not host a webhook receiver**; the synced `bookings` table and
`bookings list --start-gte …` cover the same data by polling. The event names and payload shape are not documented
— list an existing webhook to copy its shape before creating one.

## Confirmed vs inferred

| Fact | Status |
|---|---|
| Base URL `https://api.appointlet.com`, no version prefix, no trailing slashes (`/bookings/` → 404) | confirmed |
| Auth `Authorization: Bearer <OAuth2 access token>` from `accounts.appointlet.com/oauth2/{authorize,token}/` (DOT; confidential client, authorization code, no OIDC, no documented scopes; `refresh_token` on the code exchange) | confirmed |
| Appointlet issues no API keys | confirmed |
| DRF-style errors `{"detail": "..."}`; 401 on a bad key; 404 `{"detail": "Not found."}` | confirmed |
| `GET /users/me`, `/organizations`, `/organizations/{id}` | confirmed |
| `GET /services`, `/bookables`, `/fields`, `/webhooks` take `?organization=<id>`; `/services/{id}`, `/bookables/{id}` | confirmed |
| `GET /bookables/{id}/available_times?service=<id>` — the slot entry shape and any `start` / `end` / `timezone` window params | **inferred** (passed through verbatim; printed raw) |
| `GET /bookings?organization=` filters `bookable`, `service`, `status=active\|cancelled\|pending\|declined`, `start__gte`, `start__lte`, `email`, `search` | param names **inferred** from DRF conventions and the web app's requests |
| `GET /bookings` pagination via RFC-5988 `Link` header `rel="next"`; other lists unpaginated | confirmed for bookings; "unpaginated" for the others is **inferred** from observed sizes (the declaration's `link` default follows a `Link` header if one appears) |
| `GET /bookings/count?organization=` — response shape (`{count}` vs bare number) | endpoint confirmed; shape **inferred** (printed raw) |
| Booking object fields (`id`, `timezone`, `email`, `start`, `end`, `date_created`, `confirmed`, `canceled`, `conference_*`, `utm_*`, `payment_*`, `url`, nested `service` / `organization` / `bookable` / `fields[]`); no `updated_at` | confirmed |
| `POST /bookings {organization, service, bookable, start, end, email, timezone, fields}` | confirmed shape; whether ids must be integers vs strings is **inferred** (the CLI sends integers when numeric) |
| `PUT /bookings/{id}/cancel`, `/confirm`, `/reschedule {start, end, message}` | confirmed paths; `message` optional is **inferred** |
| `POST /webhooks`, `DELETE /webhooks/{id}`; webhook body keys beyond `organization` + `url` | paths confirmed; extra keys / event names **unknown** |
| Rate limits | **unknown** — the CLI retries 429/5xx with bounded backoff; the sync runs at 4 req/s, 2 in flight |

## Hosts

`api.appointlet.com` only. `requires.apis: ["api.appointlet.com"]`.

## Layout

The root of this repository is laid out exactly like an in-tree
`apps/<slug>/` directory in [`marvin-os/marvin`](https://github.com/marvin-os/marvin)
(see `apps/README.md` there for the contract):

```
app-manifest.json                          # app metadata + OAuth authentication method (provider appointlet) + dataSources
skills/appointlet/
├── SKILL.md                               # agent instructions (YAML frontmatter)
├── marvinos-manifest.json                 # setup.oauth (appointlet client + setup guide) + routes[] (19 endpoints) + requiredConnections
└── appointlet.js                          # the CLI
connections/appointlet/
└── marvinos-connection.json               # connection recipe (oauth2 method declaring the appointlet IDP + org-oauth-client prerequisite, test call, guidance)
sources/appointlet/
└── marvinos-source.json                   # declared data source (read by the platform's declared engine over the OAuth token)
```

Everything else (`scripts/`, `tests/`, `.github/`, `package.json`, this
README, `LICENSE`) is repo tooling and is not part of the app bundle.

## GitHub-registered app

Like [`app-manyco`](https://github.com/marvin-os/app-manyco) and
[`app-tempstick`](https://github.com/marvin-os/app-tempstick), this
repository lives **outside** the core monorepo and is registered with
MarvinOS from GitHub: Admin → `/apps` → **Register from repository…** →
paste `https://github.com/marvin-os/app-appointlet` and pick the branch for
the environment. It contains no registry envelope — just the normal in-tree
layout.

### Branches

| Branch        | MarvinOS environment |
|---------------|----------------------|
| `development` | development          |
| `staging`     | staging              |
| `production`  | production           |

The three branches are kept **identical** (same commit) until the registry
supports per-environment refs. Promote by fast-forwarding:
`git checkout staging && git merge --ff-only development`.

## Local development loop

Symlink this checkout into a core `marvin` checkout so the existing linters,
aggregate builders and seeders see it as a normal app:

```bash
cd /path/to/marvin
ln -s ../../app-appointlet apps/appointlet   # adjust the relative path to where this repo lives
node scripts/connections/check-recipes.js   # recipe coverage
node scripts/build-apps-aggregate.js        # or whatever the current aggregate step is
```

Standalone checks (no core checkout needed):

```bash
npm run validate     # node scripts/validate.js — manifest + cross-file consistency + oauth2 descriptor + source declaration
npm test             # node --test — bundle auth shape (incl. the oauth2 descriptor + declared source), input builders, Link pagination, retry policy, failure classification, CLI dry runs
node skills/appointlet/appointlet.js --help
```

## License

MIT — see [LICENSE](LICENSE).
