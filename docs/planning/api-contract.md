# API Contract

API contract for `DmarcAnalyzerApp`.

**§0 is the authoritative list of what exists today**, generated from the Carter
modules in `src/api/Modules`. The numbered sections after it describe request and
response shapes and include **planned** endpoints that are not built yet — each
such section is marked. Where the two disagree, §0 and the code win.

> The dashboard section in particular was written before implementation and
> described a `/dashboard/*` namespace; what shipped is `/analytics/*`. It has
> been corrected, but treat unmarked detail in later sections as design intent.

## 0) Implemented endpoints

Auth model: all `/api/v1/*` routes require the `dmarc_session` cookie except the
public paths noted below. Role enforcement is `RoleAuthorizationMiddleware` +
route metadata, **deny-by-default**: an endpoint with no metadata requires agency
staff (`agency_admin` or `agency_analyst`).

- **staff** — default; admin + analyst.
- **admin** — `agency_admin` only (`RequireAgencyAdmin`).
- **any** — any authenticated role incl. `client_viewer` (`AllowClientViewer`);
  the service layer scopes the data by client grants.
- **public** — no session required.

### Auth and session
| Method | Path | Access |
|---|---|---|
| POST | `/auth/login` | public |
| POST | `/auth/register` | public — **first-run bootstrap only**, locked once a user exists |
| POST | `/auth/logout` | public |
| GET | `/auth/setup` | public — `{ requiresBootstrap }`; queries the DB, so a 200 also proves migrations ran (used as the container health probe) |
| GET | `/auth/providers` | public — which login front doors are enabled |
| GET | `/branding` | public — `{ name, logoUrl, accentColor, customized, showPoweredBy }`, the validated `Branding:*` brand the console renders |
| GET | `/auth/oidc/login` | public (external-temp scheme) |
| GET | `/auth/oidc/complete` | public (external-temp scheme) |
| GET | `/auth/me` | any |

### Clients, domains, users
| Method | Path | Access |
|---|---|---|
| GET | `/clients` | staff |
| GET | `/clients/{id}` | staff |
| POST | `/clients` | admin |
| PATCH | `/clients/{id}` | admin |
| GET | `/domains` | staff |
| GET | `/domains/{id}` | staff |
| POST | `/domains` | admin |
| PATCH | `/domains/{id}` | admin |
| GET | `/users` | admin |
| POST | `/users` | admin |
| PATCH | `/users/{id}` | admin |
| PUT | `/users/{id}/grants` | admin — sets a viewer's client grants |

### Report sources and sync
| Method | Path | Access |
|---|---|---|
| GET | `/report-sources` | staff |
| POST | `/report-sources` | admin |
| PATCH | `/report-sources/{id}` | admin |
| POST | `/report-sources/{id}/sync` | staff — manual trigger |
| GET | `/api-credentials` | admin |
| POST | `/api-credentials` | admin — issues, returns the token once |
| POST | `/api-credentials/{id}/revoke` | admin |
| POST | `/reports` | **machine credential only** (`report_ingest`) |
| GET | `/mailbox-health` | staff |
| GET | `/mailbox-sync-runs` | staff |

### Analytics
All accept `days` (relative window, default 30, clamped to 365). Windows anchor
to the **newest report** rather than wall-clock time, because backfilled
mailboxes lag. All are `any` — data is client-scoped in the service, and
cross-tenant ids return **404**, never 403.

| Method | Path | Purpose |
|---|---|---|
| GET | `/analytics/summary` | Compliance totals, daily trend, top failing domains, top reporters, dispositions, mailbox rollup (staff only for the mailbox block) |
| GET | `/analytics/domains` | Per-domain compliance, pass rates, **effective** DMARC policy (inherited from the organisational domain when the domain publishes none, with `dnsPolicyInheritedFrom` naming the source), enforcement status |
| GET | `/analytics/domains/{domainId}/drilldown` | Totals + trend for one domain |
| GET | `/analytics/domains/{domainId}/sources` | Per-source-IP aggregation, worst first |
| GET | `/analytics/domains/{domainId}/source-detail` | One source: evaluated DKIM×SPF combos, raw auth results, identifiers, reporters, trend. Requires `ip` (400 if missing) |
| GET | `/analytics/domains/{domainId}/enforcement` | Guided next policy step, rationale, `readyToAdvance`, blocking sources |
| GET | `/analytics/domains/{domainId}/records` | Live DNS DMARC/SPF records parsed tag-by-tag, compared against the observed `policy_published` |
| POST | `/analytics/domains/{domainId}/records/recheck` | **staff** — the same inspection with every lookup sent to DNS now rather than the cache; stores the fresh DMARC policy on the domain |
| GET | `/analytics/domains/{domainId}/mta-sts` | The domain's persisted MTA-STS state (record, policy file, MX coverage) — database only, no live lookups |
| POST | `/analytics/domains/{domainId}/mta-sts/recheck` | **staff** — runs the MTA-STS check live (DNS + HTTPS) and persists it; returns the updated state |
| GET | `/analytics/domains/{domainId}/tls-rpt` | TLS-RPT summary: sessions, success rate, failures by category/result-type/receiving MX, plus `record` — the live `_smtp._tls` TXT lookup (`found`/`missing`/`lookup_failed`/`invalid`, RFC 8460 §3), without which zero sessions is unreadable. Windows anchor to the newest **TLS** data the caller can see. Touches DNS, so unlike `mta-sts` it is not a pure database read |
| GET | `/analytics/domains/{domainId}/report-notes` | What the parser had to say about the domain's reports in the window: reports with warning- or error-level parse messages, newest first, capped at 100, each with organisation, report id, range, origin (`ingest`, or `backfill` when re-parsed later from the archive) and messages (`severity` + `text`). `includeInfo=true` also lists info-only reports. Counts reports in the window, with warnings, with info only, and **not recorded** — stored before messages were kept — so the panel can say what it cannot see. Same window anchor and tenant scoping as the other per-domain routes |
| GET | `/analytics/threats` | Sources with fully unauthenticated volume across visible domains. Accepts `limit` (default 100, max 500) |
| GET | `/analytics/hostnames` | Best-effort reverse DNS. Requires `ips` (comma-separated, max 100) |

### Hosted MTA-STS policies
| Method | Path | Access |
|---|---|---|
| GET | `/domains/{domainId}/mta-sts-policy` | any — the hosted policy (null when none) plus the CNAME/TXT publish instructions; client-scoped |
| PUT | `/domains/{domainId}/mta-sts-policy` | admin — upsert; the policy id bumps exactly when the rendered content changes. Audited |
| DELETE | `/domains/{domainId}/mta-sts-policy` | admin — stop hosting (the client's DNS records should be removed too). Audited |
| POST | `/clients/{clientId}/mta-sts-policy/apply` | admin — apply one policy shape to several of the client's active domains; per-domain outcomes (`created`/`updated`/`unchanged`) with each changed domain's TXT value. Audited |

Two anonymous routes exist **outside** `/api/v1` (same mechanism as
`/health/*`), in api, all and the dedicated `mta-sts` mode:
`GET /.well-known/mta-sts.txt` (the policy file, keyed on the Host header —
200 `text/plain` with `Cache-Control`, or a plain-text 404; HEAD supported;
never a redirect) and `GET /mta-sts/ask?domain=` (Caddy's on-demand-TLS gate —
200 to issue a certificate, 403 to refuse, 400 without the parameter).

### System and admin
| Method | Path | Access |
|---|---|---|
| GET | `/system/status` | any signed-in user — `service`, the resolved `mode`, `version` (the release number, or `unknown` if the build stamped none) and `revision` (the full commit SHA, null on a release build, `local` on a self-built image), plus `timestampUtc`. The console renders these at the foot of the sidebar. Deliberately not staff-only: a client viewer sees the commit too, because the version alone is what maps a build to a published advisory, so withholding only the revision buys nothing |
| POST | `/admin/database/migrate` | admin — applies pending EF migrations |
| GET | `/admin/audit-events` | admin — audit trail (`days`, `eventType` prefix, `actor`, `clientId`, `limit`). Read-only by design |
| GET | `/admin/retention/preview` | admin — what the next purge would delete, per client; deletes nothing |
| POST | `/admin/retention/purge` | admin — runs the purge now. Optional `batchSize` |
| GET | `/admin/config/export` | admin — the configuration artifact, as a JSON download. Refused with 409 when no credential encryption key is set, because the mailbox passwords in it would be plaintext; `allowPlaintextCredentials=true` overrides |
| GET | `/admin/config/import/preview` | admin — what an import would change; writes nothing |
| POST | `/admin/config/import` | admin — `mode` of `restore` (only into an install nothing has been added to: no clients of your own, no domains, no report sources) or `merge`. Additive: never deletes a row |
| GET | `/admin/backup/status` | admin — offload destination, last success, bucket versioning, whether credentials are protected |
| POST | `/admin/backup/offload` | admin — runs an offload pass now rather than waiting for the worker |
| GET | `/admin/mailbox-retention/preview` | admin — per source: cutoff, eligible messages, and which rule is suspending it; deletes nothing |
| POST | `/admin/mailbox-retention/purge` | admin — **irreversible**: expunges report mail past retention from the mailbox. Opt-in per source, suspended for any source serving a client under legal hold |
| GET | `/admin/report-backfill/preview` | admin — what a backfill of report-level fields from the report-mail archive would find: archived objects and their day range, reports stored before the fields existed, and how many certainly stay unrecorded (pushed sources, reports older than the archive). Writes nothing |
| GET | `/admin/report-backfill/status` | admin — the backfill's cursor row: `status` (`idle`/`requested`/`running`/`completed`/`failed`), `pass` (`collect`/`apply`), the resume key, counts, last error |
| POST | `/admin/report-backfill/run` | admin — queues a backfill for the worker (202 with the cursor row). 409 without an archive bucket, or while one is requested or running. A failed run resumes where it stopped. Audited |
| GET | `/alerts` | any — alert history (`days`, default 30); client-scoped for viewers |
| PATCH | `/alerts/{id}` | staff — triage: `status` of `open`, `acknowledged` or `closed` |
| POST | `/admin/alerts/evaluate` | admin — evaluates alert rules now |
| POST | `/admin/notifications/test` | admin — sends a test email. Requires `to` |
| GET | `/admin/digest/preview` | admin — renders digests without sending: `clientId` for that client's own digest, or `recipientId` for every mail that recipient would get, roll-up included. Optional `monthsAgo`. Returns `{ mails: [{ subject, text, html, isRollup, clientIds }] }` |
| GET | `/admin/digest/preview.html` | admin — the same, one mail (`index`, default 0) as `text/html`, for opening in a tab |
| GET | `/admin/digest/defaults` | staff — the instance's `Digest:*` attention triggers, which a client's overrides fall back to |
| POST | `/admin/digest/send` | admin — sends any due digest; mails already sent for the period are skipped |
| GET | `/notification-recipients` | staff — includes `digestDefaultMode` and `clientModes` (only the clients that differ from the default) |
| POST | `/notification-recipients` | admin — `clientId` null means several clients; optional `digestDefaultMode` (`rollup` \| `separate` \| `off`) and `clientModes` |
| PUT | `/notification-recipients/{id}/routing` | admin — replaces `digestDefaultMode` and every per-client mode; several-clients recipients only |
| DELETE | `/notification-recipients/{id}` | admin |
| GET | `/health/live`, `/health/ready` | public |

## 1) Conventions

- Base path: `/api/v1`
- Auth:
  - Agency UI/API: HTTP-only cookie session.
  - Client read-only: signed magic link token (JWT/HMAC + nonce), usually passed as query token or bearer-style header.
- Content type: `application/json`
- Time format: ISO-8601 UTC.
- Pagination:
  - Request: `page` (1-based), `pageSize` (default 50, max 500)
  - Response: `page`, `pageSize`, `totalItems`, `totalPages`, `items`
- Errors use a shared envelope.

Error envelope example:

```json
{
  "error": {
    "code": "validation_error",
    "message": "One or more fields are invalid.",
    "details": [
      { "field": "name", "message": "Name is required." }
    ],
    "traceId": "01HV..."
  }
}
```

## 2) Auth and Session

### POST `/auth/login`

Authenticate agency user and set session cookie.

Request:

```json
{
  "email": "admin@example.com",
  "password": "secret"
}
```

Response `200`:

```json
{
  "user": {
    "id": "usr_123",
    "email": "admin@example.com",
    "displayName": "Agency Admin",
    "role": "agency_admin"
  }
}
```

### POST `/auth/logout`

Invalidate current session cookie.

### GET `/auth/me`

Return current user profile and role.

### POST `/auth/password/reset-request`

Request password reset token.

### POST `/auth/password/reset-confirm`

Confirm password reset with token.

## 3) Clients

### GET `/clients`

List clients (agency scoped).

Filters:

- `q` (name/slug contains)
- `isActive` (`true|false`)

### POST `/clients`

Create client.

Request:

```json
{
  "name": "Acme Inc",
  "slug": "acme-inc",
  "isActive": true,
  "retentionMonths": 27,
  "timezone": "UTC"
}
```

### GET `/clients/{clientId}`
### PATCH `/clients/{clientId}`

`slug` is **not** accepted: it is set once at creation and immutable after, because a
configuration import matches clients on it and the domain list keys the "needs client"
flag off the default client's slug.

### DELETE `/clients/{clientId}`

Soft-delete/deactivate behavior is preferred over hard delete in MVP.

## 4) Domains

### GET `/domains`

List domains globally (with client ownership).

Filters:

- `clientId`
- `q` (domain contains)

### POST `/domains`

Create domain and assign owner client (global uniqueness enforced).

Request:

```json
{
  "name": "example.com",
  "clientId": "cl_123",
  "isActive": true
}
```

### PATCH `/domains/{domainId}`

Update domain settings or ownership transfer.

## 5) Mailbox Sources

### GET `/report-sources`

List report sources.

### POST `/report-sources`

Create source. `protocol` is `imap`, `pop3` or `s3` (all polled by the worker) or `api`
(pushed to; takes no `host`, `username` or `password`).

Each protocol takes its own field set and **refuses the others**, rather than storing
settings nothing will ever read:

| | `imap` / `pop3` | `s3` | `api` |
|---|---|---|---|
| Required | `host`, `port`, `username`, `password` | `s3Bucket` | — |
| Optional | `useTls` | `s3Prefix`, `s3Region`, `s3Endpoint`, `s3ForcePathStyle`, `username` + `password` | — |
| Refused | `s3*` | `host`, `port` | `host`, `port`, `username`, `password`, `s3*` |

On an `s3` source `username` is the access key id and `password` the secret access key.
Send **both or neither** — neither means the ambient credential chain (an instance role or
IRSA), and half a credential is refused because it looks configured and authenticates as
nobody.

Request:

```json
{
  "name": "Acme Reports Inbox",
  "protocol": "imap",
  "host": "imap.mailhost.tld",
  "port": 993,
  "useTls": true,
  "username": "dmarc@agency.tld",
  "password": "plain-on-wire-only-here",
  "defaultClientId": "cl_123",
  "isActive": true
}
```

Notes:

- Password is encrypted at rest server-side.
- One source may serve multiple clients through domain routing.
- Default ports are 993 for `imap` and 995 for `pop3` over TLS; `useTls=false` falls back
  to STARTTLS where the server offers it.
- A `pop3` mailbox must support UIDL. Without it there is no durable checkpoint, so the
  sync refuses rather than re-reading the whole mailbox on every pass; the refusal lands
  on the source's `mailbox-health` row.
- An `s3` source polls the whole prefix on every pass, so set `s3Prefix` on a bucket that
  holds anything besides reports. Objects may be bare report files or whole RFC822
  messages; each object is classified on its own content.

### PATCH `/report-sources/{sourceId}`
### DELETE `/report-sources/{sourceId}`

### POST `/report-sources/{sourceId}/sync`

Manual sync trigger for operations/testing. Returns sync summary payload immediately from execution.

Notes:

- Intended for operator use; steady-state sync is worker-scheduled.
- Mailbox processing is read-only (does not delete emails).

### POST `/report-sources/{sourceId}/test-connection`

Run connectivity/auth test.

### GET `/report-sources/{sourceId}/sync-runs`

List sync run history.

## 6) Ingestion and Sync

### GET `/mailbox-sync-runs`

List sync run history across report sources.

Filters:

- `reportSourceId` (optional)
- `limit` (optional, default server value)

### GET `/mailbox-health`

Operational health summary by report source.

Fields include:

- latest run status and error
- latest run counters (scanned/attachments/inserted/duplicates/parse failures,
  plus `tlsReportsInserted`/`tlsReportsSkippedAsDuplicate` — TLS reports share
  the mailbox and count separately). `attachmentsProcessed` counts every
  extracted report payload, TLS included; TLS parse failures fold into the one
  `parseFailures` counter, with the log line naming the format
- last success timestamp
- checkpoint values: `lastProcessedUid` + `lastProcessedUidValidity` on an IMAP source,
  `lastProcessedUidl` on a POP3 one, `lastProcessedObjectKey` on an S3 one. A source has
  exactly one of the three — they are an ordered integer, an opaque string and an object
  key, so the columns are not interchangeable
- polled sources only. A pushed (`api`) source has no mailbox, no sync run and no
  checkpoint, so it is excluded rather than listed as permanently never-synced

### Retention preview/purge response growth

`/admin/retention/preview` and `/admin/retention/purge` return the purge run
result, which now carries `tlsPolicyRowsDeleted`, `tlsIngestRowsDeleted` (per
client and as totals) and `tlsReportsDeleted` (the orphan sweep: report rows
whose every policy aged out, swept past the longest retention any client has).
In a **dry run** the orphan count reads 0 unless reports are already
policy-less — the policies it would delete still exist when the sweep counts.

### Report backfill

`/admin/report-backfill/*` fills the report-level columns that arrived with the
RFC 9990 work (`ReportFormat`, `np`, `testing`, `discovery_method`, `generator`,
`error`, a nullable `pct`, and the parser's messages) on reports stored before
those columns existed, by re-reading their mail from the report-mail archive
with the current parser. It reaches only what the archive holds — mailbox and S3
sources on installs with `Backup:ArchiveReportMail` on, within the archive's
lifecycle — so reports pushed to `POST /reports`, and reports from installs
without the archive, stay "not recorded"; `preview` says how many that is.

The run is queued for the worker (`202`), not executed in the request, and
`status` is how progress is read. Two passes: **collect** walks the archive and
stages what each copy says (copies of one report can be archived under
different days, one per mailbox that received it), **apply** writes a report
only once the whole archive has been seen and every copy of it agrees. Copies
that disagree leave the row unchanged and count as `ambiguous`. Copies archived
by a source other than the one whose row was stored, rows that already have a
format, and reports the database does not hold count as `skipped`; objects that
cannot be fetched or parsed count as `failed` and do not stop the run. It writes
**report-level columns only** — records, and historic `pass` dispositions stored
as `none`, are not rewritten.

Resumable at the object: the collect pass saves the last key it finished, a
restarted worker resumes after it, and a run that failed resumes on the next
`run` with its staged copies intact. A report already written has a format and
is skipped, which is what makes re-running safe. Counts are cumulative across a
resume. Backfilled rows carry `parseMessagesOrigin: backfill` and the re-parse
date, which the report-notes panel shows as "re-parsed on".

## 7) Reports and Records

> **Partially implemented.** Report data is currently read through the
> `/analytics/*` endpoints in §8; there are no `/reports` routes yet, and no
> upload endpoint (see the backlog's "report upload" item).

### GET `/reports`

List DMARC reports.

Filters:

- `clientId` (required for agency views except global admin screens)
- `domainId`
- `from` / `to` (report period)
- `sourceId`

Note:

- Report persistence is domain-anchored (`domain_id`) and globally unique domain name policy is enforced.

### GET `/reports/{reportId}`

Report header + aggregate summary.

### GET `/reports/{reportId}/records`

Get normalized DMARC records for a report.

Record details include full-fidelity auth result collections:

- `auth_results.dkim[]`
- `auth_results.spf[]`

Filters:

- `disposition`
- `spfAligned` (`true|false`)
- `dkimAligned` (`true|false`)

## 8) Analytics (implemented)

Replaces the `/dashboard/*` design in earlier revisions of this document. See §0
for the full list; shapes are defined by the DTOs in
`src/api/Application/Analytics/AnalyticsDtos.cs` and
`RecordInspectionDtos.cs`.

### GET `/analytics/summary?days=30`

Window is described by a `window` object (`days`, `beginUtc`, `endUtc`,
`anchoredToLatestData`). Returns:

- `totals` — `domains`, `activeDomains`, `reports`, `messages`,
  `compliantMessages`, `complianceRate`, `dkimPassRate`, `spfPassRate`,
  `failingSources`
- `trend[]` — `date`, `messages`, `compliant`, `failed`
- `topFailingDomains[]`, `topReporters[]`
- `dispositions` — `none`, `quarantine`, `reject`
- `mailboxes` — `total`, `healthy`, `failing`; **`null` for `client_viewer`**

### GET `/analytics/domains?days=30`

Per-domain rows including `publishedPolicy`, `publishedPct`, `dkimAlignment`,
`spfAlignment`, a compliance `status` (`aligned`/`issues`/`critical`/`no_data`)
and an `enforcementStatus`
(`enforced`/`ramping`/`spoofing`/`monitoring`/`no_data`).

### GET `/analytics/domains/{domainId}/enforcement?days=30`

Guided path to enforcement: `currentPolicy`, `currentPct`, `currentTesting`,
message/compliance totals, `recommendedPolicy`, `recommendedTesting`,
`recommendedAction`, `rationale`, `readyToAdvance`, `blockingSourceCount`, and
`blockingSources[]` (top 20 by failed volume), plus `evidence` and
`recordChange`.

The ladder is RFC 9989's: `p=none`, then `p=quarantine` with `t=y`, then an
enforced `p=quarantine`, then `p=reject`. **No step ever advises `pct=`** —
RFC 9989 Appendix A.6 retired the tag. `t=y` is both an input and an output:
under it a receiver applies one level below the stated policy (§4.7), so a
domain at `p=quarantine; t=y` is not enforcing quarantine, and dropping `t=y`
is a step of its own rather than a detail of the next one. `currentTesting`
reads the record that *applies* — an inherited policy carries its ancestor's
`t`.

`evidence` says what the verdict rests on: `messages`, `sources`, `reports`,
`daysWithData` (distinct UTC days carrying records, not the elapsed span) and
`firstSeenUtc`/`lastSeenUtc` (null when the window holds no data).

`recordChange` is the exact record to publish — `host` (`_dmarc.{domain}`),
`current` (the live record verbatim), `recommended`, `changedTags[]` and
`notes[]`. It is built by editing the live record, not by composing a new one:
`rua`, `ruf`, `sp`, `adkim`, `aspf`, `fo` and any unrecognized tag keep their
published value and position, and only the separators are normalized to `"; "`.
A published `pct=` is dropped, with a note — but only from a record a real step
produces: a `pct` to drop is **not** on its own a reason to offer one, since
"publish this" directly under "keep it in place and change nothing" contradicts
itself. Record inspection is where a stale `pct=` is reported.

An absent `p=` is read the way RFC 9989 §4.10.1 has receivers read it, which is
two different ways. With "at least one syntactically valid reporting URI" in
`rua=`, a receiver "MUST act as if a record containing `p=none` was retrieved",
so writing `p=none` into such a record publishes what is already applied and is
no more a step than dropping a `pct=`. Without that `rua=`, the receiver
"applies no DMARC processing" at all, and the same tag switches DMARC on — a
real step, offered as one.

`recordChange` is **null** whenever there is nothing honest to hand over — the
step moves neither `p` nor `t`, the lookup failed, the policy is inherited (the
record to edit belongs to the organisational domain and covers its siblings
too), or the live record is one that cannot be rewritten safely. That last case
is narrower than "malformed" and follows the tag-value syntax RFC 9989 §4.7
takes from RFC 6376 §3.2: a segment that is not `name=value`; a `v=` that is not
exactly `DMARC1` first in the list, which receivers ignore outright
(RFC 9989 §4.7); a **known tag published in the wrong case**, since tag names
are case-sensitive and a record carrying `RUA=` is a record receiving no
reports; or a **repeated tag name**, which invalidates the entire tag-list. In
each, editing the policy would hand back a record that looks repaired and is
not. Unknown tags are a different matter and pass through untouched — receivers
ignore them (RFC 9989 §4.8), so they cost nothing.

A guessed record would be pasted into a zone and fail silently, so none is
offered. The client has no reason field: where a step is due but no record came
back, the console names the possible causes rather than asserting one it cannot
tell apart.

### GET `/analytics/domains/{domainId}/records`

Live DNS inspection. `dmarc` and `spf` each carry a `status` of `found`,
`missing`, or `lookup_failed` (a failed lookup is deliberately distinct from a
missing record), the raw record, parsed tags, and an `issues[]` list. When
report data exists, `observed` plus a field-by-field `comparison[]` shows where
DNS and the reported policy disagree.

Lookups are cached for five minutes. `POST .../records/recheck` (staff only)
returns the same body with every lookup sent to DNS now — the domain's own
nameservers first, then the configured resolver — and writes the fresh DMARC
policy to the domain row the list views read.

Each `comparison[]` entry carries a `status` of `match`, `differs`, `inherited`,
or `not_reported`, plus an optional `note`. **Only `differs` is a finding.**
`inherited` means DNS publishes no such tag and the RFC derives it — this is
how an absent `sp` is reported, since a subdomain policy that is not published
cannot disagree with anything, and how an absent `np` is reported (RFC 9989
derives it from `sp`, then `p`). `not_reported` means the tag is published but
the reporter sent no value for it. A published `sp` weaker than `p` is a genuine
gap and surfaces in `dmarc.issues[]` rather than as a comparison difference.

The rows are `p`, `sp`, `pct`, `adkim`, `aspf`, `np` and `t`. `observed` carries
`pct`, `nonexistentSubdomainPolicy` and `testing` as nullable, plus
`reportFormat` (`rfc7489` or `rfc9990`; null on a report stored before the
format was recorded, in which case a null tag is "not recorded" rather than "not
sent", and the note says so):

- `pct`: an unpublished tag compares as 100 (its RFC 7489 default). An
  unreported one is `not_reported` — RFC 9990 removed `pct` from the report, so
  every conformant RFC 9990 report sends none, and no 100 is invented. A record
  that still publishes `pct=` while the newest report is RFC 9990 gets a
  `dmarc.issues[]` entry: RFC 9989 removed `pct` and replaced it with `t`.
- `np`: not published is `inherited`; not sent is `not_reported`; otherwise
  `match` or `differs`.
- `t`: not published compares as `n` (its fixed default). Not sent — every
  RFC 7489 report — is `not_reported`, and the note says which RFC the report
  follows.

`dmarc` also carries the live `testing`, `publicSuffixDomain` and
`nonExistentSubdomainPolicy` values (RFC 9989 `t=`, `psd=`, `np=`), null when
not published.

### GET `/analytics/domains/{domainId}/mta-sts`

The domain's MTA-STS state as last persisted by the worker's check pass —
deliberately a plain database read, because the full check includes an HTTPS
fetch. `checked: false` (with null fields) means the pass has not reached the
domain yet; that is a 200, not a 404, because the domain exists.

`dnsRecordStatus` is `found`, `missing`, `lookup_failed`, or `invalid` — the
last one is MTA-STS-specific: two or more `STSv1` records, or one senders
cannot parse, read as *no available policy* per RFC 8461 §3.1, which must not
be reported as `found`. There is no `inherited`: MTA-STS has no tree walk.

`fetchStatus` is `ok`, `redirected` (senders never follow redirects here),
`http_error`, `tls_failed`, `connect_failed`, `timeout`, or `too_large`, with
`fetchDetail` carrying the reason (certificate failures include the specific
validation error). `mxHosts[]` is the live MX at check time, each with
`matched` — null when the cross-check was not evaluable. After a failed
lookup the state holds the **last known** values; `lastCheckedAtUtc` still
advances.

The response also carries `readiness` — the testing→enforce promotion gate —
when (and only when) a policy is hosted here: `status` of `ready`, `not_ready`,
`insufficient_data` or `not_applicable` (already enforcing), the named
monitoring checks, the TLS-RPT evidence over a 14-day **wall-clock** window
(promotion is a decision about now, not about the newest data), and
`evidenceBasis` — `tls_rpt`, or `time_in_testing` for the 28-clean-day fallback
when no reporter covers the domain. Promotion itself is the ordinary
hosted-policy `PUT` with `mode: "enforce"`; there is no separate endpoint.

### POST `/analytics/domains/{domainId}/mta-sts/recheck`

Staff only. Runs the live check now (one TXT lookup; the policy fetch and MX
lookup only when a single valid record exists), persists the outcome under the
keep-last-known rules, and returns the same shape as the GET. A POST because it
triggers server-side outbound requests and rewrites stored state.

### GET `/analytics/threats?days=30&limit=100`

`totalFailedMessages`, `totalSources`, and `sources[]` of `(sourceIp, domain)`
pairs whose mail failed **both** DKIM and SPF, worst first, with dispositions
and first/last seen.

## 9) Alerts

> **Not implemented.** Target state for the *alert engine* backlog item.

### GET `/alerts/rules`
### POST `/alerts/rules`
### PATCH `/alerts/rules/{ruleId}`
### DELETE `/alerts/rules/{ruleId}`

Rule types (all shipped in the evaluator; this section describes only the
unbuilt rules *CRUD*):

- `failure_spike`
- `policy_regression`
- `mta_sts_policy_change`
- `mta_sts_broken`
- `mta_sts_mx_mismatch`

Scope:

- global default rules
- per-client overrides

### GET `/alerts/events`

List generated alert events.

Filters:

- `clientId`
- `ruleType`
- `severity`
- `status` (`open|acknowledged|closed`)

## 10) Notification Recipients and Digest

> **Not implemented.** Target state for the *email digest + SMTP relay* backlog item.

### GET `/notifications/recipients`
### POST `/notifications/recipients`
### PATCH `/notifications/recipients/{recipientId}`
### DELETE `/notifications/recipients/{recipientId}`

Supports both global recipients and per-client recipients.

### GET `/digests/schedules`
### POST `/digests/schedules`
### PATCH `/digests/schedules/{scheduleId}`

Default cadence: monthly.

### POST `/digests/run-now`

Queue immediate digest generation/sending.

## 11) Exports

> **Not implemented.** Target state for the *CSV/JSON export* backlog item.

### POST `/exports`

Create async export job.

Request:

```json
{
  "clientId": "cl_123",
  "format": "csv",
  "from": "2026-01-01T00:00:00Z",
  "to": "2026-01-31T23:59:59Z",
  "filters": {
    "domainId": "dom_123"
  }
}
```

Response `202`:

```json
{
  "exportJobId": "exp_123",
  "status": "queued"
}
```

### GET `/exports/{exportJobId}`

Get job status and artifact metadata.

### GET `/exports/{exportJobId}/download`

Download generated artifact if status is `completed`.

## 12) Magic Links (Client Read-Only)

> **Not implemented.** Target state for the *magic link access* backlog item.

### POST `/magic-links`

Create signed link.

Request:

```json
{
  "clientId": "cl_123",
  "expiresInDays": 7,
  "label": "April client review"
}
```

Response:

```json
{
  "id": "ml_123",
  "url": "https://app.example.tld/client-view?token=...",
  "expiresAt": "2026-04-30T12:00:00Z"
}
```

### GET `/magic-links`

List active/expired links.

### POST `/magic-links/{magicLinkId}/revoke`

Revoke by invalidating nonce.

## 13) PDF Reports

> **Not implemented.** Target state for the *branded PDF reports* backlog item.

### POST `/reports/pdf`

Generate branded PDF summary.

Request:

```json
{
  "clientId": "cl_123",
  "from": "2026-03-01T00:00:00Z",
  "to": "2026-03-31T23:59:59Z"
}
```

Response `202` with job id.

### GET `/reports/pdf/{jobId}`

Get render status and artifact link.

## 14) Admin and Ops

### GET `/admin/audit-events`

> **Implemented.** Filters are `days` (1–730, default 30), `eventType` (prefix
> match, so `client` finds `client.created` and `client.updated`), `actor` (email
> substring, case-insensitive), `clientId`, `limit` (1–1000, default 200) and
> `offset`. There is deliberately no write endpoint.

Returns `{ total, items[] }` — `total` is the count *before* paging, so the
console can show "100 of 4,812" rather than implying the page is the whole trail.

Each item carries `id`, `occurredAtUtc`, `actorType`, `actorUserId`, `actorEmail`,
`eventType`, `targetType`, `targetId`, `clientId`, `clientName`, `summary`,
`details`, `ipAddress` and `userAgent`.

`clientName` is resolved by left join, not by a navigation: `audit_event` has no
foreign keys on purpose, so a deleted client leaves its `clientId` in place and
`clientName` simply reads null. Surfaced in the console at `/audit` (admin only).

### GET `/admin/health`

Operational status for queues, workers, and key dependencies.

## 15) Health/Readiness

- `GET /health/live`
- `GET /health/ready`

## 16) Role Matrix (MVP)

- `agency_admin`
  - full access to all endpoints.
- `agency_analyst`
  - read/write operational endpoints, limited admin settings.
- `client_viewer`
  - any-authenticated endpoints only; reads are scoped to granted clients via
    `user_client_grant`, and cross-tenant ids return 404.
- `magic_link_viewer` *(planned)*
  - read-only subset for one client scope; magic links are not implemented.

## 17) Status Codes

- `200` success
- `201` created
- `202` accepted (async work queued)
- `204` no content
- `400` bad request / validation
- `401` unauthenticated
- `403` forbidden
- `404` not found
- `409` conflict (unique/domain ownership/dedup constraints)
- `429` rate/size limits
- `500` internal error


## Machine ingestion

### POST `/reports`

Accepts raw DMARC or SMTP TLS report bytes pushed by an external system. See
[ADR 0010](adr/0010-machine-credentials.md).

Authenticated with `Authorization: Bearer <token>` and **nothing else** — a cookie
session is refused with 403, because the endpoint resolves its report source, and
therefore its client, from the credential. There is deliberately no source id in the
path: request data cannot choose where the report lands.

`X-Report-Provenance` is optional: a JSON object under 4 KB carrying an integer `v` that
declares its shape. It is stored verbatim on the ingest receipt and never interpreted —
the sending system knows things this one cannot (which tenant and mailbox a report was
retrieved from, which message carried it), and discarding that makes "where did this
actually come from" unanswerable during an incident. Malformed provenance is a `400`
rather than being dropped: silently ignoring it would leave the caller believing the
origin was recorded.

Body is the raw payload — XML, JSON, gzip or zip, detected by magic bytes exactly as a
mailbox attachment is. `Content-Type` and the filename in `Content-Disposition` are hints
only.

```
200  { "payloadSha256": "…", "replay": false, "inserted": 1, "duplicate": 0,
       "failed": 0, "payloads": [ { "sourceName": "…", "kind": "dmarc", "result": "inserted" } ] }
```

- **`replay: true`** — these exact bytes were already accepted from this source. Nothing
  was re-parsed and the payload list is empty. This is what a retrying caller sees when
  its earlier response was lost.
- **`duplicate`** — the payload was new but the reports inside it were already stored,
  caught by the same report-level dedup the mailbox path uses.
- `400` — empty body, nothing recognisable inside it, or every report in it was refused.
  A payload is only a 200 if something was stored or already held; a wholly rejected
  upload must not look delivered to a caller that checks the status code alone.
  Truncated payloads land here: a half-transferred gzip decompresses without error into
  a partial document, and storing that would let it permanently shadow the complete
  report through deduplication.
- `413` — over `Worker:MaxPushedReportRequestBytes`, or expanding past the decompression
  limits. The message names the limit.
- `401` — missing, malformed, revoked or expired credential.
- A payload for a domain another client owns is refused when the source has
  `allowForeignDomains` off, reported per payload as `refused-foreign-domain` and counted
  as a failure — it is not a duplicate, because nothing is held.
- `429` — too many requests for this credential, with `Retry-After` in seconds. The
  bucket is per credential, not per address, so one caller cannot starve another.

A payload that fails entirely records no receipt, so the caller can retry it.

### GET/POST `/api-credentials`

Admin only. `POST` returns the token **once**, in the creation response; no endpoint can
return it again. `POST /{id}/revoke` is idempotent and keeps the original revocation
timestamp.
