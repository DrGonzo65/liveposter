const fs = require('fs');
module.exports = function readToken(env = process.env, name = 'COLLECTOR_TOKEN') {
  return env[`${name}_FILE`]
    ? fs.readFileSync(env[`${name}_FILE`], 'utf8').trim()
    : env[name];
};
