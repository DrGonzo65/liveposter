const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const SQLiteStore = require('../../collector/lib/sqlite-store');
const openDatabase = require('../../collector/lib/sqlite-driver');
const { fixture, clone, root } = require('../helpers/sandbox');

function isolated(t, legacy = fixture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-sqlite-'));
  const stores = [];
  if (legacy !== null) fs.writeFileSync(path.join(dir, 'movies.json'), typeof legacy === 'string' ? legacy : JSON.stringify(legacy));
  t.after(() => { for (const store of stores) store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, open(options) { const store = new SQLiteStore(dir, options); stores.push(store); return store; } };
}

function library(store) {
  return Object.fromEntries(['kaleidescape', 'plex', 'jellyfin'].map(s => [s, store.get(s)]));
}
const sources = value => Object.fromEntries(['kaleidescape', 'plex', 'jellyfin'].map(s => [s, value[s]]));

test('legacy import preserves every record, ordering, extra fields, corrections and preferences', t => {
  const legacy = clone(fixture);
  legacy.unknownFutureMetadata = { preserve: true };
  legacy.plex.push({ ...legacy.plex[0], customEdition: 'fixture duplicate' });
  const { dir, open } = isolated(t, legacy);
  const bytes = fs.readFileSync(path.join(dir, 'movies.json'));
  const store = open();
  assert.deepEqual(store.cache, legacy);
  assert.deepEqual(library(store), sources(legacy));
  assert.equal(store.migration.from, 'json');
  assert.deepEqual(store.migration.counts, { kaleidescape: 4, plex: 4, jellyfin: 2 });
  assert.equal(store.migration.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(fs.readFileSync(path.join(dir, store.migration.backup)), bytes);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'movies.json')), bytes);
  assert.equal(fs.readFileSync(store.cacheFile).subarray(0, 16).toString(), 'SQLite format 3\0');
  assert.equal(store.pragma('journal_mode'), 'delete');
  assert.equal(store.pragma('synchronous'), 3);
});

test('fresh installation creates an empty usable SQLite catalog without inventing JSON', t => {
  const { dir, open } = isolated(t, null);
  const store = open();
  assert.deepEqual(library(store), { kaleidescape: [], plex: [], jellyfin: [] });
  assert.equal(store.migration.from, 'fresh');
  assert.equal(fs.existsSync(path.join(dir, 'movies.json')), false);
  store.set('plex', fixture.plex);
  assert.equal(store.save(), true);
  store.close();
  assert.deepEqual(open().get('plex'), fixture.plex);
});

test('restart preserves newer SQLite corrections and revision instead of reimporting stale or malformed JSON', t => {
  const { dir, open } = isolated(t);
  let store = open();
  const beforeMarker = clone(store.migration);
  const changed = clone(store.get('kaleidescape'));
  changed[0].overview = 'New committed match';
  changed[0].tmdbId = 777;
  store.set('kaleidescape', changed);
  assert.equal(store.save(), true);
  const revision = store.revision;
  store.close();
  fs.writeFileSync(path.join(dir, 'movies.json'), '{obsolete malformed JSON');
  store = open();
  assert.equal(store.get('kaleidescape')[0].tmdbId, 777);
  assert.equal(store.revision, revision);
  assert.deepEqual(store.migration, beforeMarker);
  assert.equal(fs.readdirSync(dir).filter(f => f.startsWith('movies.json.pre-sqlite-')).length, 1);
});

for (const invalid of ['{broken', 'null', '[]', '{"kaleidescape":[],"plex":[]}', JSON.stringify({ ...fixture, plex: [{ title: 'Wrong source', source: 'jellyfin' }] })]) {
  test(`invalid legacy input is preserved and never activates an empty database (${invalid.slice(0, 24)})`, t => {
    const { dir, open } = isolated(t, invalid);
    assert.throws(() => open(), /Invalid legacy/);
    assert.equal(fs.readFileSync(path.join(dir, 'movies.json'), 'utf8'), invalid);
    assert.equal(fs.readdirSync(dir).some(f => f.includes('pre-sqlite')), false);
    const db = openDatabase(path.join(dir, 'catalog.sqlite'));
    assert.equal(Object.values(db.prepare('PRAGMA user_version').get())[0], 0);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().length, 0);
    db.close();
    fs.writeFileSync(path.join(dir, 'movies.json'), JSON.stringify(fixture));
    assert.deepEqual(library(open()), sources(fixture));
  });
}

for (const stage of ['during-backup', 'after-backup', 'after-schema', 'after-records', 'before-commit']) {
  test(`migration exception at ${stage} rolls back and retries without duplicate rows`, t => {
    const { dir, open } = isolated(t);
    assert.throws(() => open({ checkpoint(point) { if (point === stage) throw new Error('fixture import failure'); } }), /fixture import failure/);
    const store = open();
    assert.deepEqual(library(store), sources(fixture));
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM catalog_rows').get().n, 9);
    assert.equal(fs.readdirSync(dir).filter(f => f.includes('pre-sqlite')).length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'movies.json'))), fixture);
  });
}

for (const stage of ['during-backup', 'after-backup', 'after-records', 'after-commit']) {
  test(`process death at ${stage} recovers safely on restart`, { timeout: 15000 }, async t => {
    const legacy = clone(fixture);
    if (stage === 'after-records') {
      // Spill beyond SQLite's page cache so SIGKILL exercises a real rollback journal.
      for (let i = 0; i < 1200; i++) legacy.plex.push({ title: `Large fixture ${i}`, source: 'plex', overview: 'x'.repeat(4096) });
    }
    const { dir, open } = isolated(t, legacy);
    const child = fork(path.join(root, 'test/helpers/migration-child.js'), [dir, stage], {
      cwd: dir, env: { PATH: process.env.PATH }, stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const [message] = await once(child, 'message');
    assert.equal(message.stage, stage);
    if (stage === 'after-records') assert.equal(fs.existsSync(path.join(dir, 'catalog.sqlite-journal')), true);
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    assert.deepEqual(library(open()), sources(legacy));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'movies.json'))), legacy);
  });
}

test('SQLite write failure rolls back all rows and revision; reopening sees the previous commit', t => {
  const { open } = isolated(t);
  const store = open();
  const revision = store.revision;
  store.db.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON catalog_rows BEGIN SELECT RAISE(ABORT, 'fixture disk failure'); END;");
  store.set('plex', [{ title: 'Uncommitted', source: 'plex' }]);
  assert.equal(store.save(), false);
  assert.match(store.lastError, /fixture disk failure/);
  assert.equal(store.revision, revision);
  assert.equal(store.load(), true);
  assert.deepEqual(library(store), sources(fixture));
  store.close();
  assert.deepEqual(library(open()), sources(fixture));
});

test('future schema, unknown database and corruption fail without JSON fallback or overwrite', t => {
  for (const mode of ['future', 'unrelated', 'corrupt']) {
    const { dir, open } = isolated(t);
    if (mode === 'corrupt') fs.writeFileSync(path.join(dir, 'catalog.sqlite'), 'not a SQLite file');
    else {
      const db = openDatabase(path.join(dir, 'catalog.sqlite'));
      db.exec(mode === 'future' ? 'PRAGMA user_version = 99;' : 'CREATE TABLE unrelated (x);');
      db.close();
    }
    const original = fs.readFileSync(path.join(dir, 'catalog.sqlite'));
    assert.throws(() => open(), /newer collector|Unrecognized|database/);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'catalog.sqlite')), original);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'movies.json'))), fixture);
  }
});

test('a corrupt pre-existing backup aborts migration rather than overwriting evidence', t => {
  const { dir, open } = isolated(t);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'movies.json'))).digest('hex');
  const backup = path.join(dir, `movies.json.pre-sqlite-${sha}.json`);
  fs.writeFileSync(path.join(dir, 'catalog.sqlite'), ''); // An interrupted, not-yet-imported database.
  fs.writeFileSync(backup, 'corrupt backup');
  assert.throws(() => open(), /backup checksum mismatch/);
  assert.equal(fs.readFileSync(backup, 'utf8'), 'corrupt backup');
});

test('backup write failure aborts before import and can be retried after fixing the destination', t => {
  const { dir, open } = isolated(t);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'movies.json'))).digest('hex');
  const backup = path.join(dir, `movies.json.pre-sqlite-${sha}.json`);
  fs.writeFileSync(path.join(dir, 'catalog.sqlite'), '');
  fs.mkdirSync(backup);
  assert.throws(() => open(), /open SQLite catalog/);
  fs.rmdirSync(backup);
  assert.deepEqual(library(open()), sources(fixture));
});

test('legacy export file remains untouched by refresh storage saves and SQLite clear is rejected', t => {
  const { dir, open } = isolated(t);
  const bytes = fs.readFileSync(path.join(dir, 'movies.json'));
  const store = open();
  store.set('plex', []);
  assert.equal(store.save(), true);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'movies.json')), bytes);
  assert.throws(() => store.clear(), /cannot be deleted/);
});

test('a changed legacy catalog aborts the in-flight import and a retry imports the new complete input', t => {
  const { dir, open } = isolated(t);
  const changed = clone(fixture);
  changed.plex.push({ title: 'Added during import', source: 'plex' });
  assert.throws(() => open({ checkpoint(stage) {
    if (stage === 'before-commit') fs.writeFileSync(path.join(dir, 'movies.json'), JSON.stringify(changed));
  } }), /changed during migration/);
  assert.deepEqual(library(open()), sources(changed));
});

test('read-only SQLite rejects saves without changing the last committed data', t => {
  const { open } = isolated(t);
  const store = open();
  store.db.exec('PRAGMA query_only = ON');
  store.set('plex', []);
  assert.equal(store.save(), false);
  assert.match(store.lastError, /readonly|read-only/i);
  assert.equal(store.load(), true);
  assert.deepEqual(library(store), sources(fixture));
});

test('missing or truncated previously migrated database cannot silently reimport stale JSON', t => {
  for (const action of ['remove', 'truncate']) {
    const { dir, open } = isolated(t);
    const store = open();
    store.close();
    if (action === 'remove') fs.unlinkSync(path.join(dir, 'catalog.sqlite'));
    else fs.writeFileSync(path.join(dir, 'catalog.sqlite'), '');
    assert.throws(() => open(), /missing after migration|Previously migrated/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'movies.json'))), fixture);
  }
});

test('migration receipt appears only after commit and is recovered when interrupted after commit', t => {
  const { dir, open } = isolated(t);
  assert.throws(() => open({ checkpoint(stage) {
    if (stage === 'before-commit') throw new Error('fixture before commit');
  } }), /fixture before commit/);
  assert.equal(fs.existsSync(path.join(dir, 'catalog-sqlite.json')), false);
  assert.throws(() => open({ checkpoint(stage) {
    if (stage === 'after-commit') throw new Error('fixture after commit');
  } }), /fixture after commit/);
  assert.equal(fs.existsSync(path.join(dir, 'catalog-sqlite.json')), false);
  const store = open();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'catalog-sqlite.json'))).migration, store.migration);
  assert.deepEqual(library(store), sources(fixture));
});

test('the retained original is still readable by the legacy JSON cache after SQLite edits', t => {
  const { dir, open } = isolated(t);
  const store = open();
  store.set('plex', [{ title: 'SQLite-only addition', source: 'plex' }]);
  assert.equal(store.save(), true);
  const LegacyCache = require('../../collector/lib/cache');
  const legacy = new LegacyCache(dir);
  assert.equal(legacy.load(), true);
  assert.deepEqual(legacy.cache, fixture);
});

test('a mismatched migration receipt refuses startup and preserves both files', t => {
  const { dir, open } = isolated(t);
  const store = open();
  store.close();
  const database = fs.readFileSync(path.join(dir, 'catalog.sqlite'));
  const receipt = path.join(dir, 'catalog-sqlite.json');
  fs.writeFileSync(receipt, '{"schemaVersion":999}');
  assert.throws(() => open(), /receipt does not match/);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'catalog.sqlite')), database);
  assert.equal(fs.readFileSync(receipt, 'utf8'), '{"schemaVersion":999}');
});

test('process death during an ordinary save preserves the previous committed catalog and revision', { timeout: 15000 }, async t => {
  const { dir, open } = isolated(t);
  const store = open();
  store.set('plex', fixture.plex);
  assert.equal(store.save(), true);
  const revision = store.revision;
  store.close();
  const child = fork(path.join(root, 'test/helpers/migration-child.js'), [dir, 'before-save-commit'], {
    cwd: dir, env: { PATH: process.env.PATH }, stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const [message] = await once(child, 'message');
  assert.equal(message.stage, 'before-save-commit');
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  const restarted = open();
  assert.deepEqual(library(restarted), sources(fixture));
  assert.equal(restarted.revision, revision);
});
