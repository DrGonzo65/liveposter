const { fork } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const loadConfig = require('../collector/lib/config');
const readToken = require('../collector/lib/token');

// Distribution supervision only. The collector owns discovery and its storage;
// LivePoster is an HTTP consumer, even when both ship in the same image.
function launch({ env = process.env, root = path.resolve(__dirname, '..') } = {}) {
  const children = new Set();
  const dataDir = env.LIVEPOSTER_DATA_DIR || path.join(root, '.cache');
  let stopping = false;
  let collector;
  let restartTimer;
  let attempts = 0;
  let app;
  const configuredToken = readToken(env);
  const token = configuredToken || crypto.randomBytes(32).toString('hex');
  const childEnv = { ...env, LIVEPOSTER_DATA_DIR: dataDir };
  const spawn = (file, extra) => {
    const child = fork(path.join(root, file), [], { env: { ...childEnv, ...extra }, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
    children.add(child);
    child.once('exit', () => children.delete(child));
    return child;
  };
  const shutdown = (code = 0) => {
    if (stopping) return;
    stopping = true;
    clearTimeout(restartTimer);
    for (const child of children) child.kill('SIGTERM');
    const deadline = setTimeout(() => {
      for (const child of children) child.kill('SIGKILL');
      process.exit(code);
    }, 10000);
    const finish = () => {
      if (!children.size) { clearTimeout(deadline); process.exit(code); }
    };
    for (const child of children) child.once('exit', finish);
    finish();
  };
  const startApp = url => {
    app = spawn('app.js', { COLLECTOR_URL: url, COLLECTOR_TOKEN: token,
      COLLECTOR_EXTERNAL: env.COLLECTOR_URL ? 'true' : 'false' });
    app.once('error', () => shutdown(1));
    app.once('exit', () => { if (!stopping) shutdown(1); });
  };
  let collectorPort;
  const startCollector = () => {
    let config;
    try { config = loadConfig({ dataDir, env }); }
    catch (error) { console.error('Could not load collector configuration:', error.message); return shutdown(1); }
    collector = spawn('collector/service.js', { COLLECTOR_BOOTSTRAP: 'ipc', COLLECTOR_TOKEN: token,
      COLLECTOR_HOST: '127.0.0.1', COLLECTOR_PORT: String(collectorPort || 0) });
    const readyTimeout = setTimeout(() => { collector.kill('SIGTERM'); }, 15000);
    collector.once('message', message => {
      if (message?.type !== 'ready') return;
      clearTimeout(readyTimeout);
      collectorPort = Number(new URL(message.url).port);
      if (!app) startApp(message.url);
    });
    collector.once('error', () => shutdown(1));
    collector.once('exit', () => {
      clearTimeout(readyTimeout);
      if (stopping) return;
      if (++attempts > 5) return shutdown(1);
      restartTimer = setTimeout(startCollector, Math.min(1000 * 2 ** (attempts - 1), 16000));
    });
    collector.send(config);
  };
  process.once('SIGTERM', () => shutdown());
  process.once('SIGINT', () => shutdown());
  if (env.COLLECTOR_URL) {
    if (!configuredToken) throw new Error('COLLECTOR_TOKEN is required with an external collector');
    startApp(env.COLLECTOR_URL);
  } else startCollector();
  return { shutdown };
}
module.exports = { launch };
