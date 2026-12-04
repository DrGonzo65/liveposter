const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const server = require('../helpers/server');
const { clone } = require('../helpers/sandbox');

test('library routes preserve envelope, source records, combined sources and metadata quality', async t => {
  const { request, monitor } = await server(t);
  assert.deepEqual(await request('/api/library'), {
    status: 200, body: { source: 'all', count: 7, movies: clone(monitor.getLibrary()) }
  });
  assert.deepEqual((await request('/api/library?source=plex')).body, {
    source: 'plex', count: 3, movies: clone(monitor.plexLibrary)
  });
  const { body } = await request('/api/movies/all?source=kaleidescape');
  assert.equal(body.source, 'kaleidescape');
  assert.equal(body.count, 4);
  assert.deepEqual(body.movies[0].metadataQuality, {
    hasTitle: true, hasPoster: true, hasTagline: false, hasRating: true,
    hasRT: false, hasTmdb: true, complete: true
  });
  assert.deepEqual(body.movies[0].sources, undefined);
});

test('random endpoint returns a movie directly, defaults to Kaleidescape, and reports empty selection', async t => {
  const { request, monitor } = await server(t);
  monitor.config.allowedRatings = ['PG-13'];
  assert.equal((await request('/api/random')).body.handle, 'fixture-k4');
  monitor.config.allowedRatings = ['G'];
  assert.deepEqual(await request('/api/random?source=all'), {
    status: 404, body: { error: 'No movies available' }
  });
});

test('status, loading, config and health retain display startup contracts', async t => {
  const { request } = await server(t);
  assert.deepEqual((await request('/api/status')).body, {
    playing: false, source: null, content: null, lastChecked: null
  });
  assert.deepEqual((await request('/api/config')).body, {
    pollInterval: 10000, slideshowInterval: 30000,
    systems: { kaleidescape: false, plex: false, jellyfin: false }
  });
  const loading = (await request('/api/loading')).body;
  assert.equal(loading.ready, true);
  assert.equal(loading.rebuilding, false);
  assert.equal(loading.needsSetup, true);
  assert.deepEqual(loading.configured, { kaleidescape: false, plex: false, jellyfin: false, tmdb: false });
  const health = (await request('/api/health')).body;
  assert.equal(health.status, 'ok');
  assert.equal(typeof health.serverStartTime, 'number');
  assert.ok(!Number.isNaN(Date.parse(health.timestamp)));
});

test('settings retain saved-over-environment precedence and mask all credential fields', async t => {
  const { request } = await server(t, {
    env: { PLEX_TOKEN: 'env-token-fake', DISPLAY_SCALE: '2', JELLYFIN_API_KEY: 'env-jelly-fake' },
    settings: { plex: { token: 'saved-token-fake', url: 'http://plex.example.test' }, displayScale: 1.5,
      tmdb: { apiKey: 'fixture-api-key', readToken: 'fixture-read-token' }, omdb: { apiKey: 'tiny' } }
  });
  const { body } = await request('/api/settings');
  assert.equal(body.displayScale, 1.5);
  assert.equal(body.plex.token, '••••••••fake');
  assert.equal(body.jellyfin.apiKey, '••••••••fake');
  assert.equal(body.tmdb.apiKey, '••••••••-key');
  assert.equal(body.tmdb.readToken, '••••••••oken');
  assert.equal(body.omdb.apiKey, '••••••••');
  assert.equal(body.plex.url, 'http://plex.example.test');
});

test('_FILE wins over environment; saving masks never persists environment-only secrets', async t => {
  // A test-owned file outside the application sandbox stands in for a Docker secret.
  const os = require('node:os');
  const secretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liveposter-secret-fixture-'));
  t.after(() => fs.rmSync(secretDir, { recursive: true, force: true }));
  const secretFile = path.join(secretDir, 'token');
  fs.writeFileSync(secretFile, ' fixture-file-token\n');
  const { request, monitor, dir } = await server(t, { env: {
    PLEX_TOKEN: 'fixture-env-token', PLEX_TOKEN_FILE: secretFile, TMDB_API_KEY: 'fixture-env-key'
  } });
  assert.equal(monitor.config.plex.token, 'fixture-file-token');
  const initial = (await request('/api/settings')).body;
  assert.deepEqual(await request('/api/settings', { plex: { token: initial.plex.token }, tmdb: { apiKey: initial.tmdb.apiKey }, displayScale: 2 }), {
    status: 200, body: { success: true }
  });
  const saved = JSON.parse(fs.readFileSync(path.join(dir, '.cache/settings.json'), 'utf8'));
  assert.equal(saved.plex.token, undefined);
  assert.equal(saved.tmdb.apiKey, undefined);
  assert.equal(monitor.config.plex.token, 'fixture-file-token');
  assert.equal(fs.existsSync(path.join(dir, '.env')), false);
  assert.deepEqual((await request('/api/display-scale')).body, { scale: 2 });
});

test('partial settings updates preserve stored fields; masked values retain and empty values clear secrets', async t => {
  const { request, monitor, dir } = await server(t, { settings: {
    plex: { url: 'http://plex.example.test', token: 'fixture-stored-token' }, slideshowInterval: 45000
  } });
  const initial = (await request('/api/settings')).body;
  await request('/api/settings', { plex: { token: initial.plex.token }, displayScale: 2 });
  let stored = JSON.parse(fs.readFileSync(path.join(dir, '.cache/settings.json'), 'utf8'));
  assert.equal(stored.plex.token, 'fixture-stored-token');
  assert.equal(stored.plex.url, 'http://plex.example.test');
  assert.equal(stored.slideshowInterval, 45000);
  await request('/api/settings', { plex: { token: '' } });
  stored = JSON.parse(fs.readFileSync(path.join(dir, '.cache/settings.json'), 'utf8'));
  assert.equal(stored.plex.token, '');
  assert.equal(monitor.config.plex.token, '');
});

test('source settings default on, respect saved overrides, and activate newly enabled sources', async t => {
  const { request, monitor, calls } = await server(t, {
    env: { PLEX_ENABLED: 'false', JELLYFIN_ENABLED: 'off' },
    settings: { sources: { plex: true } }
  });
  assert.deepEqual(clone(monitor.config.sources), { kaleidescape: true, plex: true, jellyfin: false });
  await request('/api/settings', { sources: { plex: false } });
  assert.equal(monitor.getLibrary().some(m => m.sources.includes('plex')), false);
  await request('/api/settings', { sources: { jellyfin: true } });
  assert.deepEqual(calls.activated, [['jellyfin']]);
  assert.equal(monitor.config.sources.plex, false);
});

test('metadata endpoints retain validation, success payloads, and surfaced provider errors', async t => {
  const { request, monitor, collector } = await server(t);
  assert.deepEqual(await request('/api/movies/search'), { status: 400, body: { error: 'Title is required' } });
  assert.equal((await request('/api/movies/update', {})).status, 400);
  assert.equal((await request('/api/movies/toggle-slideshow', {})).status, 400);
  assert.deepEqual(await request('/api/movies/toggle-slideshow', { source: 'plex', title: 'Missing', enabled: false }), {
    status: 500, body: { error: 'Movie not found in library' }
  });
  const toggled = await request('/api/movies/toggle-slideshow', { source: 'kaleidescape', title: 'The Lantern', enabled: true });
  assert.equal(toggled.body.success, true);
  assert.equal(toggled.body.movie.slideshowEnabled, true);
  collector.tmdbClient = {
    getMovieDetails: async id => ({ id, overview: 'Fixed', poster_path: '/fixed.jpg' }),
    getPosterUrl: p => `https://art.example.test${p}`, imageBaseUrl: 'https://art.example.test/'
  };
  const updated = await request('/api/movies/update', { source: 'kaleidescape', originalTitle: 'The Lantern', tmdbId: 900099 });
  assert.equal(updated.body.success, true);
  assert.equal(updated.body.movie.tmdbId, 900099);
  monitor.searchMovieAlternatives = async () => [{ id: 900099, title: 'The Lantern' }];
  assert.deepEqual((await request('/api/movies/search?title=Lantern&year=2001')).body, {
    results: [{ id: 900099, title: 'The Lantern' }]
  });
  monitor.searchMovieAlternatives = async () => { throw new Error('fixture provider unavailable'); };
  assert.deepEqual(await request('/api/movies/search?title=Lantern'), {
    status: 500, body: { error: 'fixture provider unavailable' }
  });
});

test('cache rebuild acknowledges background work without restarting the server and rejects overlaps', async t => {
  const { request, monitor, calls } = await server(t);
  assert.deepEqual(await request('/api/clear-cache', {}), {
    status: 200, body: { success: true, message: 'Cache cleared. Rebuilding metadata in the background — the display keeps running.' }
  });
  assert.equal(calls.rebuilds, 1);
  assert.equal((await request('/api/health')).status, 200);
  monitor.isRebuilding = true;
  assert.deepEqual(await request('/api/clear-cache', {}), {
    status: 409, body: { error: 'A metadata rebuild is already running' }
  });
  assert.equal(calls.rebuilds, 1);
});

test('an external catalog does not require duplicating discovery credentials in LivePoster', async t => {
  const { request } = await server(t, { env: { COLLECTOR_EXTERNAL: 'true', COLLECTOR_URL: 'http://collector.example.test' } });
  const { body } = await request('/api/loading');
  assert.equal(body.needsSetup, false);
  assert.equal(body.configured.tmdb, false);
});
