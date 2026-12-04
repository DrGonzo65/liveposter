const { destination, post } = require('./publish-transport');
const { digest, encode, receipt, key, validate, sameReceipt } = require('./publication-protocol');
const { configuredSecrets } = require('./safe-export');
const STATE = 'sevenSeatsPublisher';
const BLOCKED = ['authorization', 'revision-conflict', 'protocol', 'destination-changed', 'catalog-rollback'];
const initial = target => ({ version: 1, target, acknowledged: null, pending: null, blocked: null });

class Publisher {
  constructor(catalog, { url, token, secrets = [], transport = post, clock = Date.now, random = Math.random } = {}) {
    this.catalog = catalog; this.store = catalog.cache;
    this.url = destination(url).href;
    if (typeof token !== 'string' || token.length < 32 || !/^[A-Za-z0-9_-]+$/.test(token) || [...secrets, ...configuredSecrets(catalog.config)].includes(token)) throw new Error('Invalid publishing credential');
    this.token = token; this.secrets = [...secrets, token];
    this.target = digest(this.url); this.transport = transport; this.clock = clock; this.random = random;
    this.running = null; this.stopped = false; this.error = null;
    this.controller = new AbortController();
  }
  load() {
    const row = this.store.db.prepare('SELECT value FROM catalog_meta WHERE key = ?').get(STATE);
    if (!row) return initial(this.target);
    const state = JSON.parse(row.value);
    const validAck = ack => ack && /^catalog_[0-9a-f-]{36}$/.test(ack.catalogId) && ack.schemaVersion === 2 && Number.isSafeInteger(ack.revision) && ack.revision > 0 && /^[a-f0-9]{64}$/.test(ack.sha256) && sameReceipt(ack, receipt(ack, ack.sha256));
    if (!state || Object.keys(state).sort().join(',') !== 'acknowledged,blocked,pending,target,version' || state.version !== 1 || !/^[a-f0-9]{64}$/.test(state.target) ||
        !(state.blocked === null || BLOCKED.includes(state.blocked)) ||
        !(state.acknowledged === null || validAck(state.acknowledged))) throw new Error('Invalid publisher state');
    if (state.pending !== null) {
      const p = state.pending;
      if (!p || Object.keys(p).sort().join(',') !== 'attempts,nextAttemptAt,sha256,snapshot') throw new Error('Invalid publisher state');
      validate(p.snapshot);
      if (p.sha256 !== digest(encode(p.snapshot)) || !Number.isSafeInteger(p.attempts) || p.attempts < 0 ||
          !Number.isSafeInteger(p.nextAttemptAt) || p.nextAttemptAt < 0) throw new Error('Invalid publisher state');
    }
    return state;
  }
  save(state) {
    this.store.transaction(() => { this.store.setMeta(STATE, state); this.store.checkpoint('before-publisher-commit'); });
  }
  status() {
    try {
      const s = this.load();
      return { enabled: true, state: this.error || (s.target !== this.target ? 'destination-changed' : s.blocked) || (s.pending ? 'pending' : s.acknowledged ? 'current' : 'waiting'),
        acknowledgedRevision: s.acknowledged?.revision ?? null, pendingRevision: s.pending?.snapshot.revision ?? null,
        attempts: s.pending?.attempts ?? 0, nextAttemptAt: s.pending?.nextAttemptAt ?? null };
    } catch { return { enabled: true, state: 'invalid-state' }; }
  }
  resume({ rebind = false } = {}) {
    if (this.running) throw Object.assign(new Error('Publishing is active'), { status: 409 });
    try {
      const state = this.load();
      if (state.target !== this.target && !rebind) throw Object.assign(new Error('Publishing destination requires explicit rebind'), { status: 409 });
      const next = rebind ? initial(this.target) : state;
      next.blocked = null;
      if (next.pending) next.pending.nextAttemptAt = 0;
      this.save(next); this.error = null;
      return this.status();
    } catch (error) {
      if (error.status === 409) throw error;
      throw Object.assign(new Error('Publishing state is unavailable'), { status: 503 });
    }
  }
  tick() {
    if (this.stopped) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.run().catch(() => { this.error = 'local-failure'; }).finally(() => { this.running = null; });
    return this.running;
  }
  async run() {
    const state = this.load();
    if (state.target !== this.target || state.blocked) return;
    const now = this.clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid clock');
    // Always regenerate through the safe exporter, including current visibility
    // and credential filters. Never replay a queued raw or newly hidden record.
    const snapshot = validate(this.catalog.exportSevenSeats({ version: 2, secrets: this.secrets }));
    const body = encode(snapshot); const sha256 = digest(body); const expected = receipt(snapshot, sha256);
    this.error = null;
    const ack = state.acknowledged;
    if (ack && (ack.catalogId !== snapshot.catalogId || snapshot.revision < ack.revision)) {
      state.blocked = 'catalog-rollback'; this.save(state); return;
    }
    if (ack && ack.revision === snapshot.revision) {
      if (!sameReceipt(ack, expected)) { state.blocked = 'revision-conflict'; this.save(state); }
      else if (state.pending !== null) { state.pending = null; this.save(state); }
      return;
    }
    const old = state.pending;
    if (old && (old.snapshot.catalogId !== snapshot.catalogId || old.snapshot.revision > snapshot.revision ||
        (old.snapshot.revision === snapshot.revision && old.sha256 !== sha256))) {
      state.blocked = 'catalog-rollback'; this.save(state); return;
    }
    state.pending = { snapshot, sha256, attempts: old?.attempts ?? 0, nextAttemptAt: old?.nextAttemptAt ?? 0 };
    this.save(state); this.error = null;
    if (now < state.pending.nextAttemptAt || this.stopped) return;
    const p = state.pending;
    p.attempts = Math.min(p.attempts + 1, 1000000);
    const delay = Math.floor(Math.min(1800000, 5000 * 2 ** Math.min(p.attempts - 1, 9)) * (0.5 + this.random() * 0.5));
    p.nextAttemptAt = now + delay;
    // Persist before sending: crash after delivery replays the same idempotency
    // key; crash before delivery still respects the durable backoff.
    this.save(state);
    let response;
    try {
      response = await this.transport({ url: this.url, token: this.token, body, signal: this.controller.signal,
        headers: { 'Idempotency-Key': key(expected), 'X-Catalog-SHA256': sha256 } });
    } catch { this.error = 'network'; return; }
    if (this.stopped) return;
    if (response.status === 200 || response.status === 201) {
      let result; try { result = JSON.parse(response.body); } catch { /* protocol failure below */ }
      if (!sameReceipt(result, expected)) state.blocked = 'protocol';
      else { state.acknowledged = expected; state.pending = null; }
    } else if (response.status === 401 || response.status === 403) state.blocked = 'authorization';
    else if (response.status === 409 || response.status === 412) state.blocked = 'revision-conflict';
    else if (response.status === 429 || response.status === 408 || (response.status >= 500 && response.status <= 599)) {
      // Respect a bounded Retry-After, never busy-loop on hostile input.
      const raw = response.retryAfter;
      const retry = typeof raw === 'string' && /^\d{1,6}$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now;
      if (Number.isFinite(retry) && retry > 0) p.nextAttemptAt = Math.max(p.nextAttemptAt, now + Math.min(retry, 86400000));
    } else state.blocked = 'protocol'; // Redirects are never followed.
    this.save(state);
  }
  async close() { this.stopped = true; this.controller.abort(); await this.running; }
}
module.exports = Publisher;
