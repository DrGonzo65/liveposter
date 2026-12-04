const SQLiteStore = require('../../collector/lib/sqlite-store');
const [dataDir, pauseAt] = process.argv.slice(2);
const store = new SQLiteStore(dataDir, { checkpoint(stage) {
  if (stage === pauseAt) {
    const references = stage === 'identity-after-commit' ? this.db.prepare('SELECT * FROM row_identities ORDER BY source, position').all().map(r => ({ ...r })) : undefined;
    process.send({ stage, references });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
} });
if (pauseAt === 'before-save-commit') { store.set('plex', [{ title: 'Uncommitted child edit', source: 'plex' }]); store.save(); }
process.exit(2); // The parent expects to terminate at a checkpoint, never finish.
