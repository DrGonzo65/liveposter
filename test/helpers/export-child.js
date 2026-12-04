const Catalog = require('../../collector/lib/catalog');
const { SafeExport } = require('../../collector/lib/safe-export');
const dataDir = process.argv[2];
const engine = new Catalog({ dataDir, sources: {}, tmdb: {}, omdb: {} }, { adapters: {} });
const reference = engine.cache.identities.references()[0];
engine.setEdition(reference.copyId, { label: 'Extended Cut' });
engine.cache.checkpoint = stage => {
  if (stage === 'before-export-commit') {
    process.send({ stage });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
};
new SafeExport(engine, { clock: () => Date.parse('2026-11-01T12:00:00.000Z') }).snapshot();
process.exit(2);
