const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const CacheManager = require('./cache');
const openDatabase = require('./sqlite-driver');
const { IdentityIndex, nativeKey } = require('./identity');
const SOURCES = ['kaleidescape', 'plex', 'jellyfin'];
const SCHEMA_VERSION = 2;
const IMPORT_SCHEMA_VERSION = 1;
const APPLICATION_ID = 0x4c504354; // LPCT; refuse unrelated SQLite files.
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function validate(catalog) {
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog) ||
      !SOURCES.every(source => Array.isArray(catalog[source]) && catalog[source].every(movie =>
        movie && typeof movie === 'object' && !Array.isArray(movie) &&
        typeof movie.title === 'string' && movie.source === source))) {
    throw new Error('Invalid legacy catalog shape');
  }
  return catalog;
}

class SQLiteStore extends CacheManager {
  constructor(dataDir, { checkpoint = () => {} } = {}) {
    super(dataDir);
    this.legacyFile = this.cacheFile;
    this.cacheFile = path.join(this.cacheDir, 'catalog.sqlite');
    this.receiptFile = path.join(this.cacheDir, 'catalog-sqlite.json');
    this.checkpoint = checkpoint;
    this.closed = false;
    try {
      if (!fs.existsSync(this.cacheFile) && (fs.existsSync(this.receiptFile) ||
          fs.readdirSync(this.cacheDir).some(name => /^movies\.json\.pre-sqlite-.*\.json$/.test(name)))) {
        throw new Error('SQLite catalog is missing after migration began; restore the database instead of reimporting stale JSON');
      }
      // Explicitly create with private permissions; do not silently recreate a
      // corrupt or future-version store from the older JSON sitting beside it.
      try { fs.closeSync(fs.openSync(this.cacheFile, 'wx', 0o600)); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      this.db = openDatabase(this.cacheFile);
      const version = this.pragma('user_version');
      const appId = this.pragma('application_id');
      if (version > SCHEMA_VERSION) throw new Error(`Catalog schema ${version} requires a newer collector; this version supports ${SCHEMA_VERSION}`);
      if (version !== 0 && (![1, SCHEMA_VERSION].includes(version) || appId !== APPLICATION_ID)) throw new Error('Unrecognized catalog database');
      if (version === 0 && fs.existsSync(this.receiptFile)) throw new Error('Previously migrated catalog is incomplete; restore its database backup');
      if (version === 0 && (appId !== 0 || this.db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all().length)) {
        throw new Error('Unrecognized incomplete catalog database; preserve it and restore a verified backup');
      }
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      // A single local writer needs no WAL. Rollback journal + EXTRA sync avoids
      // WAL/shared-memory requirements and syncs directory deletion on commit.
      this.db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = EXTRA;');
      if (version === 0) this.migrate();
      if (this.pragma('quick_check') !== 'ok') throw new Error('Catalog integrity check failed');
      if (!this.load()) throw new Error('Catalog database is invalid; restore a verified backup');
      this.ensureReceipt();
      if (this.pragma('user_version') === 1) this.upgradeIdentities();
      this.identities = new IdentityIndex(this.db);
      this.schemaVersion = SCHEMA_VERSION;
      if (!this.load()) throw new Error('Catalog identity data is invalid');
    } catch (error) {
      if (this.db) this.db.close();
      throw new Error(`Could not open SQLite catalog: ${error.message}`, { cause: error });
    }
  }

  pragma(name) { return Object.values(this.db.prepare(`PRAGMA ${name}`).get())[0]; }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = work(); this.db.exec('COMMIT'); return value; }
    catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back a failed commit. */ }
      throw error;
    }
  }

  backup(bytes, checksum, name = `movies.json.pre-sqlite-${checksum}.json`, stage = 'during-backup') {
    const file = path.join(this.cacheDir, name);
    const temporary = path.join(this.cacheDir, `.catalog-backup-${crypto.randomUUID()}.tmp`);
    let fd;
    try {
      if (fs.existsSync(file)) {
        if (hash(fs.readFileSync(file)) !== checksum) throw new Error('Migration backup checksum mismatch; preserve and inspect the existing backup');
      } else {
        fd = fs.openSync(temporary, 'wx', 0o600);
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        this.checkpoint(stage);
        // Link a complete durable file into place without overwriting an existing
        // backup. A crash before this leaves only an unused temporary file.
        try { fs.linkSync(temporary, file); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          if (hash(fs.readFileSync(file)) !== checksum) throw new Error('Migration backup checksum mismatch');
        }
      }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
    this.syncDirectory();
    return name;
  }

  syncDirectory() {
    let fd;
    try { fd = fs.openSync(this.cacheDir, 'r'); fs.fsyncSync(fd); }
    catch (error) {
      if (!['EINVAL', 'ENOTSUP', 'EISDIR'].includes(error.code) && !(process.platform === 'win32' && error.code === 'EPERM')) throw error;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  ensureReceipt() {
    const bytes = Buffer.from(JSON.stringify({ store: 'catalog.sqlite', schemaVersion: this.migration.schemaVersion, migration: this.migration }, null, 2));
    if (fs.existsSync(this.receiptFile)) {
      if (!fs.readFileSync(this.receiptFile).equals(bytes)) throw new Error('Migration receipt does not match the catalog; restore a matching database and receipt');
      return;
    }
    const temporary = this.receiptFile + `.${crypto.randomUUID()}.tmp`;
    let fd;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.linkSync(temporary, this.receiptFile);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
    this.syncDirectory();
  }

  migrate() {
    let imported = { kaleidescape: [], plex: [], jellyfin: [], lastUpdated: null };
    const manifest = { from: 'fresh', schemaVersion: IMPORT_SCHEMA_VERSION, importedAt: new Date().toISOString() };
    if (fs.existsSync(this.legacyFile)) {
      const bytes = fs.readFileSync(this.legacyFile);
      try { imported = validate(JSON.parse(bytes.toString('utf8'))); }
      catch (error) { throw new Error(`Invalid legacy JSON catalog: ${error.message}`); }
      manifest.from = 'json';
      manifest.sha256 = hash(bytes);
      manifest.backup = this.backup(bytes, manifest.sha256);
    }
    manifest.counts = Object.fromEntries(SOURCES.map(s => [s, imported[s].length]));
    this.checkpoint('after-backup');
    // Schema, records, and migration marker either all commit or all roll back.
    // A killed process leaves SQLite to recover its rollback journal on reopen.
    this.transaction(() => {
      this.db.exec(`CREATE TABLE catalog_rows (
        source TEXT NOT NULL CHECK(source IN ('kaleidescape','plex','jellyfin')),
        position INTEGER NOT NULL CHECK(position >= 0),
        payload TEXT NOT NULL CHECK(json_valid(payload)),
        PRIMARY KEY(source, position)
      );
      CREATE TABLE catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value)));`);
      this.checkpoint('after-schema');
      this.writeRows(imported);
      this.checkpoint('after-records');
      this.setMeta('migration', manifest);
      this.setMeta('revision', 0);
      for (const source of SOURCES) {
        const count = this.db.prepare('SELECT count(*) AS count FROM catalog_rows WHERE source = ?').get(source).count;
        if (count !== manifest.counts[source]) throw new Error('Migration row-count verification failed');
      }
      this.db.exec(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${IMPORT_SCHEMA_VERSION};`);
      this.checkpoint('before-commit');
      if (manifest.from === 'json' && hash(fs.readFileSync(this.legacyFile)) !== manifest.sha256) {
        throw new Error('Legacy JSON changed during migration; stop other writers and retry');
      }
    });
    this.checkpoint('after-commit');
  }

  upgradeIdentities() {
    // The service owns this idle DELETE-journal connection; the committed v1
    // file is a consistent rollback copy before the schema transaction starts.
    const bytes = fs.readFileSync(this.cacheFile);
    const checksum = hash(bytes);
    const backup = this.backup(bytes, checksum, `catalog.sqlite.pre-identities-${checksum}.sqlite`, 'identity-during-backup');
    this.transaction(() => {
      IdentityIndex.create(this.db);
      this.checkpoint('identity-after-schema');
      const index = new IdentityIndex(this.db);
      index.attachRows(index.reconcile(this.cache));
      this.checkpoint('identity-after-records');
      this.setMeta('identityMigration', { schemaVersion: 2, backup, sha256: checksum });
      this.setMeta('revision', this.revision + 1);
      this.db.exec('PRAGMA user_version = 2');
      this.checkpoint('identity-before-commit');
    });
    this.checkpoint('identity-after-commit');
  }

  setMeta(key, value) {
    this.db.prepare('INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
  }

  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM catalog_meta WHERE key = ?').get(key);
    if (!row) throw new Error(`Missing catalog metadata: ${key}`);
    return JSON.parse(row.value);
  }

  writeRows(catalog) {
    validate(catalog);
    const assignments = this.identities ? this.identities.reconcile(catalog, this.identityHints || []) : null;
    this.db.exec('DELETE FROM catalog_rows');
    const insert = this.db.prepare('INSERT INTO catalog_rows (source, position, payload) VALUES (?, ?, ?)');
    for (const source of SOURCES) catalog[source].forEach((movie, index) => insert.run(source, index, JSON.stringify(movie)));
    if (assignments) this.identities.attachRows(assignments);
    const extra = Object.fromEntries(Object.entries(catalog).filter(([key]) => !SOURCES.includes(key)));
    this.setMeta('legacyMetadata', extra);
  }

  load() {
    try {
      const metadata = this.getMeta('legacyMetadata');
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Invalid catalog metadata');
      const next = { ...metadata, kaleidescape: [], plex: [], jellyfin: [] };
      for (const row of this.db.prepare('SELECT source, position, payload FROM catalog_rows ORDER BY source, position').all()) {
        if (!SOURCES.includes(row.source) || row.position !== next[row.source].length) throw new Error('Invalid catalog row ordering');
        next[row.source].push(JSON.parse(row.payload));
      }
      validate(next);
      const migration = this.getMeta('migration');
      const revision = this.getMeta('revision');
      if (!migration || !['json', 'fresh'].includes(migration.from) || migration.schemaVersion !== IMPORT_SCHEMA_VERSION || !Number.isSafeInteger(revision) || revision < 0) throw new Error('Invalid catalog store metadata');
      if (this.identities) {
        if (this.getMeta('identityMigration').schemaVersion !== SCHEMA_VERSION) throw new Error('Missing identity migration provenance');
        if (this.db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Identity foreign-key violation');
        const total = SOURCES.reduce((n, s) => n + next[s].length, 0);
        if (this.identities.references().length !== total) throw new Error('Missing catalog identity references');
        if (this.db.prepare('SELECT 1 FROM source_copies c JOIN editions e ON e.id = c.edition_id WHERE c.movie_id <> e.movie_id').get()) throw new Error('Edition/movie mismatch');
      }
      this.cache = next;
      this.migration = migration;
      this.revision = revision;
      return true;
    } catch (error) { this.lastError = error.message; return false; }
  }

  save({ identityHints = [] } = {}) {
    this.identityHints = identityHints;
    try {
      const next = { ...this.cache, lastUpdated: new Date().toISOString() };
      const revision = this.revision + 1;
      if (!Number.isSafeInteger(revision)) throw new Error('Catalog revision limit reached');
      this.transaction(() => {
        this.writeRows(next);
        this.setMeta('revision', revision);
        this.checkpoint('before-save-commit');
      });
      this.cache = next;
      this.revision = revision;
      this.lastError = null;
      return true;
    } catch (error) { this.lastError = error.message; return false; }
    finally { this.identityHints = null; }
  }

  findMoviesToEnrich(source, movies) {
    return movies.filter(movie => {
      const copy = this.identities.existing(source, movie);
      return !copy || !this.hasFullMetadata(JSON.parse(copy.payload));
    });
  }

  mergeMovies(source, current, enriched) {
    return current.map(movie => {
      const fresh = enriched.find(m => nativeKey(movie) && nativeKey(m) ? nativeKey(m) === nativeKey(movie) : this.getMovieKey(m) === this.getMovieKey(movie));
      if (fresh) return { ...movie, ...fresh, ...(movie.runtimeMinutes ? { runtimeMinutes: movie.runtimeMinutes } : {}) };
      const copy = this.identities.existing(source, movie);
      const cached = copy ? JSON.parse(copy.payload) : null;
      if (!cached) return movie;
      if (!this.hasFullMetadata(cached)) return { ...movie, ...(!movie.runtimeMinutes && cached.runtimeMinutes ? { runtimeMinutes: cached.runtimeMinutes } : {}) };
      // Keep chosen metadata, but carry forward current discovery identity and
      // edition information so enrichment caching cannot hide new native keys.
      const result = { ...movie, ...cached, title: movie.title, year: movie.year };
      for (const key of ['nativeItemId', 'handle', 'editionTitle', 'providerIds', 'runtimeMinutes']) if (Object.hasOwn(movie, key)) result[key] = movie[key];
      return result;
    });
  }

  identityWrite(work) {
    if (!Number.isSafeInteger(this.revision + 1)) throw new Error('Catalog revision limit reached');
    let value;
    this.transaction(() => {
      value = work(this.identities);
      this.setMeta('revision', this.revision + 1);
      this.checkpoint('before-identity-commit');
    });
    this.revision++;
    return value;
  }

  clear() { throw new Error('SQLite catalog cannot be deleted through the cache API; request a refresh'); }
  close() { if (!this.closed) { this.db.close(); this.closed = true; } }
}
module.exports = SQLiteStore;
