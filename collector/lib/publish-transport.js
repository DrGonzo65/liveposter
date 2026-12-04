const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');

function destination(value) {
  const invalid = () => { throw new Error('Invalid publishing destination'); };
  if (typeof value !== 'string' || value.length > 2048) return invalid();
  let url; try { url = new URL(value); } catch { return invalid(); }
  if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password || url.search || url.hash ||
      net.isIP(url.hostname) || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) ||
      /\.(?:local|lan|internal|localhost|home|test|invalid|example)$/.test(url.hostname) ||
      !/^\/[a-zA-Z0-9/_-]*$/.test(url.pathname) || value !== url.href) return invalid();
  return url;
}
function publicIPv4(address) {
  if (net.isIP(address) !== 4) return false;
  const [a,b,c] = address.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
}
// Resolve and validate at connection time, then give the socket only that
// address. No preflight/connection DNS gap, redirects, proxy env, or TLS bypass.
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { family: 4, all: true }, (error, addresses) => {
    if (error || !addresses?.length || addresses.some(a => !publicIPv4(a.address))) return callback(new Error('Publishing DNS rejected'));
    if (options?.all) callback(null, [{ address: addresses[0].address, family: 4 }]);
    else callback(null, addresses[0].address, 4);
  });
}
function post({ url, token, body, headers, signal, timeout = 15000 }) {
  return new Promise((resolve, reject) => {
    const request = https.request(destination(url), { method: 'POST', agent: false, lookup: publicLookup,
      rejectUnauthorized: true, minVersion: 'TLSv1.2', signal,
      headers: { ...headers, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, response => {
      const chunks = []; let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 8192) request.destroy(new Error('Publishing response too large'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8'), retryAfter: response.headers['retry-after'] }));
    });
    const timer = setTimeout(() => request.destroy(new Error('Publishing deadline exceeded')), timeout);
    request.on('error', reject); request.on('close', () => clearTimeout(timer));
    request.end(body);
  });
}
module.exports = { destination, publicIPv4, publicLookup, post };
