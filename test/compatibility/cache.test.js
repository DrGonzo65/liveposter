const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const CacheManager = require('../../lib/cache');
const SQLiteStore = require('../../collector/lib/sqlite-store');
const { sandbox, clone, fixture } = require('../helpers/sandbox');

test('SQLite store round-trips source records, corrections and slideshow choices', t => {
  const { collector: monitor } = sandbox(t);
  assert.equal(monitor.cache.save(), true);
  const loaded = new SQLiteStore(monitor.cache.cacheDir);

  assert.equal(loaded.load(), true);
  for (const source of ['kaleidescape', 'plex', 'jellyfin']) {
    assert.deepEqual(loaded.get(source), fixture[source]);
  }
  assert.ok(!Number.isNaN(Date.parse(loaded.cache.lastUpdated)));
  assert.deepEqual(loaded.get('unknown'), []);
  loaded.close();
});

test('legacy reader rejects missing and malformed JSON without overwriting input', t => {
  const { dir } = sandbox(t);
  const legacy = new CacheManager(path.join(dir, 'legacy-reader'));
  assert.equal(legacy.load(), false);
  fs.writeFileSync(legacy.cacheFile, '{broken');
  assert.equal(legacy.load(), false);
  assert.equal(fs.readFileSync(legacy.cacheFile, 'utf8'), '{broken');
});

test('legacy merge uses cached enriched metadata and preserves display preferences', t => {
  const { collector: monitor } = sandbox(t);
  const current = [{ title: '  THE LANTERN ', year: 2001, source: 'kaleidescape' }];
  assert.deepEqual(monitor.cache.findMoviesToEnrich('kaleidescape', current), []);
  const merged = monitor.cache.mergeMovies('kaleidescape', current, []);
  assert.equal(merged[0].overview, 'Pinned fixture metadata');
  assert.equal(merged[0].slideshowEnabled, false);
  const fresh = { ...current[0], tmdbId: 42, posterUrl: 'https://art.example.test/new.jpg' };
  assert.deepEqual(monitor.cache.mergeMovies('kaleidescape', current, [fresh]), [fresh]);
});

test('new or incomplete matches require enrichment; missing year keys stay compatible', t => {
  const { collector: monitor } = sandbox(t);
  const movies = clone(fixture.plex);
  assert.deepEqual(monitor.cache.findMoviesToEnrich('plex', movies), movies.slice(1));
  assert.equal(monitor.cache.getMovieKey({ title: ' Untitled ' }), 'untitled|unknown');
});

test('cache writes remain inside the configured mounted directory', t => {
  const { dir, collector: monitor } = sandbox(t);
  monitor.cache.save();
  assert.equal(monitor.cache.cacheFile, path.join(dir, '.cache', 'catalog.sqlite'));
  assert.equal(fs.existsSync(monitor.cache.cacheFile), true);
});
