const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const CacheManager = require('../../lib/cache');
const assert = require('node:assert/strict');
const axios = require('axios');
const fixture = require('../fixtures/library.json');

const root = path.resolve(__dirname, '../..');
const quiet = { log() {}, warn() {}, error() {} };
const clone = value => JSON.parse(JSON.stringify(value));
let externalAttempts = 0;
// Source/provider I/O must be explicitly faked. Fail even if production code
// catches the rejection and falls back to cached data.
const blockedTransport = async () => {
  externalAttempts++;
  throw new Error('Unexpected external HTTP request in compatibility test');
};
axios.defaults.adapter = blockedTransport;
// CI may install the collector's separately locked dependency tree.
createRequire(path.join(root, 'collector/package.json'))('axios').defaults.adapter = blockedTransport;

// Execute the unchanged module with only its cache location replaced. Never
// chdir, load the household .env/settings/cache, or patch the process module loader.
function loadModule(relativePath, overrides = {}, globals = {}) {
  const filename = path.join(root, relativePath);
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports,
    require: name => Object.hasOwn(overrides, name) ? overrides[name] : localRequire(name),
    __filename: filename, __dirname: path.dirname(filename),
    console: quiet, setTimeout, clearTimeout, setInterval, clearInterval,
    ...globals
  }, { filename });
  return module.exports;
}

function sandbox(t, overrides = {}) {
  const attemptsBefore = externalAttempts;
  t.after(() => assert.equal(externalAttempts, attemptsBefore, 'test attempted external HTTP'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liveposter-compat-'));

  const Catalog = require('../../collector/lib/catalog');
  const config = {
    sources: {}, kaleidescape: {}, plex: {}, jellyfin: {}, tmdb: {}, omdb: {},
    dataDir: path.join(dir, '.cache'),
    allowedRatings: ['G', 'PG', 'PG-13', 'R', 'NC-17', 'NR']
  };
  const collector = new Catalog(config, { adapters: {} });
  const Monitor = loadModule('lib/monitor.js', overrides);
  const client = {
    cached: () => null,
    snapshot: async () => collector.snapshot(),
    request: async (method, route, body) => {
      if (route === '/v1/metadata/match') return collector.updateMovieMetadata(body.source, body.originalTitle, body.tmdbId, body.mediaType);
      if (route === '/v1/metadata/search') return collector.searchMovieAlternatives(body.title, body.year);
      if (route === '/v1/refresh') return collector.clearCacheAndReload();
      if (route === '/v1/config') { collector.config = { ...collector.config, ...body }; return { success: true }; }
      throw new Error('Unexpected fixture collector route');
    }
  };
  const monitor = new Monitor(config, { catalog: client });
  const library = clone(fixture);
  for (const source of ['kaleidescape', 'plex', 'jellyfin']) {
    collector[`${source}Library`] = library[source];
    collector.cache.set(source, library[source]);
  }
  if (!collector.cache.save()) throw new Error(collector.cache.lastError);
  collector.rebuildCombinedLibrary();
  monitor.applySnapshot(collector.snapshot());
  t.after(() => { monitor.stop(); collector.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, monitor, Monitor, collector };
}

module.exports = { sandbox, loadModule, root, quiet, clone, fixture };
