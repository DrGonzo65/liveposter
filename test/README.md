# LivePoster compatibility and collector integration tests

Run `npm ci` then `npm test`. Tests use Node's built-in test runner, fabricated
movies, reserved `.example.test` addresses, fake credentials, and temporary data
folders. They never load the household `.env`, `.cache`, or saved settings. Source
and provider I/O is faked; accidental Axios requests fail the compatibility tests.
Loopback listeners must be permitted. Root device diagnostic scripts are excluded.

CI installs the root and independently locked collector dependencies, then runs
on Node 18, 22, and 24. No home equipment or provider credentials are needed.

`helpers/sandbox.js` constructs the extracted catalog engine and a LivePoster
monitor with a fixture API client. It preserves catalog/display assertions at their
new owners. `helpers/server.js` loads the poster HTTP application with isolated
configuration and a fixture monitor to exercise real Express routing/middleware.
Device startup, activation and refresh scheduling are stubbed in those API tests.

`collector.test.js` separately exercises real service/client HTTP, authenticated
commands, metadata persistence, consumer snapshot recovery, invalid protocols,
exclusive store ownership, failed writes, provider outages, standalone executable
startup, external consumer deployment, and bundled launcher crash recovery and
shutdown. These process tests use the real entry points with empty environments.

Baseline contracts include legacy JSON, cached metadata, per-source and combined
library shapes, duplicate-source priority, natural sorting, seasons/remakes,
slideshow/rating filters, playback priority/events, source toggles, local API
responses, configuration precedence, secret masking, partial saves and `_FILE`.
Slideshow writes now persist in LivePoster's own preferences, while metadata edits
cross the collector API. Late discovery is tested without a playback connection.

Known legacy limitations are not permanent contracts: first-library selection,
missing stable native IDs, title-addressed edits, and conservative empty scans will
improve in later collector phases. Tokenized artwork URLs remain local-only and
must never enter a Seven Seats export. The new refresh command deliberately keeps
existing metadata selections rather than deleting the catalog file.

Seven Seats deployment, browser rendering, multi-platform
images and real hardware remain later acceptance work. The VM loader is test-only;
future integration coverage should use service/client boundaries.

`sqlite.test.js` covers automatic JSON migration, preserved unknown/duplicate data,
transaction rollback, backup failures/checksums, controlled process death during
backup/import/after commit, repeat startup, stale JSON, missing or future/corrupt
SQLite stores, receipt recovery, read-only writes, unchanged legacy rollback input,
and persisted revisions. Fixtures use only temporary directories. Node 18's native
fallback and newer Node's built-in driver run the same storage assertions.

`identity.test.js` covers persisted movie/edition/copy/source UUIDs, cross-source
film grouping, native-key adoption, metadata changes, remakes and TV seasons,
unknown/known cuts, explicit merge/split and edition correction, absence/reappearance,
source replacement, schema v1 backfill, transaction rollback and SIGKILL recovery.
The old LivePoster record assertions remain in place; only additive source fields
and the declared storage schema version advance.

Safe export coverage includes strict nested allowlists, stable IDs and aliases, secret/URL obfuscation, token scope, visibility, source freshness, exact retries/restarts, corrupted state rejection and SIGKILL rollback before export commit. Fixtures never use household credentials or devices.

Artwork v2 tests cover canonical public TMDB URLs, malicious paths/URLs and filename secrets, private artwork exclusion, scoped access, v1 byte compatibility, persistent IDs/revisions, missing artwork, restart and failed-write recovery.

Publishing fixtures exercise durable retries/backoff, lost acknowledgements, exact payload/idempotency replay after SIGKILL, receiver atomicity and revision conflicts, destination rebinding, credential separation, safe payloads, pinned public DNS, TLS options, redirect/timeout/size bounds, and opt-in service compatibility. Receiver HTTP is loopback-only with injected transport; no cloud publishing or household network access occurs.
