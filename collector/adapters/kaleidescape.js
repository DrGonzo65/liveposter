class KaleidescapeCatalog {
  constructor(host) { this.host = host; this.movieLibrary = []; }
  getLibrary() { return [...this.movieLibrary]; }
  async loadMovieLibrary(serverHost) {
    if (!serverHost) serverHost = this.host;

    console.log('Loading Kaleidescape library from HTTP interface...');
    const axios = require('axios');

    try {
      const response = await axios.get(`http://${serverHost}/movies`, { timeout: 10000 });
      const html = response.data;
      if (typeof html !== 'string' || !/<table[\s>]/i.test(html)) throw new Error('Unrecognized library page');

      const movieRegex = /<tr class="movie_container"[^>]*selection_handle="([^"]+)"[^>]*>[\s\S]*?<td class="movie_title"><a[^>]*>([^<]+)<\/a><\/td>[\s\S]*?<td class="movie_genre">([^<]*)<\/td>[\s\S]*?<td class="movie_rating">([^<]*)<\/td>[\s\S]*?<td class="movie_director[^>]*>([^<]*)<\/td>[\s\S]*?<td class="movie_year">([^<]*)<\/td>/g;

      let match;
      const movies = [];
      while ((match = movieRegex.exec(html)) !== null) {
        const [, handle, title, genre, rating, director, year] = match;
        movies.push({
          handle: handle.trim(),
          title: title.trim(),
          genre: genre.trim(),
          rating: rating.trim(),
          director: director.trim(),
          year: year.trim(),
          source: 'kaleidescape'
        });
      }

      // Inventory remains usable when the control interface is offline.
      await require('../lib/kaleidescape-runtime').lookupRuntimes(serverHost, movies);

      console.log(`Parsed ${movies.length} movies from Kaleidescape HTTP interface`);
      this.movieLibrary = movies;
      return this.movieLibrary;

    } catch (error) {
      throw new Error('Kaleidescape inventory request failed');
    }
  }

}
module.exports = KaleidescapeCatalog;
