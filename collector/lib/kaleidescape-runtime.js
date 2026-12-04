const net = require('net');

// The web library uses 0-S_... handles; the control protocol needs 1.0-S_....
// Requests use a bounded pipeline and never change playback or the player UI.
function lookupRuntimes(host, movies, { port = 10000, timeout = 30000, connect = net.createConnection } = {}) {
  return new Promise(resolve => {
    const queue = movies.filter(m => typeof m.handle === 'string' && /^0-S_[A-Za-z0-9]+$/.test(m.handle));
    if (!host || !queue.length) return resolve();
    const pending = new Map(); let buffer = '', next = 0, finished = false;
    const socket = connect({ host, port });
    const timer = setTimeout(done, timeout);
    function done() { if (finished) return; finished = true; clearTimeout(timer); socket.destroy(); resolve(); }
    function fill() {
      for (let seq = 1; seq <= 5 && next < queue.length; seq++) {
        if (pending.has(seq)) continue;
        const movie = queue[next++]; pending.set(seq, { movie, remaining: null });
        socket.write(`01/${seq}/GET_CONTENT_DETAILS:1.${movie.handle}::\r\n`);
      }
      if (next === queue.length && pending.size === 0) done();
    }
    socket.on('connect', fill);
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 1024 * 1024) return done();
      let pos;
      while ((pos = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, pos).replace(/\r$/, ''); buffer = buffer.slice(pos + 1);
        const match = line.match(/^\d+\/(\d)\/(\d{3}):([^:]*):(.*)$/);
        if (!match) continue;
        const seq = Number(match[1]), request = pending.get(seq);
        if (!request) continue;
        if (match[2] !== '000') { pending.delete(seq); fill(); continue; }
        if (match[3] === 'CONTENT_DETAILS_OVERVIEW') {
          const count = Number(match[4].split(':', 1)[0]);
          if (!Number.isInteger(count) || count < 0 || count > 1000) return done();
          request.remaining = count;
          if (!count) { pending.delete(seq); fill(); }
        } else if (match[3] === 'CONTENT_DETAILS' && request.remaining !== null) {
          const value = match[4].match(/^\d+:Running_time:(\d+):/);
          if (value && Number(value[1]) > 0 && Number(value[1]) <= 1440) request.movie.runtimeMinutes = Number(value[1]);
          if (--request.remaining === 0) { pending.delete(seq); fill(); }
        }
      }
    });
    socket.on('error', done); socket.on('close', done);
  });
}
module.exports = { lookupRuntimes };
