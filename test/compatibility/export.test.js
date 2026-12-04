const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const Catalog = require('../../collector/lib/catalog');
const { SafeExport, assertSnapshot, textGuard, FRESHNESS_MS } = require('../../collector/lib/safe-export');
const { createService } = require('../../collector/service');
const { root } = require('../helpers/sandbox');
const NOW = Date.parse('2026-11-01T12:00:00.000Z');
const ADMIN = 'fixture-admin-secret-0123456789';
const EXPORT = 'fixture-export-secret-0123456789';
const MEDIA_SECRET = 'fixture-media-secret-0123456789';
const film = (source, nativeItemId, extra = {}) => ({ title: 'Fixture Film', year: 2001, source, nativeItemId, tmdbId: 123, ...extra });
const empty = () => ({ kaleidescape: [], plex: [], jellyfin: [] });
const clone = value => JSON.parse(JSON.stringify(value));
function setup(t, records = { ...empty(), plex: [film('plex', 'native-p')] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-export-'));
  const config = { dataDir: dir, sources: {}, kaleidescape: {}, plex: {}, jellyfin: {}, tmdb: {}, omdb: {} };
  fs.writeFileSync(path.join(dir, 'movies.json'), JSON.stringify(records));
  const engine = new Catalog(config, { adapters: {} });
  const resources = [];
  t.after(async () => { for (const resource of resources) await resource.close(); engine.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const exporter = options => new SafeExport(engine, { clock: () => NOW, ...options });
  return { dir, engine, store: engine.cache, exporter, own(r) { resources.push(r); } };
}
function save(engine, source, records) {
  engine.cache.set(source, records);
  assert.equal(engine.cache.save(), true, engine.cache.lastError);
  engine.restore();
}
function fresh(engine, source = 'plex', now = NOW) { engine.sourceHealth[source] = { status: 'ok', lastSuccess: new Date(now).toISOString() }; }
function ref(store, source, position = 0) { return store.identities.references().find(r => r.source === source && r.position === position); }

async function serving(t) {
  const fixture = setup(t);
  const service = await createService({ config: fixture.engine.config, catalog: fixture.engine, token: ADMIN, exportToken: EXPORT, refreshInterval: 0 });
  fixture.own(service);
  async function request(route, { token = EXPORT, body, method = body === undefined ? 'GET' : 'POST', headers = {} } = {}) {
    const response = await fetch(service.url + route, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null, text };
  }
  return { ...fixture, service, request };
}

test('export keeps stable movie/edition IDs and only the public field allowlist', t => {
  const payload = film('plex', 'private-native', {
    thumb: `http://192.168.1.40/poster?X-Plex-Token=${MEDIA_SECRET}`,
    posterUrl: `https://image.example.test/p.jpg?token=${MEDIA_SECRET}`,
    posterPath: '/mnt/media/poster.jpg', filepath: '/private/home/movies/film.mkv',
    overview: `Private notes ${MEDIA_SECRET}`, sourceUrl: 'http://plex.internal',
    nested: { apiKey: MEDIA_SECRET, password: MEDIA_SECRET }
  });
  const { engine, store, exporter } = setup(t, { ...empty(), plex: [payload] });
  engine.config.plex = { token: MEDIA_SECRET, url: 'http://plex.internal:32400' };
  fresh(engine);
  const before = JSON.stringify(engine.snapshot());
  const snapshot = exporter({ secrets: [ADMIN, EXPORT] }).snapshot();
  const reference = ref(store, 'plex');
  assert.deepEqual(snapshot.movies, [{ id: reference.movieId, title: 'Fixture Film', year: 2001, mediaType: 'movie', seasonNumber: null,
    providerIds: { tmdb: '123' }, availability: 'available', editions: [{ id: reference.editionId, label: null, known: false, availability: 'available' }] }]);
  assertSnapshot(snapshot);
  const text = JSON.stringify(snapshot);
  for (const privateValue of [MEDIA_SECRET, ADMIN, EXPORT, '192.168.', 'plex.internal', '/mnt/', '/private/', 'private-native', 'posterUrl', 'sourceInstanceId', 'copyId', 'apiKey', 'nested']) assert.equal(text.includes(privateValue), false, privateValue);
  assert.equal(JSON.stringify(engine.snapshot()), before, 'export never mutates the local catalog');
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.format, 'seven-seats.catalog');
  assert.deepEqual(snapshot.aliases, []);
});

const malicious = [
  `https://192.168.1.10/poster?api_key=${MEDIA_SECRET}`, '//localhost/poster', 'http://2130706433/poster',
  'file:///Users/host/.env', 'smb://nas.local/movies', 'C:\\private\\settings.json', '/opt/private/media/film.mkv',
  '\\\\nas\\share\\film.mkv', 'Bearer unknown-private-token', 'X-Plex-Token=unknown-private-token',
  'Source is 10.0.0.5', 'Source is [fd00::1234]', 'Source is plex.internal',
  encodeURIComponent(`https://plex.internal/?api_key=${MEDIA_SECRET}`),
  '&lt;img src=&quot;http://localhost/private&quot;&gt;',
  'https&#58;//localhost/private', 'h\u200bttp://localhost/private',
  `private ${Buffer.from(MEDIA_SECRET).toString('base64')}`, `private ${MEDIA_SECRET}`,
  '\\u0068\\u0074\\u0074\\u0070://localhost/private', 'data:text/plain,private-secret'
];
for (const text of malicious) {
  test(`unsafe title and edition metadata is omitted (${malicious.indexOf(text)})`, t => {
    const { engine, exporter } = setup(t, { ...empty(), plex: [film('plex', 'native-p', { title: text, editionTitle: text })] });
    engine.config.plex.token = MEDIA_SECRET;
    const snapshot = exporter().snapshot();
    assert.equal(snapshot.movies[0].title, 'Untitled movie');
    assert.equal(snapshot.movies[0].editions[0].label, null);
    assert.equal(snapshot.movies[0].editions[0].known, false);
    assert.equal(JSON.stringify(snapshot).includes(MEDIA_SECRET), false);
  });
}

test('legitimate movie punctuation and decoded titles remain readable', t => {
  const guard = textGuard({});
  for (const title of ['Face/Off', '2001: A Space Odyssey', "Ocean’s Eleven", 'Dr. Strangelove', 'The Secret Garden', '100% Love']) assert.equal(guard(title, 512), title);
  assert.equal(guard('Wallace &amp; Gromit', 512), 'Wallace & Gromit');
  assert.equal(guard('a'.repeat(513), 512), null);
});

test('snapshot is byte-stable across repeated reads and restart, with a separate monotonic export revision', t => {
  const { dir, engine, store, exporter, own } = setup(t);
  const rawRevision = store.revision;
  const first = exporter().snapshot();
  assert.deepEqual(exporter({ clock: () => NOW + 1000 }).snapshot(), first);
  assert.equal(store.revision, rawRevision);
  engine.close();
  const restarted = new Catalog({ dataDir: dir, sources: {}, tmdb: {}, omdb: {} }, { adapters: {} }); own(restarted);
  const replay = new SafeExport(restarted, { clock: () => NOW + 2000 }).snapshot();
  assert.deepEqual(replay, first);
  const copy = ref(restarted.cache, 'plex');
  restarted.setEdition(copy.copyId, { label: 'Extended Cut' });
  const next = new SafeExport(restarted, { clock: () => NOW + 3000 }).snapshot();
  assert.equal(next.catalogId, first.catalogId);
  assert.equal(next.revision, first.revision + 1);
  assert.equal(next.movies[0].id, first.movies[0].id);
  assert.equal(next.movies[0].editions[0].id, first.movies[0].editions[0].id);
});

test('availability becomes unknown after failed, future-dated, stale or review-needed observations', t => {
  const { engine, exporter } = setup(t); let now = NOW;
  const exp = exporter({ clock: () => now });
  assert.equal(exp.snapshot().movies[0].availability, 'unknown');
  fresh(engine);
  const available = exp.snapshot(); assert.equal(available.movies[0].availability, 'available');
  engine.sourceHealth.plex = { status: 'stale', error: `private ${MEDIA_SECRET}`, lastSuccess: new Date(NOW).toISOString() };
  const failed = exp.snapshot(); assert.equal(failed.movies[0].availability, 'unknown');
  assert.equal(failed.revision, available.revision + 1);
  fresh(engine); now = NOW + FRESHNESS_MS + 1;
  assert.equal(exp.snapshot().movies[0].availability, 'unknown');
  fresh(engine, 'plex', now + 1000);
  assert.equal(exp.snapshot().movies[0].availability, 'unknown');
  fresh(engine, 'plex', now);
  engine.cache.db.exec("UPDATE source_copies SET review_reason = 'conflicting-metadata'");
  assert.equal(exp.snapshot().movies[0].availability, 'unknown');
});

test('hidden movies and disabled-source-only metadata never appear; shared enabled copies remain offered', t => {
  const { engine, store, exporter } = setup(t, { ...empty(), plex: [film('plex', 'p1'), film('plex', 'p2', { title: 'Private Film', year: 2020, tmdbId: 999 })], jellyfin: [film('jellyfin', 'j1')] });
  const hidden = ref(store, 'plex', 1).movieId;
  const first = exporter().snapshot(); assert.equal(first.movies.length, 2);
  const policy = engine.setExportPolicy({ hiddenMovieIds: [hidden, hidden] });
  assert.deepEqual(policy.hiddenMovieIds, [hidden]);
  const next = exporter().snapshot(); assert.equal(next.movies.length, 1); assert.equal(JSON.stringify(next).includes('Private Film'), false);
  engine.config.sources.plex = false;
  assert.equal(exporter().snapshot().movies.length, 1, 'Jellyfin still offers the shared film');
  engine.config.sources.jellyfin = false;
  assert.deepEqual(exporter().snapshot().movies, []);
  assert.equal(JSON.stringify(exporter().snapshot()).includes(hidden), false);
});

test('merge aliases are flattened, hidden aliases cannot reveal the target, and historical editions remain unavailable', t => {
  const { engine, store, exporter } = setup(t, { ...empty(), plex: [film('plex', 'a'), film('plex', 'b', { title: 'Other', year: 2020, tmdbId: 999 })] });
  const a = ref(store, 'plex'); const b = ref(store, 'plex', 1);
  exporter().snapshot();
  engine.mergeMovies(b.movieId, a.movieId);
  assert.deepEqual(exporter().snapshot().aliases, [{ fromMovieId: b.movieId, toMovieId: a.movieId }]);
  engine.setEdition(a.copyId, { label: 'Theatrical' });
  engine.setEdition(a.copyId, { label: 'Extended Cut' });
  const snapshot = exporter().snapshot();
  const historical = snapshot.movies[0].editions.find(e => e.id === a.editionId);
  assert.equal(historical.label, 'Theatrical'); assert.equal(historical.availability, 'unavailable');
  engine.setExportPolicy({ hiddenMovieIds: [b.movieId] });
  const hidden = exporter().snapshot(); assert.deepEqual(hidden.movies, []); assert.deepEqual(hidden.aliases, []);
});

test('removed copies are exported as unavailable without changing stable references', t => {
  const { engine, store, exporter } = setup(t);
  const before = exporter().snapshot();
  save(engine, 'plex', []);
  const after = exporter().snapshot();
  assert.equal(after.movies[0].id, before.movies[0].id);
  assert.equal(after.movies[0].editions[0].id, before.movies[0].editions[0].id);
  assert.equal(after.movies[0].availability, 'unavailable');
  assert.equal(after.revision, before.revision + 1);
});

test('export schema rejects extra nested fields, malformed IDs, invalid references and unknown versions', t => {
  const { exporter } = setup(t); const valid = exporter().snapshot();
  for (const mutate of [
    s => { s.movies[0].sourceUrl = 'http://localhost'; },
    s => { s.movies[0].editions[0].copies = []; },
    s => { s.private = {}; },
    s => { s.movies[0].id = 'http://localhost'; },
    s => { s.schemaVersion = 99; },
    s => { s.movies[0].editions[0].known = true; },
    s => { s.movies.push(s.movies[0]); },
    s => { s.aliases.push({ fromMovieId: s.movies[0].id, toMovieId: s.movies[0].id }); }
  ]) { const bad = clone(valid); mutate(bad); assert.throws(() => assertSnapshot(bad), /unavailable/); }
});

test('failed export persistence does not consume a revision or replace the last snapshot', t => {
  const { engine, store, exporter } = setup(t); const exp = exporter(); const first = exp.snapshot();
  const copy = ref(store, 'plex'); engine.setEdition(copy.copyId, { label: 'Extended Cut' });
  store.checkpoint = stage => { if (stage === 'before-export-commit') throw new Error(`private database path /private/${MEDIA_SECRET}`); };
  assert.throws(() => exp.snapshot(), error => error.status === 503 && error.message === 'Safe catalog export is unavailable');
  assert.deepEqual(store.getMeta('sevenSeatsExport').snapshot, first);
  store.checkpoint = () => {};
  assert.equal(exp.snapshot().revision, first.revision + 1);
});

test('cached export poison and unknown stored formats fail closed without returning raw data', t => {
  const { store, exporter } = setup(t); const exp = exporter(); exp.snapshot();
  const previous = clone(store.getMeta('sevenSeatsExport'));
  for (const mutate of [
    s => { s.snapshot.movies[0].sourceUrl = `http://localhost/${MEDIA_SECRET}`; },
    s => { s.snapshot.movies[0].title = `http://localhost/${MEDIA_SECRET}`; },
    s => { s.version = 99; },
    s => { s.snapshot.schemaVersion = 99; }
  ]) {
    const bad = clone(previous); mutate(bad); store.setMeta('sevenSeatsExport', bad);
    assert.throws(() => exp.snapshot(), /unavailable/);
  }
});

test('HTTP export token can read only the safe export; policy remains admin-only and ETags replay unchanged bytes', async t => {
  const { request, store } = await serving(t);
  const first = await request('/v1/export/seven-seats'); assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'private, no-store');
  const replay = await request('/v1/export/seven-seats'); assert.equal(replay.text, first.text);
  const cached = await request('/v1/export/seven-seats', { headers: { 'If-None-Match': first.headers.get('etag') } }); assert.equal(cached.status, 304); assert.equal(cached.body, null);
  for (const route of ['/v1/catalog', '/v1/movies', '/v1/health', '/v1/export/seven-seats/policy']) assert.equal((await request(route)).status, 401);
  assert.equal((await request('/v1/export/seven-seats', { token: null })).status, 401);
  assert.equal((await request('/v1/refresh', { body: {} })).status, 401);
  assert.equal((await request('/v1/export/seven-seats/policy', { method: 'PUT', body: { hiddenMovieIds: [] } })).status, 401);
  const movieId = ref(store, 'plex').movieId;
  const policy = await request('/v1/export/seven-seats/policy', { token: ADMIN, method: 'PUT', body: { hiddenMovieIds: [movieId] } }); assert.equal(policy.status, 200);
  const hidden = await request('/v1/export/seven-seats'); assert.deepEqual(hidden.body.movies, []); assert.equal(hidden.body.revision, first.body.revision + 1);
  assert.equal((await request('/v1/export/seven-seats?includePrivate=true')).status, 400);
  assert.equal((await request('/v1/export/seven-seats/policy', { token: ADMIN, method: 'PUT', body: { hiddenMovieIds: [], raw: true } })).status, 400);
});

test('safe exports do not wait for an in-flight device scan or call source transports', async t => {
  const { engine, request } = await serving(t);
  let release;
  engine.loadLibraries = () => new Promise(resolve => { release = resolve; });
  assert.equal((await request('/v1/refresh', { token: ADMIN, body: {} })).status, 202);
  try {
    const result = await request('/v1/export/seven-seats');
    assert.equal(result.status, 200); assert.equal(result.body.movies.length, 1);
  } finally { release(); }
});

test('invalid or reused export tokens are rejected before opening a catalog', async t => {
  const { engine } = setup(t);
  for (const exportToken of [ADMIN, 'short']) await assert.rejects(createService({ config: engine.config, token: ADMIN, exportToken }), /Export token must/);
});

test('killing an exporter before commit preserves the last retryable snapshot and next revision', { timeout: 15000 }, async t => {
  const { dir, engine, store, exporter, own } = setup(t);
  const first = exporter().snapshot();
  engine.close();
  const child = fork(path.join(root, 'test/helpers/export-child.js'), [dir], { cwd: dir, env: { PATH: process.env.PATH }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const [message] = await once(child, 'message'); assert.equal(message.stage, 'before-export-commit');
  const exited = once(child, 'exit'); child.kill('SIGKILL'); assert.deepEqual(await exited, [null, 'SIGKILL']);
  const restarted = new Catalog({ dataDir: dir, sources: {}, tmdb: {}, omdb: {} }, { adapters: {} }); own(restarted);
  assert.deepEqual(restarted.cache.getMeta('sevenSeatsExport').snapshot, first);
  const next = new SafeExport(restarted, { clock: () => NOW }).snapshot();
  assert.equal(next.revision, first.revision + 1);
  assert.equal(next.catalogId, first.catalogId);
});

test('URL userinfo and token query credentials cannot escape through metadata or be reused as export tokens', async t => {
  const { engine, exporter } = setup(t, { ...empty(), plex: [film('plex', 'p1', { title: `User credential ${MEDIA_SECRET}` })] });
  engine.config.plex.url = `http://user:${MEDIA_SECRET}@plex.internal?access_token=other-private-query-token`;
  assert.equal(exporter().snapshot().movies[0].title, 'Untitled movie');
  await assert.rejects(createService({ config: engine.config, token: ADMIN, exportToken: MEDIA_SECRET }), /Export token must/);
});

for (const key of ['sevenSeatsExport', 'sevenSeatsExportPolicy']) {
  test(`stored null ${key} fails closed`, t => {
    const { store, exporter } = setup(t);
    store.setMeta(key, null);
    assert.throws(() => exporter().snapshot(), /Safe catalog export is unavailable/);
  });
}

test('v2 exports canonical TMDB artwork while v1 and private artwork remain unchanged', async t => {
  const { engine, store, exporter, request } = await serving(t);
  save(engine, 'plex', [film('plex', 'native-p', { posterPath: '/aValidPoster123.jpg', posterUrl: `http://plex.internal/private?token=${MEDIA_SECRET}`, thumb: 'http://private.internal/art' })]);
  const legacy = engine.snapshot();
  const v1 = exporter().snapshot();
  const v2 = exporter({ version: 2 }).snapshot();
  assert.equal(v2.schemaVersion, 2); assert.equal(v2.catalogId, v1.catalogId);
  assert.equal(v2.movies[0].id, v1.movies[0].id);
  assert.deepEqual(v2.movies[0].poster, { provider: 'tmdb', url: 'https://image.tmdb.org/t/p/w500/aValidPoster123.jpg' });
  assert.equal('poster' in v1.movies[0], false);
  assert.deepEqual(exporter().snapshot(), v1);
  assert.deepEqual(engine.snapshot(), legacy);
  assert.deepEqual(exporter({ version: 2 }).snapshot(), v2);
  const http = await request('/v2/export/seven-seats'); assert.equal(http.status, 200); assert.equal(http.body.schemaVersion, 2);
  assert.equal((await request('/v2/catalog')).status, 401);
  const policy = engine.setExportPolicy({ hiddenMovieIds: [v2.movies[0].id] });
  assert.equal(policy.hiddenMovieIds.length, 1);
  assert.deepEqual(exporter({ version: 2 }).snapshot().movies, []);
});

for (const posterPath of ['https://private.internal/a.jpg', '//private.internal/a.jpg', '/a.jpg?token=private', '/a.jpg#secret', '/%2e%2e/a.jpg', '/../a.jpg', '/a.svg', '/a.html', '/a.jpg\r\nsecret', '/private/path/a.jpg', '/a.jpeg?x=1', '/a\\b.jpg', `/${MEDIA_SECRET}.jpg`, null]) {
  test(`unsafe artwork is omitted: ${JSON.stringify(posterPath)}`, t => {
    const { engine, exporter } = setup(t, { ...empty(), plex: [film('plex', 'p', { posterPath, posterUrl: 'http://private.internal/a.jpg' })] });
    engine.config.plex.token = MEDIA_SECRET;
    assert.equal(exporter({ version: 2 }).snapshot().movies[0].poster, null);
  });
}

test('artwork changes advance only v2 and preserve movie/edition IDs', t => {
  const { engine, exporter } = setup(t, { ...empty(), plex: [film('plex', 'p', { posterPath: '/first.jpg' })] });
  const first = exporter({ version: 2 }).snapshot(); const old = exporter().snapshot();
  save(engine, 'plex', [film('plex', 'p', { posterPath: '/second.png' })]);
  const next = exporter({ version: 2 }).snapshot();
  assert.equal(next.revision, first.revision + 1); assert.equal(next.movies[0].id, first.movies[0].id);
  assert.equal(next.movies[0].editions[0].id, first.movies[0].editions[0].id);
  assert.deepEqual(exporter().snapshot(), old);
  const poisoned = clone(next); poisoned.movies[0].poster.url = 'https://image.tmdb.org@private.internal/a.jpg';
  assert.throws(() => assertSnapshot(poisoned), /unavailable/);
  poisoned.movies[0].poster = { provider: 'tmdb', url: 'https://image.tmdb.org/t/p/w500/a.jpg', token: MEDIA_SECRET };
  assert.throws(() => assertSnapshot(poisoned), /unavailable/);
});

test('artwork requires an eligible matching copy and filters credentials even in valid filenames', t => {
  const { engine, exporter } = setup(t, { ...empty(), plex: [film('plex', 'p', { posterPath: '/SensitiveCredential123.jpg' })] });
  engine.config.plex.token = 'SensitiveCredential123';
  assert.equal(exporter({ version: 2 }).snapshot().movies[0].poster, null);
  engine.config.plex.token = 'unrelated-token';
  assert.equal(exporter({ version: 2 }).snapshot().movies[0].poster.provider, 'tmdb');
  save(engine, 'plex', []);
  assert.equal(exporter({ version: 2 }).snapshot().movies[0].poster, null);
});

test('v2 snapshot survives restart and failed artwork bookkeeping without consuming a revision', t => {
  const { dir, engine, store, exporter, own } = setup(t, { ...empty(), plex: [film('plex', 'p', { posterPath: '/first.jpg' })] });
  const first = exporter({ version: 2 }).snapshot();
  save(engine, 'plex', [film('plex', 'p', { posterPath: '/second.jpg' })]);
  const checkpoint = store.checkpoint;
  store.checkpoint = stage => { if (stage === 'before-export-commit') throw new Error('Fixture failure'); };
  assert.throws(() => exporter({ version: 2 }).snapshot(), /unavailable/);
  assert.deepEqual(store.getMeta('sevenSeatsExportV2').snapshot, first);
  store.checkpoint = checkpoint;
  const next = exporter({ version: 2 }).snapshot(); assert.equal(next.revision, first.revision + 1);
  engine.close();
  const restarted = new Catalog({ dataDir: dir, sources: {}, tmdb: {}, omdb: {} }, { adapters: {} }); own(restarted);
  assert.deepEqual(new SafeExport(restarted, { version: 2, clock: () => NOW }).snapshot(), next);
});

test('v2 exports safe edition runtimes while v1 remains unchanged', t => {
  const { engine, exporter } = setup(t, { ...empty(), kaleidescape: [film('kaleidescape','fixture',{runtimeMinutes:101})] });
  fresh(engine,'kaleidescape');
  const v1=exporter().snapshot(), v2=exporter({version:2}).snapshot();
  assert.equal(v1.movies[0].editions[0].runtimeMinutes,undefined);
  assert.equal(v2.movies[0].editions[0].runtimeMinutes,101);
  assert.equal(v2.movies[0].id,v1.movies[0].id);
  assertSnapshot(v2);
});
