const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

class CatalogClient {
  constructor({ url, token, dataDir, timeout = 15000 }) {
    this.url = url;
    this.token = token;
    this.timeout = timeout;
    this.file = path.join(dataDir, 'catalog-snapshot.json');
  }
  cached() {
    if (!fs.existsSync(this.file)) return null;
    try { return this.validate(JSON.parse(fs.readFileSync(this.file, 'utf8'))); }
    catch { return null; }
  }
  validate(snapshot) {
    if (snapshot?.apiVersion !== 1 || !snapshot.sources ||
      !['kaleidescape', 'plex', 'jellyfin'].every(s => Array.isArray(snapshot.sources[s]) &&
        snapshot.sources[s].every(movie => movie && typeof movie === 'object' &&
          typeof movie.title === 'string' && movie.source === s))) {
      throw new Error('Unsupported or invalid collector snapshot');
    }
    return snapshot;
  }
  async snapshot() {
    const snapshot = this.validate(await this.request('GET', '/v1/catalog'));
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(snapshot), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
    return snapshot;
  }
  request(method, route, body) {
    if (!this.url) return Promise.reject(new Error('Collector URL is not configured; use node server.js'));
    const url = new URL(route, this.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return Promise.reject(new Error('Invalid collector protocol'));
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const req = (url.protocol === 'https:' ? https : http).request(url, {
        method, headers: { Authorization: `Bearer ${this.token || ''}`, 'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}) }
      }, res => {
        let text = '';
        res.on('data', chunk => {
          text += chunk;
          if (text.length > 32 * 1024 * 1024) req.destroy(new Error('Collector response too large'));
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            const value = JSON.parse(text);
            if (res.statusCode >= 400) {
              const error = new Error(value.error || 'Collector request failed');
              error.status = res.statusCode;
              reject(error);
            } else resolve(value);
          } catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.setTimeout(this.timeout, () => req.destroy(new Error('Collector request timed out')));
      if (payload) req.write(payload);
      req.end();
    });
  }
}
module.exports = CatalogClient;
