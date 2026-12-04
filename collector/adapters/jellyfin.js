const axios = require('axios');
const identityFields = require('./identity-fields');
class JellyfinCatalog {
  constructor(url, apiKey) {
    this.url = url.replace(/\/$/, ''); // Remove trailing slash
    this.apiKey = apiKey;
    this.axios = axios.create({
      baseURL: this.url,
      timeout: 15000,
      headers: {
        'X-Emby-Token': apiKey
      }
    });
  }

  async getMovieLibrary() {
    try {
      // Get all libraries
      const librariesResponse = await this.axios.get('/Library/MediaFolders');
      const libraries = librariesResponse.data.Items;

      // Find movie libraries
      const movieLibraries = libraries.filter(lib =>
        lib.CollectionType === 'movies'
      );

      if (movieLibraries.length === 0) {
        return [];
      }

      // Get movies from first movie library
      const libraryId = movieLibraries[0].Id;
      const moviesResponse = await this.axios.get('/Items', {
        params: {
          ParentId: libraryId,
          IncludeItemTypes: 'Movie',
          Recursive: true,
          Fields: 'Overview,CommunityRating,OfficialRating,ProviderIds',
          SortBy: 'SortName',
          SortOrder: 'Ascending'
        }
      });

      const movies = moviesResponse.data.Items || [];

      return movies.map(movie => ({
        ...identityFields.jellyfin(movie),
        ...(Number.isFinite(movie.RunTimeTicks) && movie.RunTimeTicks > 0 && movie.RunTimeTicks <= 864000000000 ? { runtimeMinutes: Math.ceil(movie.RunTimeTicks / 600000000) } : {}),
        title: movie.Name,
        year: movie.ProductionYear,
        thumb: this.getImageUrl(movie.Id, 'Primary'),
        backdrop: this.getImageUrl(movie.Id, 'Backdrop'),
        rating: movie.CommunityRating,
        officialRating: movie.OfficialRating,
        summary: movie.Overview,
        source: 'jellyfin'
      }));
    } catch (error) {
      throw new Error('jellyfin inventory request failed');
    }
  }

  getImageUrl(itemId, imageType = 'Primary') {
    if (!itemId) return null;
    return `${this.url}/Items/${itemId}/Images/${imageType}?api_key=${this.apiKey}`;
  }

}
module.exports = JellyfinCatalog;
