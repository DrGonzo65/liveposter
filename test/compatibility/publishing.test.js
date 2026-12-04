const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const Catalog = require('../../collector/lib/catalog');
const Publisher = require('../../collector/lib/publisher');
const createReceiver = require('../../collector/lib/publication-receiver');
const { destination, publicIPv4, publicLookup, post } = require('../../collector/lib/publish-transport');
const { digest, encode, receipt, key } = require('../../collector/lib/publication-protocol');
const { createService } = require('../../collector/service');
require('../helpers/sandbox');
const URL = 'https://movies.sevenseats.org/api/catalog';
const TOKEN = 'fixture_publish_secret_0123456789abcdef';
const ADMIN = 'fixture_admin_secret_0123456789abcdef';
const STATE = 'sevenSeatsPublisher';
const film = { source: 'plex', title: 'Fixture Film', year: 2001, nativeItemId: 'private-native', tmdbId: 123, posterPath: '/Poster123.jpg', thumb: 'http://private.internal/?token=private' };
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-publish-'));
  fs.writeFileSync(path.join(dir, 'movies.json'), JSON.stringify({ kaleidescape: [], plex: [film], jellyfin: [] }));
  const config = { dataDir: dir, sources: {}, kaleidescape: {}, plex: {}, jellyfin: {}, tmdb: {}, omdb: {} };
  const catalog = new Catalog(config, { adapters: {} });
  const owned = [];
  t.after(async () => { for (const item of owned.reverse()) await item.close(); catalog.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  let now = Date.now(); const calls = [];
  const success = async request => { calls.push(request); const snapshot = JSON.parse(request.body); return { status: 201, body: JSON.stringify(receipt(snapshot, digest(request.body))) }; };
  const publisher = options => {
    const p = new Publisher(catalog, { url: URL, token: TOKEN, secrets: [ADMIN], transport: success, clock: () => now, random: () => 1, ...options }); owned.push(p); return p;
  };
  return { dir, config, catalog, store: catalog.cache, calls, publisher, success, own: item => owned.push(item), advance: ms => { now += ms; } };
}
function change(catalog, title) {
  catalog.cache.set('plex', [{ ...film, title }]); assert.equal(catalog.cache.save(), true); catalog.restore();
}
async function receiver(t, store, catalogId) {
  const app = express(); app.use('/ingest', createReceiver({ store, catalogId, token: TOKEN }));
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}/ingest`;
}
const localTransport = url => async request => {
  const result = await fetch(url, { method: 'POST', headers: { ...request.headers, Authorization: `Bearer ${request.token}`, 'Content-Type': 'application/json' }, body: request.body, signal: request.signal });
  return { status: result.status, body: await result.text() };
};

test('publishing sends only safe v2 bytes, exact hash/idempotency headers, and persists acknowledgement without credentials', async t => {
  const { catalog, store, calls, publisher } = setup(t);
  change(catalog, `Film ${TOKEN}`);
  const raw = catalog.snapshot(); const p = publisher(); await p.tick();
  assert.equal(calls.length, 1); const request = calls[0]; const snapshot = JSON.parse(request.body);
  assert.equal(snapshot.schemaVersion, 2); assert.equal(snapshot.movies[0].title, 'Untitled movie');
  assert(!/private|thumb|nativeItemId/.test(request.body)); assert(!request.body.includes(TOKEN));
  const ack = receipt(snapshot, digest(request.body));
  assert.equal(request.headers['Idempotency-Key'], key(ack)); assert.equal(request.headers['X-Catalog-SHA256'], ack.sha256);
  assert.deepEqual(store.getMeta(STATE).acknowledged, ack);
  assert(!JSON.stringify(store.getMeta(STATE)).includes(TOKEN));
  assert.deepEqual(catalog.snapshot(), raw);
  await p.tick(); assert.equal(calls.length, 1); assert.equal(p.status().state, 'current');
});

test('durable exponential backoff survives restart; lost acknowledgements replay identical bytes and key', async t => {
  const { publisher, calls, success, advance, store } = setup(t);
  let first = true;
  const transport = async req => { if (first) { first = false; calls.push(req); throw new Error(`private ${TOKEN}`); } return success(req); };
  const p = publisher({ transport }); await p.tick();
  assert.equal(p.status().state, 'network'); const pending = store.getMeta(STATE).pending;
  await p.tick(); assert.equal(calls.length, 1);
  const restarted = publisher({ transport }); await restarted.tick(); assert.equal(calls.length, 1);
  advance(5000); await restarted.tick(); assert.equal(calls.length, 2);
  assert.equal(calls[0].body, calls[1].body); assert.deepEqual(calls[0].headers, calls[1].headers);
  assert.equal(pending.attempts, 1); assert.equal(restarted.status().state, 'current');
  assert(!JSON.stringify(store.getMeta(STATE)).includes(TOKEN));
});

test('pending obsolete content is coalesced and hidden movies never reappear on retry', async t => {
  const { publisher, calls, catalog, advance } = setup(t);
  const p = publisher({ transport: async req => { calls.push(req); return { status: 503 }; } });
  await p.tick(); const initial = JSON.parse(calls[0].body);
  catalog.setExportPolicy({ hiddenMovieIds: [initial.movies[0].id] });
  await p.tick(); assert.equal(calls.length, 1);
  advance(5000); await p.tick();
  const next = JSON.parse(calls[1].body); assert.deepEqual(next.movies, []); assert(next.revision > initial.revision);
  assert.equal(p.status().attempts, 2);
});

for (const [status, state] of [[401,'authorization'], [403,'authorization'], [409,'revision-conflict'], [412,'revision-conflict'], [302,'protocol'], [400,'protocol']]) {
  test(`HTTP ${status} pauses delivery without logging response or credential`, async t => {
    const { publisher, calls, advance, store } = setup(t);
    const p = publisher({ transport: async req => { calls.push(req); return { status, body: `http://private.internal/${TOKEN}` }; } });
    await p.tick(); assert.equal(p.status().state, state);
    advance(86400000); await p.tick(); assert.equal(calls.length, 1);
    assert(!JSON.stringify(store.getMeta(STATE)).includes(TOKEN));
    p.resume(); await p.tick(); assert.equal(calls.length, 2);
  });
}

test('only exact acknowledgements succeed; unrelated or higher revisions fail closed', async t => {
  const { publisher, store } = setup(t);
  const p = publisher({ transport: async req => {
    const ack = receipt(JSON.parse(req.body), digest(req.body)); ack.revision++;
    return { status: 200, body: JSON.stringify(ack) };
  } });
  await p.tick(); assert.equal(p.status().state, 'protocol'); assert.equal(store.getMeta(STATE).acknowledged, null);
});

test('rate limits persist bounded Retry-After and avoid request storms', async t => {
  const { publisher, calls, advance } = setup(t);
  const p = publisher({ transport: async req => { calls.push(req); return { status: 429, retryAfter: '60' }; } });
  await p.tick(); advance(59000); await p.tick(); assert.equal(calls.length, 1);
  advance(1000); await p.tick(); assert.equal(calls.length, 2);
});

test('destination changes require explicit rebind; token rotation preserves revision history', async t => {
  const { publisher, calls, store } = setup(t);
  await publisher().tick(); const ack = store.getMeta(STATE).acknowledged;
  await publisher({ token: 'fixture_rotated_secret_0123456789abcdef' }).tick(); assert.equal(calls.length, 1);
  const other = publisher({ url: 'https://new.sevenseats.org/api/catalog' }); await other.tick();
  assert.equal(other.status().state, 'destination-changed'); assert.throws(() => other.resume(), /explicit rebind/);
  other.resume({ rebind: true }); await other.tick(); assert.equal(calls.length, 2);
  assert.deepEqual(store.getMeta(STATE).acknowledged, ack);
});

test('local revision rollback and same-revision payload conflicts cannot overwrite the receiver', async t => {
  const { publisher, store, calls } = setup(t); const p = publisher(); await p.tick();
  const original = store.getMeta(STATE);
  const state = structuredClone(original); state.acknowledged.revision += 100; store.setMeta(STATE, state);
  await p.tick(); assert.equal(p.status().state, 'catalog-rollback'); assert.equal(calls.length, 1);
  state.acknowledged = { ...original.acknowledged, sha256: '0'.repeat(64) }; state.blocked = null; store.setMeta(STATE, state);
  await p.tick(); assert.equal(p.status().state, 'revision-conflict'); assert.equal(calls.length, 1);
});

test('invalid durable state and failed outbox commits never send network requests', async t => {
  const { publisher, store, calls } = setup(t);
  store.setMeta(STATE, null); const p = publisher(); await p.tick(); assert.equal(calls.length, 0); assert.equal(p.status().state, 'invalid-state');
  assert.throws(() => p.resume(), /^Error: Publishing state is unavailable$/);
  store.db.prepare('DELETE FROM catalog_meta WHERE key = ?').run(STATE);
  store.checkpoint = stage => { if (stage === 'before-publisher-commit') throw new Error('Fixture disk failure'); };
  await p.tick(); assert.equal(calls.length, 0); assert.equal(p.status().state, 'local-failure');
});

test('a hung publication is single-flight, does not block catalog reads, and is aborted on shutdown', async t => {
  const { publisher, catalog, calls } = setup(t);
  const p = publisher({ transport: req => { calls.push(req); return new Promise((resolve,reject) => req.signal.addEventListener('abort', () => reject(new Error('aborted')), { once:true })); } });
  const first = p.tick(); const second = p.tick(); assert.equal(first, second);
  assert.equal(catalog.exportSevenSeats({ version: 2 }).movies.length, 1); assert.equal(calls.length, 1);
  await p.close(); await first;
});

for (const url of ['http://movies.sevenseats.org/api/catalog','https://127.0.0.1/api/catalog','https://[::1]/api/catalog','https://local.internal/api/catalog','https://a.local/api','https://user:pass@movies.sevenseats.org/api','https://movies.sevenseats.org/api?token=x','https://movies.sevenseats.org/api#x','https://movies.sevenseats.org:8443/api','https://movies.sevenseats.org/%2e%2e/private']) {
  test(`reject unsafe publishing destination ${url}`, () => assert.throws(() => destination(url), /Invalid publishing destination/));
}
test('public DNS policy blocks private, loopback, metadata, carrier NAT, reserved and mapped addresses', () => {
  for (const ip of ['0.0.0.0','10.0.0.1','127.0.0.1','169.254.169.254','172.16.1.1','192.168.1.1','100.64.0.1','192.0.0.1','198.18.0.1','198.51.100.1','203.0.113.1','224.0.0.1','255.255.255.255','::ffff:127.0.0.1','::1']) assert.equal(publicIPv4(ip), false, ip);
  assert.equal(publicIPv4('8.8.8.8'), true); assert.equal(destination(URL).href, URL);
});

test('receiver authenticates, atomically accepts, replays exact duplicates and rejects older/conflicting revisions', async t => {
  const source = setup(t), target = setup(t);
  const snapshot = source.catalog.exportSevenSeats({ version:2 });
  const url = await receiver(t, target.store, snapshot.catalogId);
  const send = localTransport(url);
  const p = source.publisher({ transport: send }); await p.tick(); assert.equal(p.status().state, 'current');
  const body = encode(snapshot), ack = receipt(snapshot, digest(body));
  const req = { token: TOKEN, body, headers: { 'X-Catalog-SHA256': ack.sha256, 'Idempotency-Key': key(ack) } };
  assert.equal((await send(req)).status, 200);
  assert.equal((await send({ ...req, token: 'wrong' })).status, 401);
  const badBody = encode({ ...snapshot, movies: [] }); const badAck = receipt(snapshot, digest(badBody));
  assert.equal((await send({ ...req, body: badBody, headers: { 'X-Catalog-SHA256': badAck.sha256, 'Idempotency-Key': key(badAck) } })).status, 409);
  change(source.catalog, 'Changed Fixture Film'); await p.tick(); assert.equal(p.status().state, 'current');
  assert.equal((await send(req)).status, 409);
  const state = target.store.getMeta(`sevenSeatsReceived:${snapshot.catalogId}:2`);
  assert(state.receipt.revision > snapshot.revision);
  assert.equal(state.snapshot.movies[0].id, snapshot.movies[0].id);
});

test('receiver failure before commit is retryable without advancing its high-water mark', async t => {
  const source = setup(t), target = setup(t);
  const snapshot = source.catalog.exportSevenSeats({ version:2 }); const url = await receiver(t, target.store, snapshot.catalogId);
  target.store.checkpoint = stage => { if (stage === 'before-receiver-commit') throw new Error('Fixture failure'); };
  const p = source.publisher({ transport: localTransport(url) }); await p.tick(); assert.equal(p.status().state, 'pending');
  assert.throws(() => target.store.getMeta(`sevenSeatsReceived:${snapshot.catalogId}:2`), /Missing/);
  target.store.checkpoint = () => {}; source.advance(5000); await p.tick(); assert.equal(p.status().state, 'current');
});

test('publishing is opt-in; scoped export tokens cannot control it, invalid configuration leaves LivePoster service usable', async t => {
  const { catalog, config, own } = setup(t);
  const service = await createService({ config, catalog, token: ADMIN, exportToken: 'fixture_export_secret_0123456789abcdef', refreshInterval:0, publishing: { url: 'http://unsafe.internal/', token: TOKEN } }); own(service);
  const get = (route, token=ADMIN) => fetch(service.url+route, { headers: { Authorization: `Bearer ${token}` } });
  const status = await (await get('/v1/publishing')).json(); assert.equal(status.state, 'configuration-error');
  assert.equal((await get('/v1/catalog')).status, 200);
  assert.equal((await get('/v1/publishing', 'fixture_export_secret_0123456789abcdef')).status, 401);
});

test('DNS lookup pins a public address and rejects private answers on every connection', async t => {
  const dns = require('node:dns'); const original = dns.lookup;
  t.after(() => { dns.lookup = original; });
  const lookup = options => new Promise((resolve,reject) => publicLookup('movies.sevenseats.org', options, (error,...args) => error ? reject(error) : resolve(args)));
  dns.lookup = (host, options, callback) => { assert.equal(options.family, 4); callback(null, [{address:'8.8.8.8',family:4}]); };
  assert.deepEqual(await lookup({}), ['8.8.8.8',4]);
  assert.deepEqual(await lookup({all:true}), [[{address:'8.8.8.8',family:4}]]);
  dns.lookup = (host, options, callback) => callback(null, [{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}]);
  await assert.rejects(lookup({all:true}), /rejected/);
  dns.lookup = (host, options, callback) => callback(new Error('private DNS diagnostics'));
  await assert.rejects(lookup({}), /Publishing DNS rejected/);
});

test('HTTPS transport enforces TLS, ignores proxy environment, refuses redirects, bounds response size and total deadline', async t => {
  const https = require('node:https'); const { EventEmitter } = require('node:events');
  const original = https.request; t.after(() => { https.request = original; });
  let mode = 'redirect', calls = 0;
  https.request = (url, options, callback) => {
    calls++; assert.equal(url.href, URL); assert.equal(options.rejectUnauthorized, true); assert.equal(options.agent,false);
    assert.equal(options.lookup, publicLookup); assert.equal(options.minVersion,'TLSv1.2'); assert.equal(options.headers.Authorization, `Bearer ${TOKEN}`);
    const request = new EventEmitter();
    request.destroy = error => { request.emit('error', error); request.emit('close'); };
    request.end = body => {
      assert.equal(body, '{}');
      if (mode === 'timeout') return;
      process.nextTick(() => {
        const response = new EventEmitter(); response.statusCode = 302; response.headers = { location:'http://private.internal/' };
        callback(response);
        if (mode === 'large') response.emit('data',Buffer.alloc(8193));
        else { response.emit('data', Buffer.from('redirect')); response.emit('end'); request.emit('close'); }
      });
    };
    return request;
  };
  const req = {url:URL,token:TOKEN,body:'{}',headers:{}};
  assert.equal((await post(req)).status,302); assert.equal(calls,1);
  mode='large'; await assert.rejects(post(req), /too large/);
  mode='timeout'; await assert.rejects(post({...req,timeout:10}), /deadline exceeded/);
});

test('reused publish credentials and corrupt receiver state fail closed', async t => {
  const source=setup(t), target=setup(t);
  assert.throws(() => source.publisher({token:ADMIN}), /credential/);
  source.catalog.config.plex.token=TOKEN;
  assert.throws(() => source.publisher(), /credential/);
  source.catalog.config.plex.token='different-secret';
  const snapshot=source.catalog.exportSevenSeats({version:2}); const url=await receiver(t,target.store,snapshot.catalogId);
  const send=localTransport(url); const body=encode(snapshot); const ack=receipt(snapshot,digest(body));
  const request={token:TOKEN,body,headers:{'X-Catalog-SHA256':ack.sha256,'Idempotency-Key':key(ack)}};
  assert.equal((await send({...request,headers:{...request.headers,'X-Catalog-SHA256':'0'.repeat(64)}})).status,400);
  target.store.setMeta(`sevenSeatsReceived:${snapshot.catalogId}:2`,null);
  assert.equal((await send(request)).status,503);
});

test('process death after delivery but before acknowledgement commit replays exact snapshot after restart', { timeout:15000 }, async t => {
  const {fork}=require('node:child_process'); const {once}=require('node:events');
  const {dir,catalog,own}=setup(t); catalog.close();
  const child=fork(path.join(__dirname,'../helpers/publisher-child.js'),[dir],{env:{PATH:process.env.PATH},stdio:['ignore','ignore','pipe','ipc']});
  t.after(()=>{if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL');});
  let delivered;
  await new Promise((resolve,reject)=>{
    child.on('message',message=>{if(message.stage==='delivered')delivered=message; if(message.stage==='before-ack-commit')resolve();});
    child.once('error',reject); child.once('exit',()=>reject(new Error('Child exited before checkpoint')));
  });
  const done=once(child,'exit');child.kill('SIGKILL');assert.deepEqual(await done,[null,'SIGKILL']);
  const restarted=new Catalog({dataDir:dir,sources:{},tmdb:{},omdb:{}},{adapters:{}});
  // setup's original store is closed; attach the restarted resource explicitly.
  own(restarted);
  const pending=restarted.cache.getMeta(STATE);assert.equal(pending.acknowledged,null);assert.equal(pending.pending.attempts,1);
  const retryCalls=[];
  const p=new Publisher(restarted,{url:URL,token:TOKEN,clock:()=>pending.pending.nextAttemptAt+1,transport:async req=>{
    retryCalls.push(req);return {status:200,body:JSON.stringify(receipt(JSON.parse(req.body),digest(req.body)))};
  }});
  own(p);await p.tick();assert.equal(retryCalls.length,1);
  assert.equal(retryCalls[0].body,delivered.body);assert.deepEqual(retryCalls[0].headers,delivered.headers);assert.equal(p.status().state,'current');
});
