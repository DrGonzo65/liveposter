const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Catalog = require('./lib/catalog');
const loadConfig = require('./lib/config');
const Publisher = require('./lib/publisher');
const { configuredSecrets } = require('./lib/safe-export');

function acquireLock(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'collector.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      fs.writeFileSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      if (!Number.isInteger(pid) || pid <= 0) throw new Error('Invalid collector lock; inspect before removing');
      try { process.kill(pid, 0); }
      catch (probe) {
        if (probe.code === 'ESRCH') { fs.unlinkSync(file); continue; }
        throw probe;
      }
      throw new Error('Another collector owns this data directory');
    }
  }
  throw new Error('Could not acquire collector ownership');
}

async function createService({ config, token, exportToken, catalog, port = 0, refreshInterval = 300000, publishing, publishInterval = 30000, lock = true, host = '127.0.0.1' }) {
  if (!token || token.length < 16) throw new Error('A collector token of at least 16 characters is required');
  if (exportToken && (typeof exportToken !== 'string' || exportToken.length < 16 || exportToken === token || configuredSecrets(config).includes(exportToken))) throw new Error('Export token must be distinct from collector and media credentials and at least 16 characters');
  const release = lock ? acquireLock(config.dataDir) : () => {};
  let engine;
  try {
    engine = catalog || new Catalog(config);
  } catch (error) { release(); throw error; }
  let publisher;
  let publishingError = false;
  if (publishing) {
    try { publisher = new Publisher(engine, { ...publishing, secrets: [token, exportToken, ...configuredSecrets(config)].filter(Boolean) }); }
    catch { publishingError = true; }
  }
  const publishingStatus = () => publisher ? publisher.status() : { enabled: !!publishing, state: publishingError ? 'configuration-error' : 'disabled' };
  const publishSecrets = [token, exportToken, publishing?.token].filter(Boolean);
  const app = express();
  app.use((req, res, next) => {
    const supplied = Buffer.from(req.get('authorization') || '');
    const matches = value => {
      if (!value) return false;
      const expected = Buffer.from(`Bearer ${value}`);
      return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
    };
    const exportRead = req.method === 'GET' && ['/v1/export/seven-seats', '/v2/export/seven-seats'].includes(req.path);
    if (!matches(token) && !(exportRead && matches(exportToken))) return res.status(401).json({ error: 'Unauthorized' });
    next();
  });
  app.use(express.json({ limit: '1mb' }));
  let pending = Promise.resolve();
  let active = false;
  let lastError = null;
  const queue = job => {
    const result = pending.then(async () => {
      active = true;
      try { const value = await job(); lastError = null; return value; }
      catch (error) { if (!error.status || error.status >= 500) lastError = 'Catalog operation failed'; throw error; }
      finally { active = false; }
    });
    pending = result.catch(() => {});
    return result;
  };
  const route = fn => async (req, res) => {
    try { res.json(await fn(req)); }
    catch (error) { res.status(error.status || 500).json({ error: error.message }); }
  };
  app.get(['/v1/export/seven-seats', '/v2/export/seven-seats'], (req, res) => {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    if (Object.keys(req.query).length) return res.status(400).json({ error: 'Export endpoint does not accept query parameters' });
    try {
      // This synchronous transaction reads committed records and persists only
      // export bookkeeping. It does not wait behind asynchronous device scans.
      const snapshot = engine.exportSevenSeats({ version: req.path.startsWith('/v2/') ? 2 : 1, secrets: publishSecrets });
      const etag = `"${crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')}"`;
      res.set('ETag', etag);
      if (req.get('if-none-match') === etag) return res.status(304).end();
      res.json(snapshot);
    } catch { res.status(503).json({ error: 'Safe catalog export is unavailable' }); }
  });
  app.get('/v1/export/seven-seats/policy', route(() => engine.exportPolicy()));
  app.put('/v1/export/seven-seats/policy', route(req => engine.setExportPolicy(req.body)));
  app.get('/v1/publishing', (req, res) => res.json(publishingStatus()));
  app.post('/v1/publishing/resume', route(req => {
    if (!publisher) throw Object.assign(new Error('Publishing is not configured'), { status: 409 });
    const status = publisher.resume();
    void publisher.tick();
    return status;
  }));
  app.post('/v1/publishing/rebind', route(req => {
    if (!publisher || req.body?.confirm !== true) throw Object.assign(new Error('Explicit publishing rebind confirmation is required'), { status: 400 });
    const status = publisher.resume({ rebind: true });
    void publisher.tick();
    return status;
  }));
  app.get('/v1/health', (req, res) => res.json({ apiVersion: 1, status: lastError || Object.values(engine.sourceHealth).some(s => s.status === 'stale') ? 'degraded' : 'ok', active, error: lastError,
    publishing: publishingStatus(), storage: { type: 'sqlite', schemaVersion: engine.cache.schemaVersion, importedFromJson: engine.cache.migration?.from === 'json' } }));
  app.get('/v1/catalog', (req, res) => res.json({ ...engine.snapshot(), rebuilding: active }));
  app.get('/v1/movies', route(() => ({ movies: engine.movies() })));
  app.get('/v1/movies/:id', route(req => engine.movie(req.params.id)));
  app.get('/v1/editions/:id', route(req => engine.edition(req.params.id)));
  app.get('/v1/copies/:id', route(req => engine.copyDetails(req.params.id)));
  app.post('/v1/movies/merge', route(req => {
    const { fromId, intoId } = req.body;
    if (typeof fromId !== 'string' || typeof intoId !== 'string') throw Object.assign(new Error('Movie IDs are required'), { status: 400 });
    return queue(() => engine.mergeMovies(fromId, intoId));
  }));
  app.post('/v1/copies/:id/split', route(req => queue(() => engine.splitCopy(req.params.id))));
  app.post('/v1/copies/:id/edition', route(req => {
    const { label, editionId } = req.body;
    if ((label === undefined) === (editionId === undefined) || (editionId !== undefined && typeof editionId !== 'string')) throw Object.assign(new Error('Specify either label (or null) or editionId'), { status: 400 });
    return queue(() => engine.setEdition(req.params.id, { label, editionId }));
  }));
  app.post('/v1/copies/:id/metadata', route(req => {
    const { tmdbId, mediaType = 'movie' } = req.body;
    if (!Number.isInteger(Number(tmdbId)) || Number(tmdbId) <= 0 || !['movie', 'tv'].includes(mediaType)) throw Object.assign(new Error('Invalid metadata match'), { status: 400 });
    return queue(() => engine.updateCopyMetadata(req.params.id, Number(tmdbId), mediaType));
  }));
  app.post('/v1/sources/:source/replace', route(req => {
    if (req.body.confirm !== true) throw Object.assign(new Error('Explicit source replacement confirmation is required'), { status: 400 });
    return queue(() => engine.replaceSource(req.params.source));
  }));
  app.post('/v1/refresh', (req, res) => {
    if (active) return res.status(409).json({ error: 'A catalog operation is already running' });
    queue(() => engine.loadLibraries()).catch(() => {});
    res.status(202).json({ success: true });
  });
  app.post('/v1/metadata/search', route(req => {
    if (typeof req.body.title !== 'string' || !req.body.title) throw Object.assign(new Error('Title is required'), { status: 400 });
    return queue(() => engine.searchMovieAlternatives(req.body.title, req.body.year));
  }));
  app.post('/v1/metadata/match', route(req => {
    const { source, originalTitle, tmdbId, mediaType = 'movie' } = req.body;
    if (!['kaleidescape', 'plex', 'jellyfin'].includes(source) || typeof originalTitle !== 'string' || !Number.isInteger(Number(tmdbId)) || Number(tmdbId) <= 0 || !['movie', 'tv'].includes(mediaType)) {
      throw Object.assign(new Error('Invalid metadata match'), { status: 400 });
    }
    return queue(() => engine.updateMovieMetadata(source, originalTitle, Number(tmdbId), mediaType));
  }));
  app.post('/v1/config', route(req => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw Object.assign(new Error('Invalid configuration'), { status: 400 });
    const next = { ...engine.config };
    for (const key of ['sources', 'kaleidescape', 'plex', 'jellyfin', 'tmdb', 'omdb']) {
      if (req.body[key] !== undefined) {
        if (!req.body[key] || typeof req.body[key] !== 'object' || Array.isArray(req.body[key])) throw Object.assign(new Error('Invalid configuration section'), { status: 400 });
        next[key] = { ...req.body[key] };
      }
    }
    if (publishing?.token && configuredSecrets(next).includes(publishing.token)) throw Object.assign(new Error('Publish token must remain distinct from media credentials'), { status: 400 });
    if (exportToken && configuredSecrets(next).includes(exportToken)) throw Object.assign(new Error('Export token must remain distinct from media credentials'), { status: 400 });
    // Configuration is ephemeral: standalone config is owned by its operator;
    // bundled resolved values are resupplied from legacy settings on restart.
    return queue(async () => {
      engine.config = next;
      engine.initializeClients();
      engine.rebuildCombinedLibrary();
      setImmediate(refresh);
      return { success: true };
    });
  }));
  app.use((err, req, res, next) => res.status(400).json({ error: 'Invalid request body' }));
  const listener = await new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => resolve(server));
    server.once('error', error => { engine.close?.(); release(); reject(error); });
  });
  const refresh = () => {
    if (!active) queue(() => engine.loadLibraries()).catch(() => {});
  };
  const timer = refreshInterval > 0 ? setInterval(refresh, refreshInterval) : null;
  refresh();
  const publishTimer = publisher && publishInterval > 0 ? setInterval(() => { void publisher.tick(); }, publishInterval) : null;
  if (publisher) void publisher.tick();
  let closing;
  return { engine, url: `http://127.0.0.1:${listener.address().port}`, close() {
    if (closing) return closing;
    closing = (async () => {
      if (timer) clearInterval(timer);
      if (publishTimer) clearInterval(publishTimer);
      if (publisher) await publisher.close();
      await new Promise(resolve => { listener.close(resolve); listener.closeAllConnections(); });
      await pending;
      try { engine.close?.(); } finally { release(); }
    })();
    return closing;
  } };
}

if (require.main === module) {
  let servicePromise;
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try { if (servicePromise) await (await servicePromise).close(); }
    finally { process.exit(0); }
  };
  // Install before opening storage so a signal during startup cannot strand a lock.
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  process.once('disconnect', shutdown);
  const start = async config => {
    const publishUrl = process.env.SEVEN_SEATS_PUBLISH_URL;
    const publishToken = require('./lib/token')(process.env, 'SEVEN_SEATS_PUBLISH_TOKEN');
    servicePromise = createService({ config, publishing: publishUrl || publishToken ? { url: publishUrl, token: publishToken } : undefined, token: require('./lib/token')(), exportToken: require('./lib/token')(process.env, 'CATALOG_EXPORT_TOKEN'),
      host: process.env.COLLECTOR_HOST || '127.0.0.1', port: Number(process.env.COLLECTOR_PORT || 0) });
    const service = await servicePromise;
    if (stopping) return;
    if (process.send) process.send({ type: 'ready', url: service.url });
    else console.log(`Catalog collector listening on ${service.url}`);
  };
  const fail = error => { console.error('Collector failed:', error.message); process.exit(1); };
  if (process.env.COLLECTOR_BOOTSTRAP === 'ipc') {
    process.once('message', config => start(config).catch(fail));
  } else {
    require('dotenv').config();
    Promise.resolve().then(() => start(loadConfig({ dataDir: process.env.CATALOG_DATA_DIR }))).catch(fail);
  }
}
module.exports = { createService, acquireLock };
