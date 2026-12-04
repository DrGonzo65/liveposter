// One synchronous storage interface across the existing Node 18 floor and newer
// runtimes. No native binding is loaded when node:sqlite is available.
let Driver;
try { Driver = require('node:sqlite').DatabaseSync; }
catch (error) {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE' && error.code !== 'MODULE_NOT_FOUND') throw error;
}
if (!Driver) {
  try { Driver = require('better-sqlite3'); }
  catch {
    throw new Error('SQLite driver unavailable. Run npm ci (with native build tools if required), or use the bundled Docker image.');
  }
}
module.exports = filename => new Driver(filename);
