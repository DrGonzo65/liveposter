const axios = require('axios');
const identityFields = require('./identity-fields');
class PlexCatalog {
  constructor(url, token) {
    this.url = url.replace(/\/$/, ''); // Remove trailing slash
    this.token = token;

    this.axios = axios.create({
      baseURL: this.url,
      timeout: 15000,
      params: {
        'X-Plex-Token': token
      },
      headers: {
        'Accept': 'application/json',
        'X-Plex-Client-Identifier': 'liveposter',
        'X-Plex-Product': 'LivePoster',
        'X-Plex-Version': '1.0'
      }
    });
  }

  async getLibraries() {
    try {
      const response = await this.axios.get('/library/sections');
      return response.data.MediaContainer?.Directory || [];
    } catch (error) {
      throw new Error('plex inventory request failed');
    }
  }

  async getMovieLibrary() {
    try {
      const libraries = await this.getLibraries();
      const movieLibrary = libraries.find(lib => lib.type === 'movie');

      if (!movieLibrary) {
        return [];
      }

      const response = await this.axios.get(`/library/sections/${movieLibrary.key}/all`, { params: { includeGuids: 1 } });
      const movies = response.data;

      if (!movies || !movies.MediaContainer || !movies.MediaContainer.Metadata) {
        return [];
      }

      return movies.MediaContainer.Metadata.map(movie => ({
        ...identityFields.plex(movie),
        ...(Number.isFinite(movie.duration) && movie.duration > 0 && movie.duration <= 86400000 ? { runtimeMinutes: Math.ceil(movie.duration / 60000) } : {}),
        title: movie.title,
        year: movie.year,
        thumb: this.getImageUrl(movie.thumb),
        art: this.getImageUrl(movie.art),
        rating: movie.rating,
        summary: movie.summary,
        source: 'plex'
      }));
    } catch (error) {
      throw new Error('plex inventory request failed');
    }
  }

  getImageUrl(path) {
    if (!path) return null;
    return `${this.url}${path}?X-Plex-Token=${this.token}`;
  }

}
module.exports = PlexCatalog;
