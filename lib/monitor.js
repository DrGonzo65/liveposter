const EventEmitter = require('events');
const KaleidescapeClient = require('./kaleidescape');
const PlexClient = require('./plex');
const JellyfinClient = require('./jellyfin');
const CatalogClient = require('./catalog-client');
const LibraryView = require('../collector/lib/library-view');
const Preferences = require('./display-preferences');
const path = require('path');

const RATING_EQUIVALENTS = {
  'TV-Y': 'G',
  'TV-Y7': 'G',
  'TV-G': 'G',
  'TV-PG': 'PG',
  'TV-14': 'PG-13',
  'TV-MA': 'R',
  'NOT RATED': 'NR',
  'UNRATED': 'NR',
  'UR': 'NR'
};

class MediaMonitor extends EventEmitter {
  constructor(config, options = {}) {
    super();
    this.config = config;
    this.currentState = {
      playing: false,
      source: null,
      content: null,
      lastChecked: null
    };

    this.kaleidescapeLibrary = [];
    this.plexLibrary = [];
    this.jellyfinLibrary = [];
    this.allLibraries = [];

    this.pollInterval = null;
    this.isPolling = false;

    this.catalog = options.catalog || new CatalogClient({
      url: config.collector?.url, token: config.collector?.token,
      dataDir: config.dataDir || path.join(__dirname, '../.cache')
    });
    this.preferences = options.preferences || new Preferences(config.dataDir || path.join(__dirname, '../.cache'));
    this.catalogHealth = { available: false };
    this.stopped = false;

    // Initialize clients
    this.initializeClients();
  }

  /** Is this media system switched on? Absent config means yes. */
  isEnabled(source) {
    return this.config.sources?.[source] !== false;
  }

  initializeClients() {
    if (this.kaleidescapeClient) this.kaleidescapeClient.disconnect();
    this.kaleidescapeClient = null;
    this.plexClient = null;
    this.jellyfinClient = null;
    // Kaleidescape
    if (this.isEnabled('kaleidescape') && this.config.kaleidescape?.playerHost) {
      this.kaleidescapeClient = new KaleidescapeClient(
        this.config.kaleidescape.playerHost,
        this.config.kaleidescape.port
      );

      // Socket errors are expected (player powered off, network blip). Absorb them
      // here so they can never surface as an uncaught 'error' event.
      this.kaleidescapeClient.on('error', (err) => {
        console.error('Kaleidescape client error (will retry on next poll):', err.message);
      });
    }

    // Plex
    if (this.isEnabled('plex') && this.config.plex?.url && this.config.plex?.token) {
      this.plexClient = new PlexClient(
        this.config.plex.url,
        this.config.plex.token
      );
    }

    // Jellyfin
    if (this.isEnabled('jellyfin') && this.config.jellyfin?.url && this.config.jellyfin?.apiKey) {
      this.jellyfinClient = new JellyfinClient(
        this.config.jellyfin.url,
        this.config.jellyfin.apiKey
      );
    }

  }

  applySnapshot(snapshot) {
    for (const source of ['kaleidescape', 'plex', 'jellyfin']) this[`${source}Library`] = snapshot.sources[source];
    this.isRebuilding = !!snapshot.rebuilding;
    this.rebuildCombinedLibrary();
  }

  async loadLibraries() {
    if (this.syncing) return this.syncing;
    this.syncing = (async () => {
      try {
        const snapshot = await this.catalog.snapshot();
        this.applySnapshot(snapshot);
        this.catalogHealth = { available: true, lastSuccess: new Date().toISOString(),
          sourceHealth: snapshot.sourceHealth || {},
          degraded: Object.values(snapshot.sourceHealth || {}).some(s => s.status === 'stale') };
      } catch (error) {
        this.catalogHealth = { available: false, error: error.message };
        console.error('Collector unavailable; retaining last catalog:', error.message);
      }
    })();
    try { await this.syncing; } finally { this.syncing = null; }
  }

  async start() {
    const cached = this.catalog.cached();
    if (cached) this.applySnapshot(cached);
    await this.loadLibraries();
    this.catalogTimer = setInterval(() => this.loadLibraries(), 10000);
    if (this.kaleidescapeClient) {
      try { await this.kaleidescapeClient.connect(); }
      catch { console.error('Playback player unavailable; catalog remains independent'); }
    }
    this.startPolling();
  }

  async activateSources() {
    this.initializeClients();
    if (this.kaleidescapeClient) {
      try { await this.kaleidescapeClient.connect(); } catch { /* playback retries on next poll */ }
    }
    await this.loadLibraries();
  }

  async configureCollector() {
    this.initializeClients();
    if (this.config.collector?.external) return;
    await this.catalog.request('POST', '/v1/config', {
      sources: this.config.sources, kaleidescape: this.config.kaleidescape,
      plex: this.config.plex, jellyfin: this.config.jellyfin,
      tmdb: this.config.tmdb, omdb: this.config.omdb
    });
  }

  async clearCacheAndReload() {
    if (this.isRebuilding) return false;
    this.isRebuilding = true;
    try {
      await this.catalog.request('POST', '/v1/refresh', {});
      await this.loadLibraries();
      return true;
    } finally { this.isRebuilding = false; }
  }

  async searchMovieAlternatives(title, year) {
    return this.catalog.request('POST', '/v1/metadata/search', { title, year });
  }

  async updateMovieMetadata(source, originalTitle, tmdbId, mediaType = 'movie') {
    const result = await this.catalog.request('POST', '/v1/metadata/match', { source, originalTitle, tmdbId, mediaType });
    await this.loadLibraries();
    return { ...result, movie: this.preferences.apply(result.movie) };
  }

  async toggleMovieSlideshow(source, title, enabled) {
    if (!['kaleidescape', 'plex', 'jellyfin'].includes(source)) throw new Error('Invalid source');
    const movie = this.getLibrary(source).find(m => m.title.toLowerCase().trim() === title.toLowerCase().trim());
    if (!movie) throw new Error('Movie not found in library');
    this.preferences.set(movie, enabled);
    return { success: true, movie: this.preferences.apply(movie) };
  }

  startPolling() {
    const interval = this.config.pollInterval || 10000; // Default 10 seconds
    console.log(`Starting polling every ${interval}ms`);

    this.pollInterval = setInterval(() => {
      this.checkAllSystems();
    }, interval);

    // Do initial check immediately
    this.checkAllSystems();
  }

  async checkAllSystems() {
    if (this.isPolling) return; // Prevent overlapping polls

    this.isPolling = true;

    try {
      // Priority order: Kaleidescape > Plex > Jellyfin
      let nowPlaying = null;

      // Check Kaleidescape
      if (this.kaleidescapeClient && this.isEnabled('kaleidescape')) {
        if (!this.kaleidescapeClient.connected) {
          console.log('Kaleidescape not connected, attempting to reconnect...');
          try {
            await this.kaleidescapeClient.connect();
          } catch (error) {
            console.error('Failed to reconnect to Kaleidescape:', error.message);
          }
        }

        if (this.kaleidescapeClient.connected) {
          this.kaleidescapeClient.getPlayStatus();
          const kState = this.kaleidescapeClient.getCurrentState();

          // Only on change - this fires every poll interval otherwise
          const kSummary = `${kState.playing}|${kState.contentTitle}`;
          if (kSummary !== this.lastKaleidescapeSummary) {
            this.lastKaleidescapeSummary = kSummary;
            console.log(`Kaleidescape state: playing=${kState.playing}, title=${kState.contentTitle}`);
          }

          if (kState.playing) {
            nowPlaying = {
              source: 'kaleidescape',
              playing: true,
              title: kState.contentTitle || 'Now Playing',
              type: kState.contentType || 'movie',
              thumb: kState.coverArt,
              coverUrl: kState.coverArt,
              playerState: kState.playStatus === '2' ? 'playing' : 'paused',
              duration: kState.titleLength || null,
              viewOffset: kState.playTime || null
            };
            console.log('Kaleidescape now playing detected:', nowPlaying.title);
          }
        }
      }

      // Check Plex if nothing playing on Kaleidescape
      if (!nowPlaying && this.plexClient && this.isEnabled('plex')) {
        const plexPlaying = await this.plexClient.getNowPlaying();
        if (plexPlaying) {
          nowPlaying = plexPlaying;
        }
      }

      // Check Jellyfin if nothing playing on Plex or Kaleidescape
      if (!nowPlaying && this.jellyfinClient && this.isEnabled('jellyfin')) {
        const jellyfinPlaying = await this.jellyfinClient.getNowPlaying();
        if (jellyfinPlaying) {
          nowPlaying = jellyfinPlaying;
        }
      }

      // Update state
      const previouslyPlaying = this.currentState.playing;

      if (nowPlaying) {
        // Enrich with full library metadata if available
        const enrichedContent = this.enrichPlayingContent(nowPlaying);

        this.currentState = {
          playing: true,
          source: nowPlaying.source,
          content: enrichedContent,
          lastChecked: new Date()
        };

        if (!previouslyPlaying) {
          this.emit('playbackStarted', this.currentState);
        } else {
          this.emit('stateChanged', this.currentState);
        }
      } else {
        this.currentState = {
          playing: false,
          source: null,
          content: null,
          lastChecked: new Date()
        };

        if (previouslyPlaying) {
          this.emit('playbackStopped', this.currentState);
        }
      }
    } catch (error) {
      console.error('Error checking systems:', error.message);
    } finally {
      this.isPolling = false;
    }
  }

  enrichPlayingContent(nowPlaying) {
    // Try to match the playing content to library metadata
    let library = [];

    switch (nowPlaying.source) {
      case 'kaleidescape':
        library = this.kaleidescapeLibrary;
        break;
      case 'plex':
        library = this.plexLibrary;
        break;
      case 'jellyfin':
        library = this.jellyfinLibrary;
        break;
    }

    if (library.length === 0) {
      console.log(`enrichPlayingContent: ${nowPlaying.source} library is empty`);
      return nowPlaying;
    }

    const normalize = (s) => (s || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, '') // strip punctuation
      .replace(/\s+/g, ' ')
      .trim();

    const title = normalize(nowPlaying.title);

    // Exact normalized match first
    let match = library.find(m => normalize(m.title) === title);

    // Fallback: one contains the other (handles "Frozen 2" vs "Frozen II" less likely, but catches prefixes)
    if (!match) {
      match = library.find(m => {
        const mt = normalize(m.title);
        return mt.startsWith(title) || title.startsWith(mt);
      });
    }

    if (!match) {
      console.log(`enrichPlayingContent: no match for "${nowPlaying.title}" in ${nowPlaying.source} library (${library.length} titles)`);
    }

    if (match) {
      // Merge playback info with full library metadata
      return {
        ...match,
        playing: true,
        playerState: nowPlaying.playerState,
        duration: nowPlaying.duration,
        viewOffset: nowPlaying.viewOffset
      };
    }

    // No match found, return original
    return nowPlaying;
  }

  getCurrentState() {
    return { ...this.currentState };
  }

  getLibrary(source = 'all', slideshowOnly = false) {
    let library = [];
    switch (source) {
      case 'kaleidescape':
        library = [...this.kaleidescapeLibrary];
        break;
      case 'plex':
        library = [...this.plexLibrary];
        break;
      case 'jellyfin':
        library = [...this.jellyfinLibrary];
        break;
      default:
        library = [...this.allLibraries];
    }

    library = library.map(movie => this.preferences.apply(movie));

    // Filter for slideshow if requested (only show movies not explicitly disabled)
    if (slideshowOnly) {
      library = library.filter(movie => movie.slideshowEnabled !== false);
    }

    return library;
  }

  /**
   * Resolve a movie's content rating to an MPAA bucket for filtering.
   *
   * Sources disagree about which field holds what:
   *   - Kaleidescape puts the MPAA code in `rating` ("R", "PG-13"), and encodes
   *     unrated content with an advisory equivalent ("NR-R", "NR-G").
   *   - Jellyfin puts a numeric CommunityRating in `rating` (6.7, 7.544) and the
   *     real content rating in `officialRating`.
   * Returns 'NR' when nothing usable is present.
   */
  normalizeRating(movie) {
    // Prefer explicit content-rating fields; ignore anything numeric (vote scores)
    const raw = [movie.officialRating, movie.contentRating, movie.rating].find(value => {
      if (value === undefined || value === null) return false;
      const text = String(value).trim();
      return text !== '' && Number.isNaN(Number(text));
    });

    if (!raw) return 'NR';

    let rating = String(raw).trim().toUpperCase();

    // "NR-R" means unrated with R-equivalent content; filter on the content level
    const advisory = rating.match(/^NR-(.+)$/);
    if (advisory) rating = advisory[1];

    return RATING_EQUIVALENTS[rating] || rating;
  }

  getRandomMovie(source = 'kaleidescape') {
    let library = this.getLibrary(source, true); // Only slideshow-enabled movies

    // Filter by allowed MPAA ratings
    if (this.config.allowedRatings && this.config.allowedRatings.length > 0) {
      const allowed = this.config.allowedRatings.map(r => String(r).trim().toUpperCase());
      library = library.filter(movie => allowed.includes(this.normalizeRating(movie)));
    }

    if (library.length === 0) return null;

    const randomIndex = Math.floor(Math.random() * library.length);
    return library[randomIndex];
  }

  stop() {
    console.log('Stopping media monitor...');
    this.stopped = true;
    if (this.catalogTimer) clearInterval(this.catalogTimer);

    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }

    if (this.kaleidescapeClient) {
      this.kaleidescapeClient.disconnect();
    }

    this.isPolling = false;
  }
}
MediaMonitor.prototype.rebuildCombinedLibrary = LibraryView.prototype.rebuildCombinedLibrary;
module.exports = MediaMonitor;
