const crypto = require('crypto');
const he = require('he');
const SOURCES = ['kaleidescape', 'plex', 'jellyfin'];
const id = prefix => `${prefix}_${crypto.randomUUID()}`;
const normalize = value => he.decode(String(value || '')).normalize('NFKC').toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const json = value => JSON.stringify(value);
const error = (message, status = 409) => Object.assign(new Error(message), { status });

function describe(record) {
  const seasonMatch = String(record.title).match(/\bseason\s+(\d+)\b/i);
  const type = ['tv', 'season', 'series', 'episode'].includes(record.mediaType) || record.seasonNumber != null || seasonMatch ? 'tv' : 'movie';
  const rawSeason = record.seasonNumber ?? (seasonMatch ? Number(seasonMatch[1]) : null);
  const season = type === 'tv' && rawSeason != null && Number.isInteger(Number(rawSeason)) && Number(rawSeason) >= 0 ? Number(rawSeason) : null;
  const providers = record.providerIds || {};
  const ids = {};
  const tmdb = record.tmdbId || providers.tmdb;
  const imdb = record.imdbId || providers.imdb;
  if (/^[1-9]\d*$/.test(String(tmdb || ''))) ids.tmdb = String(tmdb);
  if (/^tt\d+$/.test(String(imdb || ''))) ids.imdb = String(imdb);
  const year = /^\d{4}$/.test(String(record.year || '')) ? String(record.year) : null;
  return { title: record.title, titleKey: normalize(record.title), year, mediaType: type, seasonNumber: season, providerIds: ids };
}
function comparable(a, b) {
  if (a.conflictingProviderIds?.length || b.conflictingProviderIds?.length) return false;
  if (a.mediaType !== b.mediaType || a.seasonNumber !== b.seasonNumber) return false;
  return !Object.keys(a.providerIds).some(key => b.providerIds[key] && a.providerIds[key] !== b.providerIds[key]);
}
function sameFilm(a, b) {
  if (!comparable(a, b)) return false;
  if (a.mediaType === 'tv' && a.seasonNumber === null && normalize(a.title) !== normalize(b.title)) return false;
  if (Object.keys(a.providerIds).some(key => b.providerIds[key] === a.providerIds[key])) return true;
  return !!a.year && a.year === b.year && normalize(a.title) === normalize(b.title);
}
const nativeKey = record => {
  const value = record.nativeItemId ?? record.handle;
  return value == null || String(value).trim() === '' ? null : String(value);
};
const editionLabel = record => typeof record.editionTitle === 'string' && record.editionTitle.trim() ? record.editionTitle.trim() : null;
const aliasKey = record => json([normalize(record.title), String(record.year || ''), describe(record).mediaType, describe(record).seasonNumber]);

class IdentityIndex {
  constructor(db) { this.db = db; }
  static create(db) {
    db.exec(`CREATE TABLE source_instances (
      id TEXT PRIMARY KEY, source TEXT NOT NULL CHECK(source IN ('kaleidescape','plex','jellyfin')), active INTEGER NOT NULL CHECK(active IN (0,1))
    );
    CREATE UNIQUE INDEX one_active_source ON source_instances(source) WHERE active = 1;
    CREATE TABLE movies (id TEXT PRIMARY KEY, metadata TEXT NOT NULL CHECK(json_valid(metadata)));
    CREATE INDEX movie_by_tmdb ON movies(json_extract(metadata, '$.mediaType'), coalesce(json_extract(metadata, '$.seasonNumber'), -1), json_extract(metadata, '$.providerIds.tmdb'));
    CREATE INDEX movie_by_imdb ON movies(json_extract(metadata, '$.mediaType'), coalesce(json_extract(metadata, '$.seasonNumber'), -1), json_extract(metadata, '$.providerIds.imdb'));
    CREATE INDEX movie_by_title ON movies(json_extract(metadata, '$.mediaType'), coalesce(json_extract(metadata, '$.seasonNumber'), -1), json_extract(metadata, '$.year'), json_extract(metadata, '$.titleKey'));
    CREATE TABLE editions (
      id TEXT PRIMARY KEY, movie_id TEXT NOT NULL REFERENCES movies(id), label TEXT, label_key TEXT,
      UNIQUE(id, movie_id),
      CHECK((label IS NULL AND label_key IS NULL) OR (label IS NOT NULL AND label_key IS NOT NULL))
    );
    CREATE INDEX editions_by_movie ON editions(movie_id);
    CREATE TABLE source_copies (
      id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES source_instances(id), native_id TEXT,
      movie_id TEXT NOT NULL REFERENCES movies(id), edition_id TEXT NOT NULL REFERENCES editions(id),
      payload TEXT NOT NULL CHECK(json_valid(payload)), present INTEGER NOT NULL CHECK(present IN (0,1)),
      review_reason TEXT, edition_override INTEGER NOT NULL DEFAULT 0 CHECK(edition_override IN (0,1)),
      FOREIGN KEY(edition_id, movie_id) REFERENCES editions(id, movie_id) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE UNIQUE INDEX native_copy_identity ON source_copies(instance_id, native_id) WHERE native_id IS NOT NULL;
    CREATE INDEX copies_by_movie ON source_copies(movie_id);
    CREATE INDEX copies_by_edition ON source_copies(edition_id);
    CREATE TABLE copy_aliases (
      instance_id TEXT NOT NULL REFERENCES source_instances(id), alias TEXT NOT NULL,
      copy_id TEXT NOT NULL REFERENCES source_copies(id), PRIMARY KEY(instance_id, alias, copy_id)
    );
    CREATE TABLE row_identities (
      source TEXT NOT NULL, position INTEGER NOT NULL, copy_id TEXT NOT NULL UNIQUE REFERENCES source_copies(id),
      PRIMARY KEY(source, position), FOREIGN KEY(source, position) REFERENCES catalog_rows(source, position) ON DELETE CASCADE
    );
    CREATE TABLE movie_aliases (old_id TEXT PRIMARY KEY REFERENCES movies(id), movie_id TEXT NOT NULL REFERENCES movies(id), CHECK(old_id <> movie_id));`);
    for (const source of SOURCES) db.prepare('INSERT INTO source_instances VALUES (?, ?, 1)').run(id('source'), source);
  }
  resolveMovie(movieId) {
    if (!this.db.prepare('SELECT id FROM movies WHERE id = ?').get(movieId)) throw error('Movie not found', 404);
    const seen = new Set();
    for (;;) {
      if (seen.has(movieId)) throw new Error('Movie alias cycle');
      seen.add(movieId);
      const next = this.db.prepare('SELECT movie_id FROM movie_aliases WHERE old_id = ?').get(movieId);
      if (!next) return movieId;
      movieId = next.movie_id;
    }
  }
  instance(source) { return this.db.prepare('SELECT id FROM source_instances WHERE source = ? AND active = 1').get(source)?.id; }
  copy(copyId) {
    const row = this.db.prepare('SELECT * FROM source_copies WHERE id = ?').get(copyId);
    if (!row) throw error('Source copy not found', 404);
    return row;
  }
  candidates(instance, record) {
    return this.db.prepare(`SELECT c.* FROM source_copies c JOIN copy_aliases a ON a.copy_id = c.id
      WHERE a.instance_id = ? AND a.alias = ?`).all(instance, aliasKey(record));
  }
  existing(source, record, used = new Set()) {
    const instance = this.instance(source);
    const native = nativeKey(record);
    if (native) {
      const row = this.db.prepare('SELECT * FROM source_copies WHERE instance_id = ? AND native_id = ?').get(instance, native);
      if (row && !used.has(row.id)) return row;
    }
    let candidates = this.candidates(instance, record).filter(c => !used.has(c.id) && (!native || c.native_id === null));
    // An unambiguous edition label can distinguish legacy copies with the same title.
    const label = editionLabel(record);
    if (candidates.length > 1 && label) candidates = candidates.filter(c => normalize(editionLabel(JSON.parse(c.payload))) === normalize(label));
    // Exact old records can preserve distinguishable legacy duplicates without
    // using row position as permanent identity. Native IDs always take priority.
    if (candidates.length > 1 && !native) {
      const exact = candidates.filter(c => c.payload === json(record));
      if (exact.length) return exact.sort((a, b) => a.id.localeCompare(b.id))[0];
    }
    return candidates.length === 1 ? candidates[0] : null;
  }
  chooseMovie(record) {
    const metadata = describe(record);
    const selects = [];
    const params = [];
    const base = "json_extract(metadata, '$.mediaType') = ? AND coalesce(json_extract(metadata, '$.seasonNumber'), -1) = ?";
    for (const provider of ['tmdb', 'imdb']) if (metadata.providerIds[provider]) {
      selects.push(`SELECT id FROM movies WHERE ${base} AND json_extract(metadata, '$.providerIds.${provider}') = ?`);
      params.push(metadata.mediaType, metadata.seasonNumber ?? -1, metadata.providerIds[provider]);
    }
    if (metadata.year) {
      selects.push(`SELECT id FROM movies WHERE ${base} AND json_extract(metadata, '$.year') = ? AND json_extract(metadata, '$.titleKey') = ?`);
      params.push(metadata.mediaType, metadata.seasonNumber ?? -1, metadata.year, metadata.titleKey);
    }
    const possible = selects.length ? this.db.prepare(`SELECT * FROM movies WHERE id IN (${selects.join(' UNION ')}) AND id NOT IN (SELECT old_id FROM movie_aliases)`).all(...params) : [];
    const matches = possible.filter(m => sameFilm(JSON.parse(m.metadata), metadata));
    if (matches.length === 1) return { movieId: matches[0].id, reason: null };
    const movieId = id('movie');
    this.db.prepare('INSERT INTO movies VALUES (?, ?)').run(movieId, json(metadata));
    return { movieId, reason: matches.length > 1 ? 'ambiguous-movie-match' : possible.length ? 'conflicting-movie-match' : null };
  }
  newEdition(movieId, label, reuseKnown = true) {
    if (label && reuseKnown) {
      const matches = this.db.prepare('SELECT id FROM editions WHERE movie_id = ? AND label_key = ?').all(movieId, normalize(label));
      if (matches.length === 1) return matches[0].id;
    }
    const editionId = id('edition');
    this.db.prepare('INSERT INTO editions VALUES (?, ?, ?, ?)').run(editionId, movieId, label, label ? normalize(label) : null);
    return editionId;
  }
  setEdition(copyId, { label, editionId }, manual = true) {
    const copy = this.copy(copyId);
    if (editionId !== undefined) {
      const edition = this.db.prepare('SELECT * FROM editions WHERE id = ?').get(editionId);
      if (!edition || edition.movie_id !== copy.movie_id) throw error('Edition must belong to the same movie', 400);
    } else {
      if (label !== null && (typeof label !== 'string' || !label.trim() || label.length > 200)) throw error('A nonempty edition label or null is required', 400);
      label = label === null ? null : label.trim();
      const current = this.db.prepare('SELECT * FROM editions WHERE id = ?').get(copy.edition_id);
      const count = this.db.prepare('SELECT count(*) AS n FROM source_copies WHERE edition_id = ?').get(current.id).n;
      const key = label ? normalize(label) : null;
      if (current.label_key === key) editionId = current.id;
      else if (current.label === null && count === 1 && label !== null) {
        // Refining an unknown cut is safe; changing one known cut into another
        // must not reinterpret an edition already referenced by a screening.
        this.db.prepare('UPDATE editions SET label = ?, label_key = ? WHERE id = ?').run(label, key, current.id);
        editionId = current.id;
      } else editionId = this.newEdition(copy.movie_id, label);
    }
    this.db.prepare('UPDATE source_copies SET edition_id = ?, edition_override = ? WHERE id = ?').run(editionId, manual ? 1 : copy.edition_override, copyId);
    return editionId;
  }
  reconcile(catalog, hints = []) {
    const assignments = [];
    const used = new Set();
    this.db.exec("UPDATE source_copies SET present = 0; UPDATE source_copies SET review_reason = NULL WHERE review_reason = 'conflicting-metadata';");
    for (const source of SOURCES) {
      const instance = this.instance(source);
      for (const [position, record] of catalog[source].entries()) {
        const hint = hints.find(h => h.source === source && h.position === position);
        let copy = hint ? this.copy(hint.copyId) : this.existing(source, record, used);
        if (copy && (copy.instance_id !== instance || used.has(copy.id))) throw error('Invalid or duplicate copy binding', 400);
        const native = nativeKey(record);
        if (copy) {
          if (!hint && native && !sameFilm(describe(JSON.parse(copy.payload)), describe(record))) {
            this.db.prepare("UPDATE source_copies SET review_reason = 'source-metadata-changed' WHERE id = ?").run(copy.id);
          }
          if (hint) this.db.prepare('UPDATE source_copies SET review_reason = NULL WHERE id = ?').run(copy.id);
          if (native && copy.native_id === null) this.db.prepare('UPDATE source_copies SET native_id = ? WHERE id = ?').run(native, copy.id);
          if (!copy.edition_override && Object.hasOwn(record, 'editionTitle')) this.setEdition(copy.id, { label: editionLabel(record) }, false);
          this.db.prepare('UPDATE source_copies SET payload = ?, present = 1 WHERE id = ?').run(json(record), copy.id);
        } else {
          const chosen = this.chooseMovie(record);
          const editionId = this.newEdition(chosen.movieId, editionLabel(record));
          const copyId = id('copy');
          const reason = chosen.reason || (this.candidates(instance, record).length ? 'ambiguous-copy-match' : null);
          this.db.prepare(`INSERT INTO source_copies (id, instance_id, native_id, movie_id, edition_id, payload, present, review_reason)
            VALUES (?, ?, ?, ?, ?, ?, 1, ?)`).run(copyId, instance, native, chosen.movieId, editionId, json(record), reason);
          copy = this.copy(copyId);
        }
        used.add(copy.id);
        this.db.prepare('INSERT OR IGNORE INTO copy_aliases VALUES (?, ?, ?)').run(instance, aliasKey(record), copy.id);
        assignments.push({ source, position, copyId: copy.id });
        this.refreshMovie(copy.movie_id);
      }
    }
    for (const movie of this.db.prepare('SELECT id FROM movies').all()) this.refreshMovie(movie.id);
    return assignments;
  }
  refreshMovie(movieId) {
    let copies = this.db.prepare('SELECT * FROM source_copies WHERE movie_id = ?').all(movieId);
    if (!copies.length) return;
    if (copies.some(c => c.present)) copies = copies.filter(c => c.present);
    const enriched = c => { const r = JSON.parse(c.payload); return !!(r.tmdbId && (r.posterUrl || r.posterUrlLarge)); };
    copies.sort((a, b) => Number(enriched(b)) - Number(enriched(a)) || SOURCES.indexOf(JSON.parse(a.payload).source) - SOURCES.indexOf(JSON.parse(b.payload).source) || a.id.localeCompare(b.id));
    const selected = describe(JSON.parse(copies[0].payload));
    const descriptions = copies.map(c => describe(JSON.parse(c.payload)));
    const conflicting = [];
    for (const provider of ['tmdb', 'imdb']) {
      const values = new Set(descriptions.map(d => d.providerIds[provider]).filter(Boolean));
      if (values.size === 1) selected.providerIds[provider] = [...values][0];
      if (values.size > 1) { delete selected.providerIds[provider]; conflicting.push(provider); }
    }
    if (conflicting.length) selected.conflictingProviderIds = conflicting;
    this.db.prepare('UPDATE movies SET metadata = ? WHERE id = ?').run(json(selected), movieId);
    this.db.prepare("UPDATE source_copies SET review_reason = NULL WHERE movie_id = ? AND review_reason = 'conflicting-metadata'").run(movieId);
    for (const copy of copies) if (conflicting.length || !comparable(describe(JSON.parse(copy.payload)), selected)) {
      this.db.prepare("UPDATE source_copies SET review_reason = 'conflicting-metadata' WHERE id = ? AND review_reason IS NULL").run(copy.id);
    }
  }
  attachRows(assignments) {
    for (const a of assignments) this.db.prepare('INSERT INTO row_identities VALUES (?, ?, ?)').run(a.source, a.position, a.copyId);
  }
  references() {
    return this.db.prepare(`SELECT r.source, r.position, c.id AS copyId, c.movie_id AS movieId, c.edition_id AS editionId
      FROM row_identities r JOIN source_copies c ON c.id = r.copy_id ORDER BY r.source, r.position`).all().map(r => ({ ...r }));
  }
  movie(movieId) {
    const resolvedId = this.resolveMovie(movieId);
    const row = this.db.prepare('SELECT * FROM movies WHERE id = ?').get(resolvedId);
    const editions = this.db.prepare('SELECT * FROM editions WHERE movie_id = ? ORDER BY id').all(resolvedId).map(edition => ({
      id: edition.id, movieId: resolvedId, label: edition.label, known: edition.label !== null,
      copies: this.db.prepare(`SELECT c.*, s.source FROM source_copies c JOIN source_instances s ON s.id = c.instance_id WHERE c.edition_id = ? ORDER BY c.id`).all(edition.id)
        .map(c => ({ id: c.id, source: c.source, sourceInstanceId: c.instance_id, present: !!c.present, needsReview: !!c.review_reason, reviewReason: c.review_reason }))
    }));
    const { titleKey, ...metadata } = JSON.parse(row.metadata);
    return { id: resolvedId, ...(resolvedId !== movieId ? { requestedId: movieId } : {}), ...metadata, editions };
  }
  movies() {
    return this.db.prepare('SELECT id FROM movies WHERE id NOT IN (SELECT old_id FROM movie_aliases) ORDER BY id').all().map(m => this.movie(m.id));
  }
  edition(editionId) {
    const row = this.db.prepare('SELECT movie_id FROM editions WHERE id = ?').get(editionId);
    if (!row) throw error('Edition not found', 404);
    return this.movie(row.movie_id).editions.find(e => e.id === editionId);
  }
  copyDetails(copyId) {
    const copy = this.copy(copyId);
    const source = this.db.prepare('SELECT source FROM source_instances WHERE id = ?').get(copy.instance_id).source;
    return { id: copy.id, source, sourceInstanceId: copy.instance_id, movieId: copy.movie_id, editionId: copy.edition_id,
      present: !!copy.present, needsReview: !!copy.review_reason, reviewReason: copy.review_reason };
  }
  replaceSource(source) {
    if (!SOURCES.includes(source)) throw error('Invalid source', 400);
    const old = this.instance(source);
    this.db.prepare('UPDATE source_instances SET active = 0 WHERE id = ?').run(old);
    this.db.prepare('UPDATE source_copies SET present = 0 WHERE instance_id = ?').run(old);
    const instanceId = id('source');
    this.db.prepare('INSERT INTO source_instances VALUES (?, ?, 1)').run(instanceId, source);
    return { source, sourceInstanceId: instanceId };
  }
  mergeMovies(fromId, intoId) {
    const from = this.resolveMovie(fromId);
    const into = this.resolveMovie(intoId);
    if (from === into) return this.movie(into);
    const a = JSON.parse(this.db.prepare('SELECT metadata FROM movies WHERE id = ?').get(from).metadata);
    const b = JSON.parse(this.db.prepare('SELECT metadata FROM movies WHERE id = ?').get(into).metadata);
    if (a.mediaType !== b.mediaType || a.seasonNumber !== b.seasonNumber) throw error('Different media types or TV seasons cannot be merged', 400);
    // Retain edition/copy IDs, including historical unavailable entries.
    this.db.prepare('UPDATE editions SET movie_id = ? WHERE movie_id = ?').run(into, from);
    this.db.prepare('UPDATE source_copies SET movie_id = ? WHERE movie_id = ?').run(into, from);
    this.db.prepare('INSERT INTO movie_aliases VALUES (?, ?)').run(from, into);
    this.refreshMovie(into);
    return this.movie(fromId);
  }
  splitCopy(copyId) {
    const copy = this.copy(copyId);
    const movieId = id('movie');
    this.db.prepare('INSERT INTO movies VALUES (?, ?)').run(movieId, json(describe(JSON.parse(copy.payload))));
    const currentEdition = this.db.prepare('SELECT label FROM editions WHERE id = ?').get(copy.edition_id);
    const editionId = this.newEdition(movieId, currentEdition.label, false);
    this.db.prepare('UPDATE source_copies SET movie_id = ?, edition_id = ?, review_reason = NULL WHERE id = ?').run(movieId, editionId, copyId);
    this.refreshMovie(copy.movie_id);
    this.refreshMovie(movieId);
    return this.movie(movieId);
  }
}
module.exports = { IdentityIndex, describe, nativeKey, aliasKey };
