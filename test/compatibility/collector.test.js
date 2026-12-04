const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { fork, spawn } = require('node:child_process');
const Catalog = require('../../collector/lib/catalog');
const { createService } = require('../../collector/service');
const CatalogClient = require('../../lib/catalog-client');
const Monitor = require('../../lib/monitor');
const SQLiteStore = require('../../collector/lib/sqlite-store');
const { fixture, clone, root } = require('../helpers/sandbox');
const TOKEN = 'fixture-collector-token-0123456789';

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-integration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function config(dataDir) {
  return { dataDir, sources: {}, kaleidescape: {}, plex: {}, jellyfin: {}, tmdb: {}, omdb: {} };
}
async function running(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-integration-'));
  fs.writeFileSync(path.join(dataDir, 'movies.json'), JSON.stringify(fixture));
  const engine = new Catalog(config(dataDir), { adapters: {} });
  const service = await createService({ config: engine.config, token: TOKEN, catalog: engine, refreshInterval: 0 });
  t.after(async () => { await service.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const client = new CatalogClient({ url: service.url, token: TOKEN, dataDir: path.join(dataDir, 'consumer') });
  return { service, client, engine, dataDir };
}

test('standalone API is authenticated and LivePoster consumes its real HTTP snapshot', async t => {
  const { service, client, engine, dataDir } = await running(t);
  assert.equal((await fetch(service.url + '/v1/catalog')).status, 401);
  const health = await client.request('GET', '/v1/health');
  assert.equal(health.apiVersion, 1);
  assert.deepEqual(health.storage, { type: 'sqlite', schemaVersion: 2, importedFromJson: true });
  const monitor = new Monitor({ ...config(path.join(dataDir, 'display')), collector: { url: service.url, token: TOKEN } });
  t.after(() => monitor.stop());
  await monitor.loadLibraries();
  assert.equal(monitor.getLibrary().length, 7);
  assert.equal(monitor.catalogHealth.available, true);
  assert.deepEqual(clone(monitor.getLibrary('plex')), fixture.plex);
  assert.equal(fs.existsSync(path.join(dataDir, engine.cache.migration.backup)), true);
  assert.equal(fs.readFileSync(path.join(dataDir, engine.cache.migration.backup), 'utf8'), JSON.stringify(fixture));
  assert.equal(monitor.cache, undefined);
  assert.equal(monitor.tmdbClient, undefined);
  assert.equal(engine.getLibrary().length, 7);
});

test('metadata edits cross the API and persist; slideshow choices belong only to LivePoster', async t => {
  const { service, engine, dataDir } = await running(t);
  engine.tmdbClient = {
    getMovieDetails: async id => ({ id, overview: 'HTTP corrected', poster_path: '/corrected.jpg' }),
    getPosterUrl: p => `https://art.example.test${p}`, imageBaseUrl: 'https://art.example.test/'
  };
  const monitor = new Monitor({ ...config(path.join(dataDir, 'display')), collector: { url: service.url, token: TOKEN } });
  t.after(() => monitor.stop());
  await monitor.loadLibraries();
  await monitor.toggleMovieSlideshow('kaleidescape', 'The Lantern', true);
  assert.equal(engine.kaleidescapeLibrary[0].slideshowEnabled, false);
  const result = await monitor.updateMovieMetadata('kaleidescape', 'The Lantern', 12345);
  assert.equal(result.movie.slideshowEnabled, true);
  assert.equal(monitor.getLibrary('kaleidescape')[0].overview, 'HTTP corrected');
  const reopened = new SQLiteStore(dataDir);
  const disk = reopened.cache;
  reopened.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'movies.json'), 'utf8')), fixture);
  assert.equal(disk.kaleidescape[0].tmdbId, 12345);
  assert.equal(disk.kaleidescape[0].slideshowEnabled, false);
  assert.equal(fs.existsSync(path.join(dataDir, 'display/display-preferences.json')), true);
});

test('a populated consumer retains its snapshot through an outage and can restart from disk', async t => {
  const { client, service, dataDir } = await running(t);
  const snapshot = await client.snapshot();
  await service.close();
  // Prevent a second close via the registered cleanup hook.
  service.close = async () => {};
  await assert.rejects(client.snapshot());
  assert.deepEqual(client.cached(), snapshot);
  const monitor = new Monitor({ ...config(path.join(dataDir, 'consumer')), collector: { url: service.url, token: TOKEN } });
  monitor.startPolling = () => {};
  t.after(() => monitor.stop());
  await monitor.start();
  assert.equal(monitor.getLibrary().length, 7);
  assert.equal(monitor.catalogHealth.available, false);
});

test('collector rejects conflicting ownership and preserves malformed legacy input', async t => {
  const { dataDir, engine } = await running(t);
  await assert.rejects(createService({ config: engine.config, token: TOKEN }), /owns this data directory/);
  const badDir = temporary(t);
  fs.writeFileSync(path.join(badDir, 'movies.json'), '{malformed');
  await assert.rejects(createService({ config: config(badDir), token: TOKEN }), /[Ii]nvalid/);
  assert.equal(fs.readFileSync(path.join(badDir, 'movies.json'), 'utf8'), '{malformed');
  assert.equal(fs.existsSync(path.join(badDir, 'collector.lock')), false);
});

test('invalid protocol snapshots never replace a usable consumer cache', async t => {
  const { client } = await running(t);
  const before = await client.snapshot();
  client.request = async () => ({ apiVersion: 999, sources: {} });
  await assert.rejects(client.snapshot(), /Unsupported/);
  assert.deepEqual(client.cached(), before);
});

test('collector refresh conflicts while busy and later recovers; invalid commands are rejected', async t => {
  const { client, engine } = await running(t);
  let release;
  engine.loadLibraries = () => new Promise(resolve => { release = resolve; });
  await client.request('POST', '/v1/refresh', {});
  await assert.rejects(client.request('POST', '/v1/refresh', {}), error => error.status === 409);
  await assert.rejects(client.request('POST', '/v1/metadata/match', {}), error => error.status === 400);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await client.request('GET', '/v1/health')).active, false);
});

test('collector executable runs without LivePoster or device credentials', { timeout: 15000 }, async t => {
  const dataDir = temporary(t);
  fs.writeFileSync(path.join(dataDir, 'movies.json'), JSON.stringify(fixture));
  // Explicit environment keeps household .env out of the child process. Its cwd
  // is empty; only the test fixture is visible as catalog configuration.
  const child = fork(path.join(root, 'collector/service.js'), [], {
    cwd: dataDir, env: { PATH: process.env.PATH, CATALOG_DATA_DIR: dataDir, COLLECTOR_TOKEN: TOKEN, COLLECTOR_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const [message] = await once(child, 'message');
  assert.equal(message.type, 'ready');
  const client = new CatalogClient({ url: message.url, token: TOKEN, dataDir: path.join(dataDir, 'client') });
  assert.equal((await client.snapshot()).sources.kaleidescape.length, 4);
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
  assert.equal(fs.existsSync(path.join(dataDir, 'collector.lock')), false);
});

test('existing server.js command launches both processes and exits cleanly on SIGTERM', { timeout: 15000 }, async t => {
  const dataDir = temporary(t);
  fs.writeFileSync(path.join(dataDir, 'movies.json'), JSON.stringify(fixture));
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    cwd: dataDir, env: { PATH: process.env.PATH, LIVEPOSTER_DATA_DIR: dataDir, PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stderr.on('data', chunk => { logs += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => {
      logs += chunk;
      if (logs.includes('Media library loaded and ready')) resolve();
    });
    child.once('exit', code => reject(new Error(`Launcher exited ${code}: ${logs}`)));
  });
  assert.equal(fs.existsSync(path.join(dataDir, 'collector.lock')), true);
  const lock = path.join(dataDir, 'collector.lock');
  const oldPid = Number(fs.readFileSync(lock, 'utf8'));
  process.kill(oldPid, 'SIGKILL');
  let restarted = false;
  for (let i = 0; i < 100; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    if (fs.existsSync(lock) && Number(fs.readFileSync(lock, 'utf8')) !== oldPid) { restarted = true; break; }
  }
  assert.equal(restarted, true, 'launcher restarts a failed collector');
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
  assert.equal(fs.existsSync(path.join(dataDir, 'collector.lock')), false);
});

test('external collector deployment starts only the LivePoster consumer and needs no local metadata keys', { timeout: 15000 }, async t => {
  const { service } = await running(t);
  const dataDir = temporary(t);
  const child = spawn(process.execPath, [path.join(root, 'server.js')], {
    cwd: dataDir, env: { PATH: process.env.PATH, LIVEPOSTER_DATA_DIR: dataDir, PORT: '0', COLLECTOR_URL: service.url, COLLECTOR_TOKEN: TOKEN },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '';
  child.stderr.on('data', chunk => { logs += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { logs += chunk; if (logs.includes('Media library loaded and ready')) resolve(); });
    child.once('exit', code => reject(new Error(`External consumer exited ${code}: ${logs}`)));
  });
  assert.equal(fs.existsSync(path.join(dataDir, 'catalog-snapshot.json')), true);
  assert.equal(fs.existsSync(path.join(dataDir, 'collector.lock')), false);
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
});

test('failed persistence cannot replace a committed catalog or metadata match', async t => {
  const dataDir = temporary(t);
  fs.writeFileSync(path.join(dataDir, 'movies.json'), JSON.stringify(fixture));
  const engine = new Catalog(config(dataDir), { adapters: {} });
  const before = clone(engine.getLibrary());
  engine.plexClient = { getMovieLibrary: async () => [{ title: 'Uncommitted', year: 2020, source: 'plex' }] };
  engine.cache.save = () => false;
  await engine.loadLibraries();
  assert.deepEqual(clone(engine.getLibrary()), before);
  engine.tmdbClient = { getMovieDetails: async id => ({ id, poster_path: '/x.jpg' }), getPosterUrl: () => 'https://art.example.test/x.jpg' };
  await assert.rejects(engine.updateMovieMetadata('kaleidescape', 'The Lantern', 777), /persist/);
  assert.deepEqual(clone(engine.getLibrary()), before);
});

test('metadata-provider failure does not prevent bare source inventory from loading', async t => {
  const dataDir = temporary(t);
  const engine = new Catalog(config(dataDir), { adapters: {} });
  engine.plexClient = { getMovieLibrary: async () => [{ title: 'Bare Fixture', year: 2020, source: 'plex' }] };
  engine.tmdbClient = { initialize: async () => { throw new Error('provider offline'); }, enrichMovies: async () => { throw new Error('provider offline'); } };
  await engine.loadLibraries();
  assert.equal(engine.getLibrary()[0].title, 'Bare Fixture');
  assert.equal(engine.sourceHealth.plex.status, 'ok');
});
