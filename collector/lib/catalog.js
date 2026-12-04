const SQLiteStore = require('./sqlite-store');
const LibraryView = require('./library-view');
const MetadataMethods = require('./metadata-methods');
const Kaleidescape = require('../adapters/kaleidescape');
const Plex = require('../adapters/plex');
const Jellyfin = require('../adapters/jellyfin');
const TMDB = require('./tmdb');
const OMDb = require('./omdb');
const { SafeExport } = require('./safe-export');

const SOURCES = ['kaleidescape', 'plex', 'jellyfin'];

class Catalog extends LibraryView {
  constructor(config, { cache, adapters } = {}) {
    super();
    this.config = config;
    this.cache = cache || new SQLiteStore(config.dataDir);
    this.adapters = adapters;
    this.sourceHealth = {};
    this.revision = 0;
    for (const source of SOURCES) this[`${source}Library`] = [];
    try { this.initializeClients(); this.restore(); }
    catch (error) { this.cache.close?.(); throw error; }
  }

  initializeClients() {
    if (this.adapters) {
      for (const source of SOURCES) this[`${source}Client`] = this.adapters[source];
    } else {
      const c = this.config;
      this.kaleidescapeClient = c.kaleidescape?.serverHost || c.kaleidescape?.playerHost
        ? new Kaleidescape(c.kaleidescape.serverHost || c.kaleidescape.playerHost) : null;
      this.plexClient = c.plex?.url && c.plex?.token ? new Plex(c.plex.url, c.plex.token) : null;
      this.jellyfinClient = c.jellyfin?.url && c.jellyfin?.apiKey ? new Jellyfin(c.jellyfin.url, c.jellyfin.apiKey) : null;
    }
    this.omdbClient = this.config.omdb?.apiKey ? new OMDb(this.config.omdb.apiKey) : null;
    this.tmdbClient = this.config.tmdb?.apiKey && this.config.tmdb?.readToken
      ? new TMDB(this.config.tmdb.apiKey, this.config.tmdb.readToken, this.omdbClient) : null;
  }

  restore() {
    if (require('fs').existsSync(this.cache.cacheFile) && !this.cache.load()) {
      throw new Error('Catalog cache is invalid; restore a backup before starting');
    }
    for (const source of SOURCES) this[`${source}Library`] = this.cache.get(source);
    this.rebuildCombinedLibrary();
  }

  snapshot() {
    return { apiVersion: 1, revision: this.cache.revision ?? this.revision, rebuilding: !!this.isRebuilding,
      sources: Object.fromEntries(SOURCES.map(s => [s, this[`${s}Library`]])),
      sourceHealth: this.sourceHealth, identities: this.cache.identities?.references() || [] };
  }

  async loadLibraries() {
    if (this.scanning) return this.scanning;
    this.scanning = this.scan();
    try { return await this.scanning; } finally { this.scanning = null; }
  }

  async scan() {
    if (this.tmdbClient && !this.tmdbClient.imageBaseUrl) {
      try { await this.tmdbClient.initialize(); }
      catch { /* Inventory remains usable without metadata enrichment. */ }
    }
    for (const source of SOURCES) {
      if (!this.isEnabled(source)) { this.sourceHealth[source] = { status: 'disabled' }; continue; }
      if (!this[`${source}Client`]) continue;
      const client = this[`${source}Client`];
      try {
        const movies = source === 'kaleidescape'
          ? await client.loadMovieLibrary(this.config.kaleidescape.serverHost || this.config.kaleidescape.playerHost)
          : await client.getMovieLibrary();
        // Legacy adapters cannot yet prove empty versus incomplete. Preserve a
        // populated source conservatively until scan-result contracts land.
        if (!Array.isArray(movies)) throw new Error('Invalid source response');
        if (!movies.length && this[`${source}Library`].length) {
          this.sourceHealth[source] = { status: 'stale', error: 'Empty scan retained previous catalog' };
          continue;
        }
        const pending = this.cache.findMoviesToEnrich(source, movies);
        let enriched = [];
        if (this.tmdbClient && pending.length) {
          try { enriched = await this.tmdbClient.enrichMovies(pending); }
          catch { /* Preserve bare inventory and any cached matches. */ }
        }
        const previous = this.cache.get(source);
        this[`${source}Library`] = this.cache.mergeMovies(source, movies, enriched);
        this.cache.set(source, this[`${source}Library`]);
        if (!this.cache.save()) {
          this.cache.set(source, previous);
          this[`${source}Library`] = previous;
          throw new Error('Could not persist catalog');
        }
        this.sourceHealth[source] = { status: 'ok', lastSuccess: new Date().toISOString() };
      } catch (error) {
        this[`${source}Library`] = this.cache.get(source);
        this.sourceHealth[source] = { status: 'stale', error: 'Source scan failed; previous catalog retained' };
      }
    }
    this.rebuildCombinedLibrary();
    this.revision++;
  }

  // A refresh does not erase identity, imported matches or the last usable view.
  async clearCacheAndReload() {
    if (this.isRebuilding || this.scanning) return false;
    this.isRebuilding = true;
    try { await this.loadLibraries(); return true; }
    finally { this.isRebuilding = false; }
  }

  exportSevenSeats(options) { return new SafeExport(this, options).snapshot(); }
  exportPolicy() { return new SafeExport(this).policy(); }
  setExportPolicy(value) { return new SafeExport(this).setPolicy(value); }

  movies() { return this.cache.identities.movies(); }
  movie(id) { return this.cache.identities.movie(id); }
  edition(id) { return this.cache.identities.edition(id); }
  copyDetails(id) { return this.cache.identities.copyDetails(id); }
  setEdition(copyId, value) {
    return this.cache.identityWrite(index => { index.setEdition(copyId, value); return index.copyDetails(copyId); });
  }
  mergeMovies(fromId, intoId) { return this.cache.identityWrite(index => index.mergeMovies(fromId, intoId)); }
  splitCopy(copyId) { return this.cache.identityWrite(index => index.splitCopy(copyId)); }
  replaceSource(source) {
    const result = this.cache.identityWrite(index => {
      const value = index.replaceSource(source);
      this.cache.db.prepare('DELETE FROM catalog_rows WHERE source = ?').run(source);
      return value;
    });
    this.restore();
    return result;
  }
  async updateCopyMetadata(copyId, tmdbId, mediaType = 'movie') {
    const reference = this.cache.identities.references().find(r => r.copyId === copyId);
    if (!reference) throw Object.assign(new Error('Source copy is not in the current catalog'), { status: 409 });
    return this.updateMovieMetadata(reference.source, this[`${reference.source}Library`][reference.position].title, tmdbId, mediaType, reference.position);
  }

  close() { this.cache.close?.(); }

  async configure(config) {
    this.config = config;
    this.initializeClients();
    await this.loadLibraries();
  }
}
for (const name of ['searchMovieAlternatives', 'updateMovieMetadata']) {
  Catalog.prototype[name] = MetadataMethods.prototype[name];
}
module.exports = Catalog;
