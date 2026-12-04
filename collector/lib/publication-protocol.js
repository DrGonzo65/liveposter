const crypto = require('crypto');
const { assertSnapshot } = require('./safe-export');
const MAX_BYTES = 10 * 1024 * 1024;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const encode = snapshot => JSON.stringify(snapshot);
const receipt = (snapshot, sha256) => ({ catalogId: snapshot.catalogId, schemaVersion: snapshot.schemaVersion, revision: snapshot.revision, sha256 });
const key = ack => `${ack.catalogId}:${ack.schemaVersion}:${ack.revision}:${ack.sha256}`;
function validate(snapshot) {
  assertSnapshot(snapshot);
  if (snapshot.schemaVersion !== 2 || Buffer.byteLength(encode(snapshot)) > MAX_BYTES) throw new Error('Invalid publication');
  return snapshot;
}
function sameReceipt(value, expected) {
  return value && typeof value === 'object' && Object.keys(value).sort().join(',') === 'catalogId,revision,schemaVersion,sha256' &&
    Object.keys(expected).every(k => value[k] === expected[k]);
}
module.exports = { MAX_BYTES, digest, encode, receipt, key, validate, sameReceipt };
