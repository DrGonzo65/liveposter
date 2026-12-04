const test = require('node:test');
const assert = require('node:assert/strict');
const { sandbox, clone } = require('../helpers/sandbox');

test('combined catalog deduplicates sources, preserves seasons/remakes and sorts titles naturally', t => {
  const { monitor } = sandbox(t);
  const combined = clone(monitor.getLibrary());
  assert.equal(combined.length, 7);
  assert.deepEqual(combined.map(m => m.title), [
    'Harbor Stories (Season 1)', 'Harbor Stories (Season 2)',
    'The Lantern', 'The Lantern', 'Voyage 8', 'Voyage 11', 'A Workshop &amp; Friends'
  ]);
  const lantern = combined.find(m => m.year === '2001');
  assert.equal(lantern.source, 'kaleidescape');
  assert.deepEqual(lantern.sources, ['kaleidescape', 'plex', 'jellyfin']);
  assert.equal(monitor.kaleidescapeLibrary[0].sources, undefined);
});

test('enriched copy beats an unenriched higher priority copy', t => {
  const { monitor } = sandbox(t);
  delete monitor.kaleidescapeLibrary[0].tmdbId;
  monitor.rebuildCombinedLibrary();
  assert.equal(monitor.getLibrary().find(m => Number(m.year) === 2001).source, 'plex');
});

test('source disable/re-enable hides its combined contribution without discarding its cache', t => {
  const { monitor, collector } = sandbox(t);
  const before = clone(collector.cache.get('kaleidescape'));
  monitor.config.sources.kaleidescape = false;
  monitor.rebuildCombinedLibrary();
  assert.equal(monitor.getLibrary().some(m => m.source === 'kaleidescape'), false);
  assert.deepEqual(collector.cache.get('kaleidescape'), before);
  assert.equal(monitor.getLibrary('kaleidescape').length, before.length);
  monitor.config.sources.kaleidescape = true;
  monitor.rebuildCombinedLibrary();
  assert.equal(monitor.getLibrary().length, 7);
});

test('slideshow selection respects disabled movies and official content ratings', t => {
  const { monitor } = sandbox(t);
  monitor.config.allowedRatings = ['PG-13'];
  assert.equal(monitor.getRandomMovie('all').handle, 'fixture-k4');
  monitor.config.allowedRatings = ['G'];
  assert.equal(monitor.getRandomMovie('all'), null);
  assert.equal(monitor.getLibrary('kaleidescape', true).some(m => m.handle === 'fixture-k1'), false);
  assert.equal(monitor.normalizeRating({ rating: 7.5, officialRating: 'TV-PG' }), 'PG');
  assert.equal(monitor.normalizeRating({ rating: 'NR-R' }), 'R');
  assert.equal(monitor.normalizeRating({ rating: 7.5 }), 'NR');
});

test('manual metadata correction and slideshow toggle survive a fresh cache load', async t => {
  const { monitor, collector } = sandbox(t);
  collector.tmdbClient = {
    getMovieDetails: async id => ({ id, overview: 'Corrected', poster_path: '/corrected.jpg' }),
    getPosterUrl: p => `https://art.example.test${p}`, imageBaseUrl: 'https://art.example.test/'
  };
  const result = await monitor.updateMovieMetadata('kaleidescape', 'The Lantern', 900099);
  assert.equal(result.success, true);
  assert.equal(result.movie.overview, 'Corrected');
  assert.equal(result.movie.slideshowEnabled, false);
  await monitor.toggleMovieSlideshow('kaleidescape', 'The Lantern', true);
  collector.cache.load();
  assert.equal(collector.cache.get('kaleidescape')[0].tmdbId, 900099);
  const Preferences = require('../../lib/display-preferences');
  assert.equal(new Preferences(monitor.config.dataDir).apply(collector.cache.get('kaleidescape')[0]).slideshowEnabled, true);
  await assert.rejects(monitor.toggleMovieSlideshow('unknown', 'The Lantern', true), /Invalid source/);
  await assert.rejects(monitor.toggleMovieSlideshow('plex', 'Missing', true), /not found/);
});

test('offline discovery retains cached Kaleidescape and Jellyfin libraries', async t => {
  const { collector } = sandbox(t);
  collector.cache.save();
  collector.config.kaleidescape.serverHost = 'library.example.test';
  collector.kaleidescapeClient = { loadMovieLibrary: async () => { throw new Error('fixture offline'); } };
  collector.jellyfinClient = { getMovieLibrary: async () => [] };
  await collector.loadLibraries();
  assert.equal(collector.kaleidescapeLibrary.length, 4);
  assert.equal(collector.jellyfinLibrary.length, 2);
  assert.equal(collector.sourceHealth.kaleidescape.status, 'stale');
});

test('playback keeps priority and enriched metadata while emitting start/change/stop', async t => {
  const { monitor } = sandbox(t);
  const events = [];
  for (const name of ['playbackStarted', 'stateChanged', 'playbackStopped']) {
    monitor.on(name, () => events.push(name));
  }
  let kaleidescapePlaying = true;
  let plexPlaying = true;
  let jellyfinPlaying = true;
  monitor.kaleidescapeClient = {
    connected: true, getPlayStatus() {}, disconnect() {},
    getCurrentState: () => ({ playing: kaleidescapePlaying, contentTitle: 'The Lantern', playStatus: '2', titleLength: 1000, playTime: 250 })
  };
  let plexChecks = 0;
  let jellyfinChecks = 0;
  monitor.plexClient = { getNowPlaying: async () => {
    plexChecks++; return plexPlaying ? { source: 'plex', title: 'Voyage 11', playing: true } : null;
  } };
  monitor.jellyfinClient = { getNowPlaying: async () => {
    jellyfinChecks++; return jellyfinPlaying ? { source: 'jellyfin', title: 'Voyage 8', playing: true } : null;
  } };
  await monitor.checkAllSystems();
  assert.equal(monitor.getCurrentState().source, 'kaleidescape');
  assert.equal(monitor.getCurrentState().content.overview, 'Pinned fixture metadata');
  assert.equal(monitor.getCurrentState().content.viewOffset, 250);
  assert.equal(plexChecks, 0);
  kaleidescapePlaying = false;
  await monitor.checkAllSystems();
  assert.equal(monitor.getCurrentState().source, 'plex');
  assert.equal(jellyfinChecks, 0);
  plexPlaying = false;
  await monitor.checkAllSystems();
  assert.equal(monitor.getCurrentState().source, 'jellyfin');
  jellyfinPlaying = false;
  await monitor.checkAllSystems();
  assert.equal(monitor.getCurrentState().content, null);
  assert.deepEqual(events, ['playbackStarted', 'stateChanged', 'stateChanged', 'playbackStopped']);
});

test('rebuild preserves last usable source data during outages and always releases its guard', async t => {
  const { collector } = sandbox(t);
  collector.cache.save();
  const before = clone(collector.getLibrary());
  collector.plexClient = { getMovieLibrary: async () => { throw new Error('fixture offline'); } };
  assert.equal(await collector.clearCacheAndReload(), true);
  assert.deepEqual(clone(collector.getLibrary()), before);
  assert.equal(collector.isRebuilding, false);
  collector.loadLibraries = async () => { throw new Error('fixture failure'); };
  await assert.rejects(collector.clearCacheAndReload(), /fixture failure/);
  assert.equal(collector.isRebuilding, false);
});

test('late catalog discovery refreshes the combined slideshow without a playback connection', async t => {
  const { monitor, collector } = sandbox(t);
  collector.config.kaleidescape.serverHost = 'library.example.test';
  const loaded = [{ handle: 'late-fixture', title: 'Late Arrival', year: '2020', source: 'kaleidescape' }];
  const requests = [];
  collector.kaleidescapeClient = { loadMovieLibrary: async host => { requests.push(host); return loaded; } };
  await collector.loadLibraries();
  await monitor.loadLibraries();
  assert.deepEqual(requests, ['library.example.test']);
  assert.equal(monitor.getLibrary().some(m => m.handle === 'late-fixture'), true);
  assert.equal(monitor.getRandomMovie('kaleidescape').title, 'Late Arrival');
});

test('overlapping playback polls are ignored and the poll guard resets after a failure', async t => {
  const { monitor } = sandbox(t);
  let release;
  let calls = 0;
  monitor.plexClient = { getNowPlaying: () => {
    calls++;
    return new Promise(resolve => { release = resolve; });
  } };
  const pending = monitor.checkAllSystems();
  await monitor.checkAllSystems();
  assert.equal(calls, 1);
  release(null);
  await pending;
  assert.equal(monitor.isPolling, false);
  monitor.plexClient.getNowPlaying = async () => { throw new Error('fixture outage'); };
  await monitor.checkAllSystems();
  assert.equal(monitor.isPolling, false);
});
