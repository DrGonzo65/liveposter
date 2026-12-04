const crypto = require('crypto');
const he = require('he');
const Ajv = require('ajv');
const schema = require('../schemas/seven-seats-v1.schema.json');
const validators = [schema, require('../schemas/seven-seats-v2.schema.json')].map(value => new Ajv({ strict: true, allErrors: false }).compile(value));
const FRESHNESS_MS = 15 * 60 * 1000;
const STATE_KEY = 'sevenSeatsExport';
const POLICY_KEY = 'sevenSeatsExportPolicy';
const movieIdPattern = new RegExp(schema.properties.movies.items.properties.id.pattern);
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const unavailable = () => Object.assign(new Error('Safe catalog export is unavailable'), { status: 503 });
const clone = value => JSON.parse(JSON.stringify(value));
const sorted = values => values.sort((a, b) => a.id.localeCompare(b.id));

function inspectionText(value) {
  let text = value;
  for (let i = 0; i < 4; i++) {
    let next = he.decode(text).normalize('NFKC').replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    try { next = decodeURIComponent(next); } catch { /* Keep undecodable input for rejection below. */ }
    if (next === text) break;
    text = next;
  }
  return text;
}

function configuredSecrets(config) {
  const secrets = [];
  for (const section of ['plex', 'jellyfin', 'tmdb', 'omdb', 'collector']) {
    for (const key of ['token', 'apiKey', 'readToken']) if (typeof config[section]?.[key] === 'string' && config[section][key]) secrets.push(config[section][key]);
  }
  for (const value of [config.plex?.url, config.jellyfin?.url]) {
    if (typeof value !== 'string') continue;
    try {
      const url = new URL(value);
      for (const secret of [url.username, url.password]) if (secret) secrets.push(inspectionText(secret));
      for (const [key, secret] of url.searchParams) if (/token|key|auth|secret|pass|credential/i.test(key) && secret) secrets.push(secret);
    } catch { /* Invalid source settings are never export fields. */ }
  }
  return secrets;
}

function textGuard(config, secrets = []) {
  const forbidden = [];
  for (const value of [...secrets, ...configuredSecrets(config)]) if (typeof value === 'string' && value) {
    forbidden.push(value, inspectionText(value), Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url'));
  }
  for (const value of [config.kaleidescape?.playerHost, config.kaleidescape?.serverHost, config.plex?.url, config.jellyfin?.url]) {
    if (typeof value !== 'string' || !value) continue;
    forbidden.push(value);
    try { forbidden.push(new URL(value.includes('://') ? value : `http://${value}`).hostname); } catch { /* Malformed settings are not export fields. */ }
  }
  const needles = forbidden.filter(Boolean).map(s => inspectionText(s).toLowerCase());
  return (value, maxLength) => {
    if (typeof value !== 'string' || !value.trim() || value.length > maxLength * 4) return null;
    const inspected = inspectionText(value);
    const lower = inspected.toLowerCase();
    if (needles.some(secret => lower.includes(secret))) return null;
    // No URLs are supported in this format, even apparently public artwork.
    // Inspect decoded text too: URL/credential strings can hide in metadata.
    if (/[<>\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(inspected) ||
        /(?:\b[a-z][a-z\d+.-]*:\s*[\\/]|\b[a-z][a-z\d+.-]*:\/\/|\b(?:https?|file|smb|ftp|nfs|data|javascript):|\/\/|\\\\|\b[a-z]:[\\/])/i.test(inspected) ||
        /\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:[a-f\d]{0,4}:){2,}[a-f\d]{0,4}/i.test(inspected) ||
        /\b[\w.-]+\.(?:local|lan|internal|localhost|home|test)\b/i.test(inspected) ||
        /(?:^|[\s("'])\/(?:[^\s/]+\/|[a-z\d_.-]+(?:$|\s))/i.test(inspected) ||
        /\b(?:api[_-]?key|x-plex-token|access[_-]?token|authorization|password|secret|token)\s*[:=]|\bbearer\s+\S/i.test(inspected) ||
        /%[a-f\d]{2}/i.test(inspected) || /^[a-z\d+/_=-]{32,}$/i.test(inspected)) return null;
    const text = inspected.trim();
    return text.length <= maxLength ? text : null;
  };
}

function assertSnapshot(snapshot, guard = null) {
  if (!validators[snapshot?.schemaVersion - 1]?.(snapshot)) throw unavailable();
  if (!Number.isFinite(Date.parse(snapshot.generatedAt)) || new Date(snapshot.generatedAt).toISOString() !== snapshot.generatedAt) throw unavailable();
  const movies = new Set(); const editions = new Set(); const aliases = new Set();
  for (const movie of snapshot.movies) {
    if (movies.has(movie.id) || (guard && guard(movie.title, 512) !== movie.title)) throw unavailable();
    movies.add(movie.id);
    for (const edition of movie.editions) {
      if (editions.has(edition.id) || edition.known !== (edition.label !== null) || (edition.label !== null && guard && guard(edition.label, 200) !== edition.label)) throw unavailable();
      editions.add(edition.id);
    }
    for (const provider of Object.values(movie.providerIds)) if (guard && guard(provider, 32) !== provider) throw unavailable();
  }
  for (const alias of snapshot.aliases) {
    if (aliases.has(alias.fromMovieId) || movies.has(alias.fromMovieId) || !movies.has(alias.toMovieId)) throw unavailable();
    aliases.add(alias.fromMovieId);
  }
  return snapshot;
}

function optionalMeta(store, key) {
  const row = store.db.prepare('SELECT value FROM catalog_meta WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : undefined;
}
function aggregate(states) {
  return states.includes('available') ? 'available' : states.includes('unknown') ? 'unknown' : 'unavailable';
}

class SafeExport {
  constructor(catalog, { secrets = [], clock = () => Date.now(), version = 1 } = {}) {
    if (![1, 2].includes(version)) throw unavailable();
    this.version = version;
    this.stateKey = version === 1 ? STATE_KEY : `${STATE_KEY}V2`;
    this.catalog = catalog;
    this.store = catalog.cache;
    this.secrets = [...secrets];
    this.clock = clock;
  }
  policy() {
    const value = optionalMeta(this.store, POLICY_KEY);
    return this.validatePolicy(value === undefined ? { hiddenMovieIds: [] } : value);
  }
  validatePolicy(policy) {
    if (!policy || typeof policy !== 'object' || Array.isArray(policy) || Object.keys(policy).some(k => k !== 'hiddenMovieIds') ||
      !Array.isArray(policy.hiddenMovieIds) || policy.hiddenMovieIds.length > 100000 ||
      !policy.hiddenMovieIds.every(id => typeof id === 'string' && movieIdPattern.test(id))) {
      throw Object.assign(new Error('Invalid export policy'), { status: 400 });
    }
    for (const id of policy.hiddenMovieIds) this.store.identities.resolveMovie(id);
    return { hiddenMovieIds: [...new Set(policy.hiddenMovieIds)].sort() };
  }
  setPolicy(value) {
    const policy = this.validatePolicy(value);
    this.store.transaction(() => this.store.setMeta(POLICY_KEY, policy));
    return policy;
  }
  poster(movie, guard) {
    if (!movie.providerIds?.tmdb) return null;
    const paths = new Set();
    for (const edition of movie.editions) for (const copy of edition.copies) {
      if (!copy.present || copy.needsReview || this.catalog.config.sources?.[copy.source] === false) continue;
      const record = JSON.parse(this.store.identities.copy(copy.id).payload);
      if (String(record.tmdbId) !== movie.providerIds.tmdb) continue;
      const file = record.posterPath;
      if (typeof file !== 'string' || !/^\/[A-Za-z0-9]{1,100}\.(jpg|png|webp)$/.test(file)) continue;
      // The filename is the only source input. Never reuse a source URL, query,
      // host, size, redirect, credential, or filesystem path.
      const name = file.slice(1);
      if (guard(`Artwork ${name}`, 120) !== `Artwork ${name}`) continue;
      paths.add(file);
    }
    const file = [...paths].sort()[0];
    return file ? { provider: 'tmdb', url: `https://image.tmdb.org/t/p/w500${file}` } : null;
  }
  content(now) {
    const guard = textGuard(this.catalog.config, [...this.secrets]);
    const hidden = new Set(this.policy().hiddenMovieIds.map(id => this.store.identities.resolveMovie(id)));
    const enabled = source => this.catalog.config.sources?.[source] !== false;
    const movies = [];
    for (const movie of this.store.identities.movies()) {
      if (hidden.has(movie.id)) continue;
      if (!movie.editions.some(e => e.copies.some(copy => enabled(copy.source)))) continue;
      const editions = [];
      for (const edition of movie.editions) {
        const copies = edition.copies.filter(copy => enabled(copy.source));
        if (!copies.length && edition.copies.length) continue;
        const states = copies.map(copy => {
          if (!copy.present) return 'unavailable';
          const health = this.catalog.sourceHealth[copy.source];
          const success = typeof health?.lastSuccess === 'string' ? Date.parse(health.lastSuccess) : NaN;
          return !copy.needsReview && health?.status === 'ok' && Number.isFinite(success) && success <= now && now - success <= FRESHNESS_MS
            ? 'available' : 'unknown';
        });
        const label = guard(edition.label, 200);
        const runtimes = copies.filter(copy => copy.present && !copy.needsReview).map(copy => JSON.parse(this.store.identities.copy(copy.id).payload).runtimeMinutes).filter(n => Number.isInteger(n) && n > 0 && n <= 1440);
        const runtimeMinutes = runtimes.length && runtimes.every(n => n === runtimes[0]) ? runtimes[0] : undefined;
        editions.push({ id: edition.id, label, known: label !== null, availability: aggregate(states), ...(this.version === 2 && runtimeMinutes ? { runtimeMinutes } : {}) });
      }
      if (!editions.length) continue;
      const providerIds = {};
      for (const name of ['tmdb', 'imdb']) {
        const value = movie.providerIds?.[name];
        const pattern = name === 'tmdb' ? /^[1-9]\d{0,15}$/ : /^tt\d{1,16}$/;
        if (typeof value === 'string' && pattern.test(value) && guard(value, 32) === value) providerIds[name] = value;
      }
      const year = Number(movie.year);
      movies.push({ id: movie.id, title: guard(movie.title, 512) || 'Untitled movie',
        year: Number.isInteger(year) && year >= 1800 && year <= 3000 ? year : null,
        mediaType: movie.mediaType, seasonNumber: Number.isInteger(movie.seasonNumber) && movie.seasonNumber >= 0 && movie.seasonNumber <= 10000 ? movie.seasonNumber : null,
        ...(this.version === 2 ? { poster: this.poster(movie, guard) } : {}),
        providerIds, availability: aggregate(editions.map(e => e.availability)), editions: sorted(editions) });
    }
    const offered = new Set(movies.map(m => m.id));
    const aliases = this.store.db.prepare('SELECT old_id FROM movie_aliases ORDER BY old_id').all().flatMap(row => {
      const target = this.store.identities.resolveMovie(row.old_id);
      return offered.has(target) ? [{ fromMovieId: row.old_id, toMovieId: target }] : [];
    });
    return { movies: sorted(movies), aliases };
  }
  snapshot() {
    try {
      const base = this.version === 2 ? new SafeExport(this.catalog, { secrets: this.secrets, clock: this.clock }).snapshot() : null;
      // All work is synchronous over committed SQLite data; no device/network
      // request or mutation of catalog source records occurs in this transaction.
      return this.store.transaction(() => {
        const now = this.clock();
        if (!Number.isFinite(now)) throw unavailable();
        const guard = textGuard(this.catalog.config, [...this.secrets]);
        const content = this.content(now);
        const contentHash = hash(JSON.stringify(content));
        const previous = optionalMeta(this.store, this.stateKey);
        if (previous !== undefined && (!previous || previous.version !== 1 || !Number.isSafeInteger(previous.revision) || previous.revision < 1 || previous.snapshot?.catalogId !== previous.catalogId || previous.snapshot?.revision !== previous.revision)) throw unavailable();
        if (previous) { assertSnapshot(previous.snapshot); if (previous.snapshot.schemaVersion !== this.version) throw unavailable(); }
        if (previous && previous.contentHash === contentHash) {
          assertSnapshot(previous.snapshot, guard);
          // A shape-valid stored object must still equal today's allowlisted
          // projection. Do not serve a poisoned cached snapshot on a hash match.
          if (JSON.stringify({ movies: previous.snapshot.movies, aliases: previous.snapshot.aliases }) !== JSON.stringify(content)) throw unavailable();
          return clone(previous.snapshot);
        }
        const revision = previous ? previous.revision + 1 : 1;
        if (!Number.isSafeInteger(revision)) throw unavailable();
        const snapshot = assertSnapshot({ format: 'seven-seats.catalog', schemaVersion: this.version,
          catalogId: previous?.catalogId || base?.catalogId || `catalog_${crypto.randomUUID()}`, revision, generatedAt: new Date(now).toISOString(), ...content }, guard);
        this.store.setMeta(this.stateKey, { version: 1, catalogId: snapshot.catalogId, revision, contentHash, snapshot });
        this.store.checkpoint('before-export-commit');
        return clone(snapshot);
      });
    } catch { throw unavailable(); }
  }
}
module.exports = { SafeExport, assertSnapshot, textGuard, configuredSecrets, FRESHNESS_MS };
