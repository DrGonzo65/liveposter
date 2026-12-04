const fs = require('fs');
const path = require('path');
module.exports = function loadConfig({ dataDir, env = process.env } = {}) {
  dataDir = dataDir || path.resolve('.cache');
  function envValue(name) {
    const filePath = env[`${name}_FILE`];

    if (filePath) {
      try {
        const value = fs.readFileSync(filePath, 'utf8').trim();
        return value;
      } catch (error) {
        // Fall back to the plain variable rather than starting up misconfigured
        console.error(`Could not read ${name}_FILE at ${filePath}: ${error.message}`);
      }
    }

    return env[name];
  }

  let persistentSettings = {};
  const file = path.join(dataDir, 'settings.json');
  if (fs.existsSync(file)) persistentSettings = JSON.parse(fs.readFileSync(file, 'utf8'));
  function sourceEnabled(name, envName) {
    const saved = persistentSettings.sources?.[name];
    if (typeof saved === 'boolean') return saved;

    const fromEnv = envValue(envName);
    if (fromEnv === undefined || fromEnv === '') return true;
    return !/^(false|0|no|off)$/i.test(String(fromEnv).trim());
  }

  // Configuration from environment variables (with persistent settings override)
  const config = {
    sources: {
      kaleidescape: sourceEnabled('kaleidescape', 'KALEIDESCAPE_ENABLED'),
      plex: sourceEnabled('plex', 'PLEX_ENABLED'),
      jellyfin: sourceEnabled('jellyfin', 'JELLYFIN_ENABLED')
    },
    kaleidescape: {
      // The player answers play-status queries; the server holds the movie library.
      // On an all-in-one system (e.g. Strato V) leave serverHost unset.
      playerHost: persistentSettings.kaleidescape?.playerHost || envValue('KALEIDESCAPE_PLAYER_HOST'),
      serverHost: persistentSettings.kaleidescape?.serverHost || envValue('KALEIDESCAPE_SERVER_HOST'),
      port: parseInt(persistentSettings.kaleidescape?.port || envValue('KALEIDESCAPE_PORT')) || 10000
    },
    plex: {
      url: persistentSettings.plex?.url || envValue('PLEX_URL'),
      token: persistentSettings.plex?.token || envValue('PLEX_TOKEN')
    },
    jellyfin: {
      url: persistentSettings.jellyfin?.url || envValue('JELLYFIN_URL'),
      apiKey: persistentSettings.jellyfin?.apiKey || envValue('JELLYFIN_API_KEY')
    },
    tmdb: {
      apiKey: persistentSettings.tmdb?.apiKey || envValue('TMDB_API_KEY'),
      readToken: persistentSettings.tmdb?.readToken || envValue('TMDB_READ_TOKEN')
    },
    omdb: {
      apiKey: persistentSettings.omdb?.apiKey || envValue('OMDB_API_KEY')
    },
    pollInterval: parseInt(persistentSettings.pollInterval || envValue('POLL_INTERVAL')) || 10000,
    slideshowInterval: parseInt(persistentSettings.slideshowInterval || envValue('SLIDESHOW_INTERVAL')) || 30000,
    displayScale: parseFloat(persistentSettings.displayScale || envValue('DISPLAY_SCALE')) || 1.0,
    allowedRatings: persistentSettings.allowedRatings || ['G', 'PG', 'PG-13', 'R', 'NC-17', 'NR']
  };


  return { ...config, dataDir };
};
