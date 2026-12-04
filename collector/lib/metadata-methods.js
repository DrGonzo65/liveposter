module.exports = class MetadataMethods {
  async searchMovieAlternatives(title, year) {
    if (!this.tmdbClient) {
      throw new Error('TMDb client not initialized');
    }

    // Search TMDb for multiple alternative matches (movies and TV)
    const searchResults = await this.tmdbClient.searchMovieMultiple(title, year);

    if (!searchResults || searchResults.length === 0) {
      return [];
    }

    // Get full details for each result
    const enrichedResults = [];

    for (const result of searchResults) {
      try {
        const isTV = result.media_type === 'tv';

        // Get full details including tagline
        let details;
        if (isTV) {
          details = await this.tmdbClient.getTVDetails(result.id);
        } else {
          details = await this.tmdbClient.getMovieDetails(result.id);
        }

        // Fetch RT score
        let rottenTomatoes = null;
        if (this.omdbClient && details?.imdb_id) {
          try {
            const omdbData = await this.omdbClient.getMovieByImdbId(details.imdb_id);
            rottenTomatoes = omdbData?.rottenTomatoes || null;
          } catch (error) {
            // Ignore RT fetch errors, continue with other data
          }
        }

        enrichedResults.push({
          tmdbId: result.id,
          title: result.title,
          year: result.release_date ? result.release_date.substring(0, 4) : null,
          overview: result.overview || details?.overview,
          tagline: details?.tagline || null,
          posterUrl: this.tmdbClient.getPosterUrl(result.poster_path),
          posterUrlLarge: this.tmdbClient.getPosterUrl(result.poster_path, 'w780'),
          backdropUrl: result.backdrop_path ?
            `${this.tmdbClient.imageBaseUrl}w1280${result.backdrop_path}` : null,
          voteAverage: result.vote_average,
          rottenTomatoes: rottenTomatoes,
          imdbId: details?.imdb_id,
          mediaType: isTV ? 'tv' : 'movie'
        });
      } catch (error) {
        console.error(`Error enriching search result for ${result.title}:`, error.message);
        // Add basic result even if enrichment fails
        enrichedResults.push({
          tmdbId: result.id,
          title: result.title,
          year: result.release_date ? result.release_date.substring(0, 4) : null,
          overview: result.overview,
          tagline: null,
          posterUrl: this.tmdbClient.getPosterUrl(result.poster_path),
          posterUrlLarge: this.tmdbClient.getPosterUrl(result.poster_path, 'w780'),
          backdropUrl: result.backdrop_path ?
            `${this.tmdbClient.imageBaseUrl}w1280${result.backdrop_path}` : null,
          voteAverage: result.vote_average,
          rottenTomatoes: null,
          imdbId: null,
          mediaType: result.media_type || 'movie'
        });
      }
    }

    return enrichedResults;
  }

  async updateMovieMetadata(source, originalTitle, tmdbId, mediaType = 'movie', position = null) {
    if (!this.tmdbClient) {
      throw new Error('TMDb client not initialized');
    }

    // Get the library for the source
    let library = [];
    switch (source) {
      case 'kaleidescape':
        library = this.kaleidescapeLibrary;
        break;
      case 'plex':
        library = this.plexLibrary;
        break;
      case 'jellyfin':
        library = this.jellyfinLibrary;
        break;
      default:
        throw new Error('Invalid source');
    }

    // Find the movie by original title
    const movieIndex = position === null ? library.findIndex(m =>
      m.title.toLowerCase().trim() === originalTitle.toLowerCase().trim()
    ) : position;

    if (movieIndex < 0 || movieIndex >= library.length) {
      throw new Error('Movie not found in library');
    }

    const movie = library[movieIndex];

    // Fetch new metadata from TMDb (either movie or TV series)
    const isTV = mediaType === 'tv';
    const movieDetails = isTV ?
      await this.tmdbClient.getTVDetails(tmdbId) :
      await this.tmdbClient.getMovieDetails(tmdbId);

    if (!movieDetails) {
      throw new Error('Could not fetch movie details from TMDb');
    }

    // Fetch RT score
    let rottenTomatoes = null;
    if (this.omdbClient && movieDetails.imdb_id) {
      const omdbData = await this.omdbClient.getMovieByImdbId(movieDetails.imdb_id);
      rottenTomatoes = omdbData?.rottenTomatoes || null;
    }

    // Update the movie with new metadata
    const updatedMovie = {
      ...movie,
      tmdbId: movieDetails.id,
      mediaType: mediaType,
      ...(!isTV && Number.isInteger(movieDetails.runtime) && movieDetails.runtime > 0 && movieDetails.runtime <= 1440 ? { runtimeMinutes: movieDetails.runtime } : {}),
      overview: movieDetails.overview,
      tagline: movieDetails.tagline || null,
      imdbId: movieDetails.imdb_id || null,
      rottenTomatoes: rottenTomatoes,
      posterPath: movieDetails.poster_path,
      posterUrl: this.tmdbClient.getPosterUrl(movieDetails.poster_path),
      posterUrlLarge: this.tmdbClient.getPosterUrl(movieDetails.poster_path, 'w780'),
      backdropPath: movieDetails.backdrop_path,
      backdropUrl: movieDetails.backdrop_path ?
        `${this.tmdbClient.imageBaseUrl}w1280${movieDetails.backdrop_path}` : null,
      voteAverage: movieDetails.vote_average,
      releaseDate: movieDetails.release_date,
      popularity: movieDetails.popularity
    };

    // Stage a replacement so failed persistence cannot mutate the read view.
    const updatedLibrary = [...library];
    updatedLibrary[movieIndex] = updatedMovie;

    // Update cache
    this.cache.set(source, updatedLibrary);
    const reference = this.cache.identities?.references().find(r => r.source === source && r.position === movieIndex);
    if (!this.cache.save({ identityHints: reference ? [reference] : [] })) {
      this.cache.set(source, library);
      throw new Error('Could not persist metadata correction');
    }
    this[`${source}Library`] = updatedLibrary;
    this.revision++;

    // Update combined library
    this.rebuildCombinedLibrary();

    return {
      success: true,
      movie: updatedMovie
    };
  }

};
