// Mount in Seven Seats behind HTTPS. This router is deliberately NOT mounted in
// the home collector. The receiver owns its database and pre-paired catalog ID.
const express = require('express');
const crypto = require('crypto');
const { MAX_BYTES, digest, encode, receipt, key, validate, sameReceipt } = require('./publication-protocol');
function createReceiver({ token, catalogId, store, getPairing, beforeBody = (req, res, next) => next() }) {
  if (!getPairing && (typeof token !== 'string' || token.length < 32 || !/^[A-Za-z0-9_-]+$/.test(token) || !/^catalog_[0-9a-f-]{36}$/.test(catalogId))) throw new Error('Invalid receiver pairing');
  const router = express.Router();
  router.post('/', (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    try {
      const pairing = getPairing ? getPairing() : { catalogId, tokenSha256: digest(token) };
      const bearer = /^Bearer ([A-Za-z0-9_-]{32,256})$/.exec(req.get('authorization') || '');
      if (!pairing || !bearer || !/^[0-9a-f]{64}$/.test(pairing.tokenSha256) ||
          !crypto.timingSafeEqual(Buffer.from(digest(bearer[1])), Buffer.from(pairing.tokenSha256))) return res.status(401).json({ error: 'Unauthorized' });
      res.locals.pairing = pairing;
    } catch { return res.status(503).json({ error: 'Pairing unavailable' }); }
    if (!req.is('application/json')) return res.status(415).json({ error: 'JSON required' });
    next();
  }, beforeBody, express.raw({ type: 'application/json', limit: MAX_BYTES, inflate: false }), (req, res) => {
    let snapshot, ack;
    try {
      if (!Buffer.isBuffer(req.body)) throw new Error('Body must be raw bytes');
      snapshot = validate(JSON.parse(req.body.toString('utf8')));
      const sha256 = digest(req.body);
      ack = receipt(snapshot, sha256);
      if (req.get('x-catalog-sha256') !== sha256 || req.get('idempotency-key') !== key(ack)) throw new Error('Invalid digest');
    } catch { return res.status(400).json({ error: 'Invalid publication' }); }
    const catalogId = res.locals.pairing.catalogId;
    if (snapshot.catalogId !== catalogId) return res.status(409).json({ error: 'Catalog pairing conflict' });
    try {
      const result = store.transaction(() => {
        if (getPairing && JSON.stringify(getPairing()) !== JSON.stringify(res.locals.pairing)) return { status: 401 };
        const stateKey = `sevenSeatsReceived:${catalogId}:2`;
        const row = store.db.prepare('SELECT value FROM catalog_meta WHERE key = ?').get(stateKey);
        if (row) {
          const current = JSON.parse(row.value);
          if (!current || Object.keys(current).sort().join(',') !== 'body,receipt,snapshot') throw new Error('Invalid receiver state');
          validate(current.snapshot);
          if (!sameReceipt(current.receipt, receipt(current.snapshot, current.receipt.sha256)) ||
              current.snapshot.catalogId !== catalogId || current.receipt.sha256 !== digest(current.body) || encode(JSON.parse(current.body)) !== encode(current.snapshot)) throw new Error('Invalid receiver state');
          if (snapshot.revision < current.receipt.revision || (snapshot.revision === current.receipt.revision && !sameReceipt(ack, current.receipt))) return { status: 409 };
          if (snapshot.revision === current.receipt.revision) return { status: 200 };
        }
        store.setMeta(stateKey, { receipt: ack, snapshot, body: req.body.toString('utf8') });
        store.checkpoint?.('before-receiver-commit');
        return { status: 201 };
      });
      if (result.status === 401) return res.status(401).json({ error: 'Unauthorized' });
      if (result.status === 409) return res.status(409).json({ error: 'Revision conflict' });
      res.status(result.status).json(ack);
    } catch { res.status(503).json({ error: 'Publication storage unavailable' }); }
  });
  router.use((error, req, res, next) => res.status(error.type === 'entity.too.large' ? 413 : 400).json({ error: 'Invalid publication body' }));
  return router;
}
module.exports = createReceiver;
