const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { loadModule, sandbox, quiet } = require('./sandbox');

async function server(t, { env = {}, settings } = {}) {
  const { dir, monitor, collector } = sandbox(t);
  const calls = { activated: [], rebuilds: 0 };
  monitor.start = async () => {};
  monitor.configureCollector = async () => {};
  delete monitor.catalogHealth;
  monitor.activateSources = async names => {
    calls.activated.push(Array.from(names));
    monitor.rebuildCombinedLibrary();
  };
  monitor.clearCacheAndReload = async () => { calls.rebuilds++; };
  if (settings) fs.writeFileSync(path.join(dir, '.cache/settings.json'), JSON.stringify(settings));
  const app = express();
  // Suppress only server.js's automatic listener. Requests below still traverse
  // the real Express JSON/static middleware and routes over loopback HTTP.
  app.listen = () => {};
  function fixtureExpress() { return app; }
  Object.assign(fixtureExpress, express);
  function FixtureMonitor(config) {
    monitor.config = config;
    monitor.rebuildCombinedLibrary();
    return monitor;
  }
  const exits = [];
  loadModule('app.js', {
    express: fixtureExpress,
    dotenv: { config() {} },
    './lib/monitor': FixtureMonitor
  }, {
    __dirname: dir,
    process: { env: { PORT: '0', ...env }, on() {}, uptime: () => 1, exit: code => exits.push(code) },
    console: { ...quiet }
  });
  // The fixture start resolves without starting device observers or timers.
  await new Promise(resolve => setImmediate(resolve));
  if (exits.length) throw new Error(`Server startup exited: ${exits}`);
  const listener = http.createServer(app);
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve, reject) => {
    listener.close(error => error ? reject(error) : resolve());
    listener.closeAllConnections();
  }));
  const url = `http://127.0.0.1:${listener.address().port}`;
  async function request(route, body) {
    const response = await fetch(url + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  }
  return { request, monitor, collector, dir, calls };
}

module.exports = server;
