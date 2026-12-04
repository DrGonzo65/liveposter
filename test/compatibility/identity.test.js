const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const SQLiteStore = require('../../collector/lib/sqlite-store');
const Catalog = require('../../collector/lib/catalog');
const { createService } = require('../../collector/service');
const CatalogClient = require('../../lib/catalog-client');
const openDatabase = require('../../collector/lib/sqlite-driver');
const { clone, fixture, root } = require('../helpers/sandbox');
const TOKEN = 'fixture-identities-token-123456789';
const empty = () => ({ kaleidescape: [], plex: [], jellyfin: [] });
const film = (source, native, extra = {}) => ({ title: 'Fixture Film', year: 2001, source, nativeItemId: native, ...extra });

function isolated(t, data = empty()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-identities-'));
  const stores = [];
  const resources = [];
  fs.writeFileSync(path.join(dir, 'movies.json'), JSON.stringify(data));
  t.after(async () => { for (const r of resources) await r.close(); for (const s of stores) s.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, own(resource) { resources.push(resource); }, open(options) { const s = new SQLiteStore(dir, options); stores.push(s); return s; } };
}
function save(store, source, movies) {
  store.set(source, movies);
  assert.equal(store.save(), true, store.lastError);
}
function ref(store, source, position = 0) { return store.identities.references().find(r => r.source === source && r.position === position); }

function v1(t) {
  const result = isolated(t, fixture);
  const store = result.open();
  const info = store.getMeta('identityMigration');
  store.close();
  fs.copyFileSync(path.join(result.dir, info.backup), path.join(result.dir, 'catalog.sqlite'));
  const db = openDatabase(path.join(result.dir, 'catalog.sqlite'));
  assert.equal(Object.values(db.prepare('PRAGMA user_version').get())[0], 1);
  db.close();
  return result;
}

test('movie, edition and copy UUIDs survive metadata edits, reorder, disappearance and restart', t => {
  const { open } = isolated(t);
  let store = open();
  const first = film('plex', 'p1', { tmdbId: 101, posterUrl: 'https://art.example.test/film.jpg' });
  const other = film('plex', 'p2', { title: 'Other Film', year: 2020 });
  save(store, 'plex', [first, other]);
  const before = ref(store, 'plex');
  assert.match(before.movieId, /^movie_[0-9a-f-]{36}$/);
  assert.match(before.editionId, /^edition_[0-9a-f-]{36}$/);
  assert.match(before.copyId, /^copy_[0-9a-f-]{36}$/);
  save(store, 'plex', [other, { ...first, title: 'Corrected Film Title', year: 2002, tmdbId: 202 }]);
  assert.deepEqual({ ...ref(store, 'plex', 1), position: 0 }, before);
  assert.equal(store.identities.movie(before.movieId).title, 'Corrected Film Title');
  save(store, 'plex', [other]);
  assert.equal(store.identities.copyDetails(before.copyId).present, false);
  assert.equal(store.identities.movie(before.movieId).editions[0].id, before.editionId);
  save(store, 'plex', [first, other]);
  assert.deepEqual(ref(store, 'plex'), before);
  store.close();
  store = open();
  assert.deepEqual(ref(store, 'plex'), before);
});

test('one film across sources shares a movie ID but unknown editions remain distinct', t => {
  const { open } = isolated(t);
  const store = open();
  save(store, 'plex', [film('plex', 'p1', { tmdbId: 101 })]);
  save(store, 'jellyfin', [film('jellyfin', 'j1', { title: 'Different localized title', providerIds: { tmdb: '101' } })]);
  const p = ref(store, 'plex'); const j = ref(store, 'jellyfin');
  assert.equal(p.movieId, j.movieId);
  assert.notEqual(p.copyId, j.copyId);
  assert.notEqual(p.editionId, j.editionId);
  const movie = store.identities.movie(p.movieId);
  assert.equal(movie.editions.length, 2);
  assert.ok(movie.editions.every(e => e.known === false && e.label === null));
});

test('known edition labels share editions across sources while distinct cuts remain separate', t => {
  const { open } = isolated(t); const store = open();
  save(store, 'plex', [film('plex', 'theatrical', { editionTitle: 'Theatrical Cut' }), film('plex', 'directors', { editionTitle: "Director's Cut" })]);
  save(store, 'jellyfin', [film('jellyfin', 'j1', { editionTitle: 'directors cut' })]);
  const theatrical = ref(store, 'plex'); const directors = ref(store, 'plex', 1); const jelly = ref(store, 'jellyfin');
  assert.equal(theatrical.movieId, directors.movieId);
  assert.equal(directors.movieId, jelly.movieId);
  assert.notEqual(theatrical.editionId, directors.editionId);
  assert.equal(directors.editionId, jelly.editionId);
});

test('remakes, conflicting provider matches, TV seasons and unknown TV discs do not collapse', t => {
  const { open } = isolated(t); const store = open();
  save(store, 'plex', [
    film('plex', 'p1', { tmdbId: 101 }), film('plex', 'remake', { year: 2020, tmdbId: 202 }),
    film('plex', 'conflicting', { tmdbId: 999 }),
    film('plex', 's1', { title: 'Fixture Show Season 1', mediaType: 'tv', seasonNumber: 1, tmdbId: 101 }),
    film('plex', 's2', { title: 'Fixture Show Season 2', mediaType: 'tv', seasonNumber: 2, tmdbId: 101 }),
    film('plex', 'disc1', { title: 'Fixture Show Disc 1', mediaType: 'tv', tmdbId: 101 }),
    film('plex', 'disc2', { title: 'Fixture Show Disc 2', mediaType: 'tv', tmdbId: 101 })
  ]);
  assert.equal(new Set(store.identities.references().map(r => r.movieId)).size, 7);
  assert.equal(store.identities.copyDetails(ref(store, 'plex', 2).copyId).needsReview, true);
});

test('legacy copy adopts a newly discovered native ID without changing references', t => {
  const { open } = isolated(t, { ...empty(), plex: [film('plex', undefined, { tmdbId: 101 })] });
  const store = open(); const before = ref(store, 'plex');
  save(store, 'plex', [film('plex', 'new-native-key', { tmdbId: 101 })]);
  assert.deepEqual(ref(store, 'plex'), before);
  save(store, 'plex', [film('plex', 'new-native-key', { title: 'Renamed', tmdbId: 101 })]);
  assert.deepEqual(ref(store, 'plex'), before);
});

test('ambiguous legacy copies are retained instead of guessing which native entry they became', t => {
  const legacy = film('plex', undefined);
  const { open } = isolated(t, { ...empty(), plex: [legacy, { ...legacy, overview: 'Another indistinguishable source entry' }] });
  const store = open(); const old = store.identities.references().map(r => r.copyId);
  save(store, 'plex', [film('plex', 'p1')]);
  const next = ref(store, 'plex');
  assert.ok(!old.includes(next.copyId));
  assert.equal(store.identities.copyDetails(next.copyId).needsReview, true);
  for (const copyId of old) assert.equal(store.identities.copyDetails(copyId).present, false);
});

test('explicit edition correction is persistent and never changes other copies sharing an edition', t => {
  const { open } = isolated(t); let store = open();
  save(store, 'plex', [film('plex', 'p1', { editionTitle: 'Theatrical' })]);
  save(store, 'jellyfin', [film('jellyfin', 'j1', { editionTitle: 'Theatrical' })]);
  const p = ref(store, 'plex'); const j = ref(store, 'jellyfin');
  assert.equal(p.editionId, j.editionId);
  const changedId = store.identityWrite(index => index.setEdition(p.copyId, { label: 'Extended Cut' }));
  assert.notEqual(changedId, j.editionId);
  assert.equal(store.identities.edition(j.editionId).label, 'Theatrical');
  save(store, 'plex', [film('plex', 'p1', { editionTitle: 'Theatrical' })]);
  assert.equal(ref(store, 'plex').editionId, changedId);
  store.close(); store = open();
  assert.equal(store.identities.edition(changedId).label, 'Extended Cut');
  assert.equal(ref(store, 'plex').editionId, changedId);
});

test('describing an unknown edition preserves its ID and supports explicit equivalence assignment', t => {
  const { open } = isolated(t); const store = open();
  save(store, 'plex', [film('plex', 'p1')]);
  const p = ref(store, 'plex');
  assert.equal(store.identityWrite(i => i.setEdition(p.copyId, { label: 'Director Cut' })), p.editionId);
  save(store, 'jellyfin', [film('jellyfin', 'j1')]);
  const j = ref(store, 'jellyfin');
  store.identityWrite(i => i.setEdition(j.copyId, { editionId: p.editionId }));
  assert.equal(store.identities.copyDetails(j.copyId).editionId, p.editionId);
  assert.equal(store.identities.edition(j.editionId).copies.length, 0, 'old edition remains resolvable');
});

test('metadata caching preserves native identity and distinct edition labels during scans', async t => {
  const { dir, own } = isolated(t);
  const engine = new Catalog({ dataDir: dir, sources: {}, tmdb: {}, omdb: {} }, { adapters: {} });
  own(engine);
  let movies = [film('plex', 'p1', { tmdbId: 101, posterUrl: 'https://art.example.test/p.jpg', editionTitle: 'Theatrical' })];
  engine.plexClient = { getMovieLibrary: async () => movies };
  await engine.loadLibraries();
  const before = ref(engine.cache, 'plex');
  movies = [film('plex', 'p1', { title: 'Updated source title', editionTitle: 'Extended Cut' })];
  await engine.loadLibraries();
  const after = ref(engine.cache, 'plex');
  assert.equal(after.movieId, before.movieId);
  assert.equal(after.copyId, before.copyId);
  assert.notEqual(after.editionId, before.editionId);
  assert.equal(engine.plexLibrary[0].nativeItemId, 'p1');
  assert.equal(engine.plexLibrary[0].tmdbId, 101);
  assert.equal(engine.edition(before.editionId).label, 'Theatrical');
  assert.equal(engine.edition(after.editionId).label, 'Extended Cut');
  const raw = [film('plex', 'a', { editionTitle: 'Cut A' }), film('plex', 'b', { editionTitle: 'Cut B' })];
  const merged = engine.cache.mergeMovies('plex', raw, raw.map((r, i) => ({ ...r, tagline: String(i) })));
  assert.equal(merged[0].tagline, '0'); assert.equal(merged[1].tagline, '1');
});

test('manual movie merge resolves old IDs transitively while retaining edition and copy IDs', t => {
  const { open } = isolated(t); let store = open();
  save(store, 'plex', [film('plex', 'a', { year: 2001 }), film('plex', 'b', { year: 2002 }), film('plex', 'c', { year: 2003 })]);
  const [a, b, c] = store.identities.references();
  store.identityWrite(i => i.mergeMovies(a.movieId, b.movieId));
  store.identityWrite(i => i.mergeMovies(b.movieId, c.movieId));
  assert.equal(store.identities.movie(a.movieId).id, c.movieId);
  assert.equal(store.identities.movie(b.movieId).id, c.movieId);
  assert.equal(store.identities.edition(a.editionId).id, a.editionId);
  assert.equal(store.identities.copyDetails(a.copyId).id, a.copyId);
  store.close(); store = open();
  assert.equal(store.identities.movie(a.movieId).id, c.movieId);
});

test('splitting a misgrouped copy retains the original movie and edition references', t => {
  const { open } = isolated(t); const store = open();
  save(store, 'plex', [film('plex', 'a')]);
  save(store, 'jellyfin', [film('jellyfin', 'b')]);
  const before = ref(store, 'jellyfin');
  const split = store.identityWrite(i => i.splitCopy(before.copyId));
  assert.notEqual(split.id, before.movieId);
  assert.equal(store.identities.movie(before.movieId).id, before.movieId);
  assert.equal(store.identities.edition(before.editionId).copies.length, 0);
  assert.equal(store.identities.copyDetails(before.copyId).movieId, split.id);
  save(store, 'jellyfin', [film('jellyfin', 'b')]);
  assert.equal(ref(store, 'jellyfin').movieId, split.id, 'refresh never merges two existing movie IDs');
});

test('source namespace survives address changes and explicit replacement creates new copy IDs', t => {
  const { open } = isolated(t); const store = open();
  save(store, 'plex', [film('plex', 'same-native')]);
  const before = ref(store, 'plex'); const instance = store.identities.copyDetails(before.copyId).sourceInstanceId;
  save(store, 'plex', [film('plex', 'same-native', { thumb: 'http://new-address.example.test/poster' })]);
  assert.deepEqual(ref(store, 'plex'), before);
  store.identityWrite(i => i.replaceSource('plex'));
  save(store, 'plex', [film('plex', 'same-native')]);
  assert.notEqual(ref(store, 'plex').copyId, before.copyId);
  assert.notEqual(store.identities.copyDetails(ref(store, 'plex').copyId).sourceInstanceId, instance);
  assert.equal(store.identities.copyDetails(before.copyId).present, false);
});

test('failed identity edits roll back IDs, relationships and revision atomically', t => {
  const { open } = isolated(t); const store = open();
  save(store, 'plex', [film('plex', 'a'), film('plex', 'b', { title: 'Other' })]);
  const before = store.identities.references(); const revision = store.revision;
  store.checkpoint = point => { if (point === 'before-identity-commit') throw new Error('fixture identity failure'); };
  assert.throws(() => store.identityWrite(i => i.mergeMovies(before[0].movieId, before[1].movieId)), /fixture identity failure/);
  assert.deepEqual(store.identities.references(), before);
  assert.equal(store.revision, revision);
  assert.notEqual(store.identities.movie(before[0].movieId).id, before[1].movieId);
});

test('duplicate native keys reject the whole save without losing prior references', t => {
  const { open } = isolated(t); const store = open();
  save(store, 'plex', [film('plex', 'a')]); const before = store.identities.references();
  store.set('plex', [film('plex', 'a'), film('plex', 'a', { editionTitle: 'Other Cut' })]);
  assert.equal(store.save(), false);
  assert.deepEqual(store.identities.references(), before);
  assert.equal(store.load(), true);
  assert.equal(store.get('plex').length, 1);
});

for (const stage of ['identity-after-schema', 'identity-after-records', 'identity-before-commit']) {
  test(`schema v1 upgrade failure at ${stage} rolls back and preserves all records`, t => {
    const { dir, open } = v1(t);
    assert.throws(() => open({ checkpoint(point) { if (point === stage) throw new Error('fixture v2 failure'); } }), /fixture v2 failure/);
    const db = openDatabase(path.join(dir, 'catalog.sqlite'));
    assert.equal(Object.values(db.prepare('PRAGMA user_version').get())[0], 1);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'source_copies'").all().length, 0);
    db.close();
    const store = open();
    for (const source of ['kaleidescape', 'plex', 'jellyfin']) assert.deepEqual(store.get(source), fixture[source]);
    assert.equal(store.identities.references().length, 9);
  });
}
for (const stage of ['identity-after-records', 'identity-after-commit']) {
  test(`process death at ${stage} safely recovers the identity migration`, { timeout: 15000 }, async t => {
    const { dir, open } = v1(t);
    const child = fork(path.join(root, 'test/helpers/migration-child.js'), [dir, stage], { cwd: dir, env: { PATH: process.env.PATH }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const [message] = await once(child, 'message'); assert.equal(message.stage, stage);
    const exited = once(child, 'exit'); child.kill('SIGKILL'); assert.deepEqual(await exited, [null, 'SIGKILL']);
    const store = open(); const refs = store.identities.references();
    assert.equal(refs.length, 9);
    if (message.references) assert.deepEqual(store.db.prepare('SELECT * FROM row_identities ORDER BY source, position').all().map(r => ({ ...r })), message.references);
    store.close(); assert.deepEqual(open().identities.references(), refs);
  });
}

test('identity API supports reliable lookups/corrections without changing LivePoster records', async t => {
  const { dir, own } = isolated(t, { ...empty(), plex: [film('plex', 'a', { thumb: 'http://private.example.test/poster?token=fixture-secret', tmdbId: 101 })] });
  const engine = new Catalog({ dataDir: dir, sources: {}, tmdb: {}, omdb: {} }, { adapters: {} });
  const service = await createService({ config: engine.config, catalog: engine, token: TOKEN, refreshInterval: 0 });
  own(service);
  const client = new CatalogClient({ url: service.url, token: TOKEN, dataDir: path.join(dir, 'consumer') });
  const snapshot = await client.snapshot();
  const reference = snapshot.identities[0];
  const listing = await client.request('GET', '/v1/movies');
  assert.equal(listing.movies.length, 1);
  assert.equal(listing.movies[0].id, reference.movieId);
  assert.equal(JSON.stringify(listing).includes('fixture-secret'), false);
  assert.equal(JSON.stringify(listing).includes('private.example'), false);
  assert.equal(JSON.stringify(listing).includes('nativeItemId'), false);
  assert.equal((await client.request('GET', `/v1/editions/${reference.editionId}`)).known, false);
  const changed = await client.request('POST', `/v1/copies/${reference.copyId}/edition`, { label: 'Extended Cut' });
  assert.equal(changed.editionId, reference.editionId);
  engine.tmdbClient = { getMovieDetails: async id => ({ id, overview: 'Corrected' }), getPosterUrl: () => null };
  await client.request('POST', `/v1/copies/${reference.copyId}/metadata`, { tmdbId: 202 });
  assert.deepEqual((await client.snapshot()).identities[0], reference);
  assert.equal((await client.request('GET', `/v1/movies/${reference.movieId}`)).providerIds.tmdb, '202');
  await assert.rejects(client.request('GET', '/v1/movies/unknown'), e => e.status === 404);
  await assert.rejects(client.request('POST', `/v1/copies/${reference.copyId}/edition`, { label: '' }), e => e.status === 400);
  await assert.rejects(client.request('POST', '/v1/sources/plex/replace', {}), e => e.status === 400);
  assert.equal((await fetch(service.url + '/v1/movies')).status, 401);
  save(engine.cache, 'jellyfin', [film('jellyfin', 'other', { title: 'Another Fixture', year: 2020 })]);
  engine.restore();
  const other = ref(engine.cache, 'jellyfin');
  await assert.rejects(client.request('POST', `/v1/copies/${other.copyId}/edition`, { editionId: reference.editionId }), e => e.status === 400);
  assert.equal((await client.request('GET', '/v1/health')).status, 'ok');
  await client.request('POST', '/v1/movies/merge', { fromId: other.movieId, intoId: reference.movieId });
  assert.equal((await client.request('GET', `/v1/movies/${other.movieId}`)).id, reference.movieId);
  assert.equal((await client.request('GET', `/v1/editions/${other.editionId}`)).id, other.editionId);
  const split = await client.request('POST', `/v1/copies/${other.copyId}/split`, {});
  assert.notEqual(split.id, reference.movieId);
  const replaced = await client.request('POST', '/v1/sources/jellyfin/replace', { confirm: true });
  assert.match(replaced.sourceInstanceId, /^source_/);
  assert.equal((await client.snapshot()).sources.jellyfin.length, 0);
  assert.equal((await client.request('GET', `/v1/copies/${other.copyId}`)).present, false);

});

test('provider evidence from a richer secondary copy links a localized third-source title', t => {
  const { open } = isolated(t); const store = open();
  store.set('kaleidescape', [film('kaleidescape', 'k1')]);
  store.set('plex', [film('plex', 'p1', { tmdbId: 101 })]);
  store.set('jellyfin', [film('jellyfin', 'j1', { title: 'Localized Title', providerIds: { tmdb: '101' } })]);
  assert.equal(store.save(), true, store.lastError);
  assert.equal(new Set(store.identities.references().map(r => r.movieId)).size, 1);
});

test('explicit loss of edition information does not reinterpret an existing known edition ID', t => {
  const { open } = isolated(t); const store = open();
  save(store, 'plex', [film('plex', 'p1', { editionTitle: 'Extended Cut' })]);
  const before = ref(store, 'plex');
  save(store, 'plex', [film('plex', 'p1', { editionTitle: null })]);
  const after = ref(store, 'plex');
  assert.equal(after.copyId, before.copyId);
  assert.equal(after.movieId, before.movieId);
  assert.notEqual(after.editionId, before.editionId);
  assert.equal(store.identities.edition(after.editionId).known, false);
  assert.equal(store.identities.edition(before.editionId).label, 'Extended Cut');
  assert.equal(store.identities.edition(before.editionId).copies.length, 0);
});

test('ID-addressed metadata edits distinguish duplicate legacy titles and retain both bindings', async t => {
  const { dir, own } = isolated(t, { ...empty(), plex: [film('plex', undefined), film('plex', undefined, { overview: 'Second copy' })] });
  const engine = new Catalog({ dataDir: dir, sources: {}, tmdb: {}, omdb: {} }, { adapters: {} }); own(engine);
  engine.tmdbClient = { getMovieDetails: async id => ({ id, overview: 'Exact corrected copy' }), getPosterUrl: () => null };
  const before = engine.cache.identities.references();
  await engine.updateCopyMetadata(before[1].copyId, 303);
  assert.deepEqual(engine.cache.identities.references(), before);
  assert.equal(engine.plexLibrary[0].tmdbId, undefined);
  assert.equal(engine.plexLibrary[1].tmdbId, 303);
});
