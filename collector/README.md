# Independent catalog collector

Owns movie discovery, metadata enrichment/corrections and the SQLite catalog.
It runs independently of LivePoster. Inventory adapters never connect to a playback
TCP session. LivePoster consumes API v1 and owns playback/display preferences.

This first extraction is staged in `collector/` so it can be reviewed with its
LivePoster consumer. It has its own package, lockfile, MIT license, service entry
point and Dockerfile, with no imports from the parent application. It is ready to
copy into a separate repository; no remote repository or published release has
been created. The package is marked private until a release name is chosen.

## Standalone Node installation

Run `npm ci --omit=dev` in this directory. Supply the same Kaleidescape/Plex/Jellyfin
and metadata-provider environment variables documented by LivePoster. Optional
saved overrides live in `CATALOG_DATA_DIR/settings.json` using the legacy sections.
Environment secrets support `_FILE`; `COLLECTOR_TOKEN_FILE` is also supported.
Node 18 remains supported using pinned `better-sqlite3` 11.10.0; newer runtimes
use `node:sqlite` when available. The native fallback is an optional install only
because newer runtimes do not need it. On Node 18 it is required; `npm ci` may
need Python, make and a C++ compiler when no prebuilt binary is available. The
Docker image uses Node 24 and verifies the built-in SQLite driver during the build.

```sh
export CATALOG_DATA_DIR=/absolute/path/to/catalog-data
export COLLECTOR_PORT=3100
export COLLECTOR_TOKEN_FILE=/absolute/path/to/collector-token
npm start
```

Generate a random token of at least 16 characters and put it in the token file.
The service binds loopback by default. It scans immediately, serves cached data
while scanning, and refreshes every five minutes. Authentication is required for
all API requests, including health. API configuration updates are in-memory only;
standalone operators persist changes in their own environment/settings and restart.

For a standalone container, build with this directory as the context:

```sh
docker build -t media-catalog:local .
docker run --name media-catalog -p 127.0.0.1:3100:3100 \
  -v /absolute/path/to/catalog-data:/data \
  -v /absolute/path/to/collector-token:/run/secrets/catalog-token:ro \
  -e COLLECTOR_TOKEN_FILE=/run/secrets/catalog-token \
  --env-file /absolute/path/to/catalog.env media-catalog:local
```

The image binds its container interface; the example publishes only host loopback.
Remote access requires an explicitly protected network/HTTPS reverse proxy. Do
not expose the raw catalog API to the public internet: legacy artwork URLs can
contain source credentials. Use only the safe Seven Seats export described below for external consumers.

For an always-on home server, see the [Unraid collector installation](deploy/unraid.md).

## API v1

Use `Authorization: Bearer <token>`.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v1/health` | API version, active operation, error state |
| GET | `/v1/catalog` | Versioned per-source snapshot and source freshness |
| POST | `/v1/refresh` | Start background refresh; 202 accepted or 409 busy |
| POST | `/v1/metadata/search` | `{title, year}`; legacy alternative-match array |
| POST | `/v1/metadata/match` | `{source, originalTitle, tmdbId, mediaType}`; durable correction |
| POST | `/v1/config` | Replace supplied source/provider sections in memory |

Writes and scans are serialized. Reads use the last usable catalog. `/v1/health`
reports the SQLite storage/schema version. API v1 catalog fields remain unchanged.
The stored revision now survives service restarts; it is not yet a Seven Seats
publication sequence because freshness/publication state has a separate lifecycle.

## SQLite storage and automatic migration

Keep the same mounted data directory. First startup automatically imports
`movies.json` into `catalog.sqlite` if present; an installation without JSON starts
with an empty database. The original JSON is never rewritten by the SQLite store.

Before import, the service validates every source array and record. It creates a
private, content-addressed `movies.json.pre-sqlite-<sha256>.json` backup, verifies
record counts, and commits the schema, rows, checksum/provenance and completion
marker in one transaction. Record JSON preserves unknown fields, duplicates,
ordering, metadata selections, TV seasons and imported slideshow flags. No title
or provider-ID deduplication occurs during migration. The separate LivePoster
preferences file remains owned by LivePoster.

A `catalog-sqlite.json` migration receipt is created after commit. On interruption,
SQLite recovers its journal and retries an incomplete import or opens the already
committed database. An interrupted backup can leave an unused `.catalog-backup-*.tmp`
file; it is never treated as a completed backup. Once initialized, SQLite wins over
stale, edited, missing or malformed JSON. A future schema, corrupt database, failed
backup, mismatched receipt or missing previously migrated database fails visibly;
the collector never silently recreates it from old JSON. Preserve the files and
restore a verified matching database/receipt or fix the reported input/permissions.

Use a **local filesystem** for the data directory (for example, local Unraid appdata).
Do not share a writable database through SMB/NFS or between collectors. The service
retains exclusive ownership; SQLite uses a rollback journal (`DELETE`) and `EXTRA`
synchronization, not WAL. Schema v2 retains the ordered legacy source records and adds identity tables;
see the stable-identity section below.
No discovery or metadata-provider requests occur inside a database transaction.

For ongoing backups and deployment handoff, stop the owning service/container and
copy its data directory, including `catalog.sqlite`, `catalog-sqlite.json`, retained
JSON/backup files, and application settings/preferences. Do not copy a running
SQLite file independently of its transaction journal. Never delete the journal to
recover a crash. Ordinary process interruption recovery is automatic on startup.

## LivePoster upgrade and rollback

Existing `npm start`, `node server.js`, and Docker startup launch the collector
and poster app as separate supervised processes. No new user-managed container,
port, credential, or data mount is needed: a random internal token and loopback
port are assigned by the launcher. The existing settings/environment bootstrap the
collector through IPC. Environment-only keys are not copied to settings files.

For a separate collector, set `COLLECTOR_URL` and `COLLECTOR_TOKEN` (or `_FILE`)
in LivePoster's environment. The launcher skips its bundled collector. LivePoster
display source toggles remain local; change discovery configuration at the
standalone collector. Metadata corrections still go through its API.

LivePoster keeps its own `catalog-snapshot.json` for outages and
`display-preferences.json` for slideshow overrides. Old slideshow flags remain
readable from imported records, but new display changes do not edit the collector.
The clear-cache endpoint now requests a refresh, preserving existing matches;
separate derived-metadata reset semantics await explicit provenance tracking.

Before switching to standalone: stop the bundled deployment, copy the database,
receipt and retained originals/backups to the collector's data directory, configure
it, verify the API, then start LivePoster in external mode. Preserve LivePoster's
snapshot/preferences on its own mounted volume. Never start both collectors over
the same data directory.

To roll back to a JSON-only version, stop the new deployment and preserve the entire
post-upgrade data directory separately. Restore your pre-upgrade directory snapshot
(or the retained JSON as `movies.json`) and run the previous pinned image. SQLite
edits made after import are absent from that original JSON, and old images do not
understand newer slideshow overrides. Keep the saved SQLite directory to recover
those edits. Before upgrading again after using the old version, explicitly choose
which dataset to retain: resume the saved SQLite database, or migrate the edited
JSON in a clean data directory. Do not leave an older SQLite database beside newer
JSON expecting it to be reimported. Nothing dual-writes the two catalog formats.

## Remaining phases

Complete scan-result/pagination contracts, persistent metadata provenance, Seven Seats host integration,
and external artifact release/version negotiation are subsequent
work. Current discovery conservatively retains populated sources after an empty
scan, and Plex/Jellyfin still scan the first movie library. Consumers refresh full snapshots and must not use the storage revision as a
cloud publication sequence. Hardware and cross-platform Docker acceptance remain
required before a release.

## Storage references

- [SQLite transaction and synchronization pragmas](https://www.sqlite.org/pragma.html).
- [better-sqlite3 v12 release notes](https://github.com/WiseLibs/better-sqlite3/releases/tag/v12.0.0): v12 drops Node 18; the compatibility fallback is pinned to v11.10.0.

## Stable identities and editions (schema v2)

The collector now distinguishes three persisted UUIDs:

- `movie_…`: a catalog movie/item independent of its title, year or provider match.
- `edition_…`: a declared cut/version of that item. Resolution and source location
  are not used to guess a different cut.
- `copy_…`: one entry in a particular source instance. Native keys are scoped by a
  persisted `source_…` instance ID, so an address change does not reset identity.

Seven Seats should store a movie ID and, when a particular cut is selected, an
edition ID. It should also retain the scheduled title/cut snapshot and ask the host
about material catalog changes. IDs are local catalog identifiers, not TMDb IDs.
Restarts, metadata correction and record reordering do not regenerate them.

Plex discovery now retains rating keys, TMDb/IMDb GUIDs and explicit edition labels;
Jellyfin retains item IDs and provider IDs. Kaleidescape uses its existing selection
handle as the best available local key; hardware stability of that handle is not a
new guarantee. Changed source metadata without agreeing evidence is flagged for
review. Never infer identity from credential-bearing artwork URLs.

A unique compatible provider match or an unambiguous decoded title/year can group
new copies into one movie. Conflicting provider matches, TV seasons, remakes and
unknown TV disc titles remain separate. Existing movie IDs are never automatically
merged merely because later metadata agrees. Ambiguous legacy entries are retained
and marked for review rather than guessing which native copy they became. An
unambiguous legacy entry adopts a newly discovered native key without changing IDs.
With no native key or unambiguous alias, a renamed legacy entry cannot be proven to
be the same copy; the old reference remains resolvable as absent.

Unknown editions have `label: null, known: false` and stay distinct per copy. New
copies with the same explicit normalized edition label may share an edition within
the same movie. Labels are declarations, not proof of identical encodes; no filename,
resolution or runtime heuristic invents a cut. Describing a sole unknown edition can
retain its ID. Changing a known cut to another cut, or losing its description,
assigns a different edition while preserving the old edition for lookup. Manual
edition overrides survive later scans. Use an explicit edition ID to confirm that
two existing edition records are equivalent; existing IDs are not silently merged.

### Consumer and correction API

All routes retain the same bearer authentication. These are local collector APIs,
not a published Seven Seats catalog feed. Canonical movie DTOs omit local artwork,
raw source payloads, native source keys and credentials. Public sync is later work.

| Method | Path | Body / result |
| --- | --- | --- |
| GET | `/v1/movies` | `{movies: […]}` with IDs, scoped provider IDs, editions and copy summaries |
| GET | `/v1/movies/:id` | Movie lookup; a merged old ID resolves with `requestedId` and canonical `id` |
| GET | `/v1/editions/:id` | Edition lookup, including historical editions with no current copies |
| GET | `/v1/copies/:id` | Copy ID, movie/edition IDs, source instance, presence and review reason |
| POST | `/v1/copies/:id/metadata` | `{tmdbId, mediaType}`; targets that exact current copy, even with duplicate titles |
| POST | `/v1/copies/:id/edition` | Either `{label: "Extended Cut"}`, `{label: null}`, or `{editionId: "edition_…"}` |
| POST | `/v1/movies/merge` | `{fromId, intoId}`; explicit host correction, retains old-ID redirects and edition/copy IDs |
| POST | `/v1/copies/:id/split` | `{}`; moves this copy to a new movie/edition without deleting old references |
| POST | `/v1/sources/:source/replace` | `{confirm: true}`; starts a new source namespace when replacing a server |

The existing `/v1/catalog` source arrays are preserved. An additive `identities`
array maps each current `{source, position}` to `{movieId, editionId, copyId}`. The
position is a bridge for that snapshot only; it is never an external identity.
LivePoster's legacy combined-library display grouping remains compatible.

Copies missing from a committed catalog become `present: false`; their IDs,
metadata and editions remain stored and resolvable. Presence describes the last
collected inventory, not a guarantee that a device is reachable or a movie is
playable. Check source freshness and configured visibility before offering a night.
A failed/empty source scan still conservatively retains last-known inventory.

Merge redirects are retained across restart and can resolve transitively. A split
allocates a new movie and edition; it does not erase the old group or silently
reschedule references to it. Edition assignment cannot cross movie boundaries, and
merges cannot collapse different media types or TV seasons. All identity edits and
revision changes commit in one transaction. API validation errors leave data intact.

### Upgrade from schema v1

Opening a v1 store first verifies its existing migration receipt and integrity. It
then creates a private checksum-verified `catalog.sqlite.pre-identities-<sha256>.sqlite`
backup while the collector exclusively owns the idle rollback-journal connection.
Tables, copy links, IDs and schema version 2 commit together. A failed/interrupted
upgrade rolls back and retries. Committed IDs survive a crash before readiness.
The original JSON receipt continues to describe the original import, so it is not
rewritten merely because the database schema advances.

Stop the collector before copying or restoring data. Keep the database, receipt and
backups together. Restoring the v1 backup discards all identities created by v2;
re-upgrading that old backup creates new IDs. Once another application stores IDs,
preserve/restore the v2 database to retain those references. An older collector
refuses a v2 database rather than modifying an unknown schema.

Source replacement is explicit: changing an IP/URL alone preserves the namespace;
replacing the underlying server should use the replacement command before scanning.
Old copies remain absent/resolvable while new native entries get new copy IDs.
Current support is one active configured instance of each source type.

Source field references: [Plex developer API](https://developer.plex.tv/pms/),
[Plex editions](https://support.plex.tv/articles/multiple-editions/), and
[Jellyfin BaseItemDto](https://typescript-sdk.jellyfin.org/interfaces/generated-client.BaseItemDto.html).

## Safe Seven Seats export

`GET /v1/export/seven-seats` returns a complete, validated snapshot matching
[`schemas/seven-seats-v1.schema.json`](schemas/seven-seats-v1.schema.json).
Use the admin bearer token or a dedicated `CATALOG_EXPORT_TOKEN` (at least 16
characters, distinct from admin and media credentials). Prefer
`CATALOG_EXPORT_TOKEN_FILE` for a mounted secret. The dedicated token permits
only this GET endpoint; keep it on Seven Seats' server, never in browser code.
The bundled launcher also accepts these environment variables. Existing installs
need no new configuration to continue running LivePoster.

The allowlist includes persistent catalog/movie/edition IDs, title, year,
media type/season, validated TMDB/IMDb IDs, edition labels, availability and
movie merge aliases. It excludes source/copy identifiers, credentials, settings,
private URLs, artwork URLs and plot text. Titles and edition labels containing
configured secrets, URLs or private addresses are replaced with safe fallback
text. No source record is changed. V1 consumers use artwork placeholders; the opt-in v2 export below adds safe public TMDB artwork.

Availability is `available` only for present, reviewed copies from a successful
scan within 15 minutes. Stale, failed, unverified or restart inventory is
`unknown`; absent copies are `unavailable`. Disabled sources are excluded.
Zero-copy historical editions remain unavailable when their movie is offered.

Admin-only `GET`/`PUT /v1/export/seven-seats/policy` reads/replaces
`{"hiddenMovieIds": ["movie_<uuid>"]}`. The default is no hidden movies.
Hiding a movie suppresses its editions and merge aliases; hiding an old merged
ID also hides its current canonical movie. Invalid stored policies fail closed.
These rules control exported content; friend approval and per-night invitations
belong to Seven Seats.

Snapshots have a persisted `catalogId`, monotonic export `revision`, and
`generatedAt`. Unchanged content returns exactly the same snapshot and ETag;
`If-None-Match` supports 304. Content/visibility/availability changes advance the
revision transactionally. Export revisions are separate from storage revisions.
A failed write or interrupted process preserves the previous committed snapshot.
Invalid state/schema fails with a generic 503, without raw catalog diagnostics.
Exports read committed data without waiting for device scans or contacting them.

Consumers must validate the schema, apply complete snapshots atomically, follow
merge aliases, and retain existing screening/reservation references when an item
is omitted or unavailable. Do not turn omissions into deleted booking history.
Restoring an older database can rewind the export revision: a future receiver
must reject older revisions and require explicit reconciliation/re-pairing.
Outbound publishing and its separate receiver integration are described below;
the export GET itself does not schedule deliveries. Use protected HTTPS/network access; never forward the raw
`/v1/catalog` response to Seven Seats.

### Public poster artwork (v2)

`GET /v2/export/seven-seats` accepts the same scoped export token and visibility
policy. Its strict schema is `schemas/seven-seats-v2.schema.json`. Each movie adds
`poster: null` or `{ "provider": "tmdb", "url": "https://image.tmdb.org/t/p/w500/<filename>" }`.
The collector constructs this URL from a validated TMDB poster filename on a
present, enabled, reviewed source copy with the matching TMDB movie ID. Selection
is deterministic across copies. Missing, removed, unsafe or ineligible artwork
returns null; consumers must display a placeholder if null or image loading fails.

Only the fixed HTTPS host `image.tmdb.org`, fixed `/t/p/w500/` prefix and simple
JPEG/PNG/WebP filenames are supported. Source poster URLs, thumbnails, private
hosts, credentials, query strings, fragments, SVG, local files and arbitrary
proxies are never exported or fetched. Configured secrets embedded in otherwise
valid filenames are also rejected. This is a public CDN reference, not a media
server proxy or a collector download/cache. Seven Seats should load it with
`referrerpolicy="no-referrer"`, allow only this image origin in its CSP, and
never add source/export tokens to the URL. No new outbound artwork request runs
inside the collector. TMDB attribution requirements still apply to a consuming
website; see [TMDB image documentation](https://developer.themoviedb.org/docs/image-basics).

V1 remains byte-for-byte compatible and excludes artwork. V2 shares its stable
catalog/movie/edition IDs, but has its own persisted revision stream: track
`(catalogId, schemaVersion, revision)` and never compare revisions across export
versions. Artwork changes advance v2 without changing v1 solely for that reason.
Both versions retain atomic retry/restart behavior. Existing LivePoster private
poster URLs and display behavior are untouched; no new settings are required.

## Outbound publishing to Seven Seats

Publishing is optional and disabled by default. It runs in the collector process
in either bundled or standalone mode; LivePoster remains an HTTP consumer. No
router port forwarding, public collector address, inbound webhook, or home VPN
endpoint is needed. Configure only after installing/pairing a Seven Seats
receiver:

```sh
SEVEN_SEATS_PUBLISH_URL=https://movies.yourdomain.com/api/catalog
SEVEN_SEATS_PUBLISH_TOKEN_FILE=/run/secrets/seven-seats-publish-token
```

Mount the token file read-only. The dedicated publish token must contain at least
32 URL-safe characters (`A-Z`, `a-z`, digits, `_`, `-`) and differ from admin,
export and media credentials. Generate it with a cryptographic random generator
and provision the same value on Seven Seats' server. `SEVEN_SEATS_PUBLISH_TOKEN`
is also supported. Neither credential belongs in browser code, settings JSON,
URLs, screenshots, or the catalog. The launcher forwards these environment
variables to its collector; existing users need no new settings. An invalid
publisher URL/token disables publishing with `configuration-error` while the
collector/LivePoster remains usable. Secret-file read failures refuse startup.

The destination must be a canonical HTTPS URL on port 443, with a DNS hostname
and simple path (no userinfo, query, fragment, encoded path or private suffix).
The transport uses certificate/hostname verification, TLS >=1.2, a 15-second total
deadline, no proxy environment, no redirects, a 10 MiB snapshot limit and an
8 KiB acknowledgement limit. Every connection resolves public IPv4 addresses
and pins the checked address to the socket; loopback, private, link-local,
carrier NAT, multicast and reserved/documentation addresses are rejected.
IPv6-only destinations are currently unsupported. No TLS verification bypass or
private-network override is provided.

The worker checks every 30 seconds, independently of device scans, and sends only
the safe v2 snapshot. It persists a single latest pending snapshot, payload hash,
attempt count, next retry time and last acknowledgement in SQLite, without the
token or destination URL (only a destination hash). Failed network requests,
408, 429 and 5xx retry with durable exponential backoff (initial 2.5–5 seconds,
up to 15–30 minutes; scheduling may add up to 30 seconds). A positive Retry-After
is honored up to 24 hours. Unchanged retries use identical bytes and idempotency
keys, including after a crash between remote delivery and local acknowledgement.
New complete snapshots replace obsolete pending content while retaining backoff;
visibility and current secret filtering are reapplied before every attempt.
One request is in flight at a time, and shutdown aborts it.

A 401/403 pauses as `authorization`; 409/412 pauses as `revision-conflict`;
redirects, unexpected status/schema or mismatched acknowledgements pause as
`protocol`. Local rollback below the last acknowledgement pauses as
`catalog-rollback`. These never overwrite remote data automatically. Admin-only
`GET /v1/publishing` (also included in `/v1/health`) returns bounded status/counters,
without tokens, target URLs, raw remote responses or exception messages.
`POST /v1/publishing/resume` retries after an operator fixes the cause; it retains
revision history. A changed URL pauses as `destination-changed`, requiring
`POST /v1/publishing/rebind` with `{"confirm":true}` after deliberately pairing the
new destination. Rebind resets only local delivery acknowledgement, never export
IDs/revisions or the receiver's high-water mark. Token rotation alone preserves
acknowledgements. Corrupt/future publisher state fails closed. Do not delete state
to resolve a revision conflict: reconcile the collector backup and receiver with
the retained history. An outage may leave the website's previous snapshot visible
until a new snapshot is acknowledged; the website should show freshness status.

### Receiver contract and integration

No Seven Seats application/server is deployed by this change. A tested Express
receiver factory is included at `lib/publication-receiver.js`, ready to mount in
the Seven Seats backend. It is **not** mounted in the collector. Pair an expected
`catalogId` from an authenticated safe export and the dedicated token out of band;
never trust a request to choose its account or replace a pairing. Each account's
receiver needs an isolated route/credential/store and authenticated host access.

Mount `createReceiver({token, catalogId, store})` at the configured path **before**
any global JSON body parser. `store` must provide a synchronous atomic
`transaction(fn)`, `db.prepare(...).get(...)`, and `setMeta(key,value)` over a
`catalog_meta(key PRIMARY KEY, value TEXT)` table. The test implementation uses
SQLite; a different Seven Seats database must implement equivalent atomic
compare-and-write semantics. The receiving store is separate from the household
collector database. Never mount one writable database on both systems.

Requests are `POST application/json` with `Authorization: Bearer <publish token>`:

- `X-Catalog-SHA256`: lowercase SHA-256 of the exact UTF-8 request bytes.
- `Idempotency-Key`: `<catalogId>:2:<revision>:<sha256>`.
- Body: the complete strict v2 safe-export object (not the raw catalog).

The receiver validates auth before parsing, size/content/schema/digest/key and
expected pairing. It atomically commits the snapshot and revision high-water mark
before returning 201. Exact same-revision/same-hash replays return 200; an older
revision or different bytes at the same revision returns 409. A different catalog
ID returns 409. The only successful response body is:

```json
{"catalogId":"catalog_<uuid>","schemaVersion":2,"revision":42,"sha256":"<64 lowercase hex characters>"}
```

The publisher acknowledges only an exact match to all four fields. The digest is
an integrity/idempotency check, not a substitute for HTTPS and bearer
authentication. Secrets must be redacted by the host's proxy/access logging.
The receiver accepts skipped revisions because these are complete snapshots.
Restore its current snapshot and high-water mark together from backups; retaining
that mark is essential for replay protection. It must preserve Seven Seats
screening/reservation history when imported catalog items disappear or merge.
Friend approval, per-night invitations, public library serving, UI freshness and
rate limiting are responsibilities of the Seven Seats host integration.
