const he = require('he');
function sortKey(title) {
  return he.decode(String(title || ''))
    .replace(/^(the|a|an)\s+/i, '')
    .trim();
}

// Which copy to keep when the same film is in more than one system.
// Kaleidescape first: it supplies native high-resolution cover art.
const SOURCE_PRIORITY = { kaleidescape: 0, plex: 1, jellyfin: 2 };

/**
 * Identity for de-duplication: decoded title plus year.
 *
 * Deliberately NOT tmdbId. Every season of a series shares one TMDb id, so an
 * id-based key would collapse eight Seinfeld discs into one. Title-and-year
 * keeps "Seinfeld (Season 3)" and "(Season 4)" apart while still merging the
 * same film served by both Plex and Jellyfin.
 */
function dedupeKey(movie) {
  const title = he.decode(String(movie.title || '')).toLowerCase().replace(/[^a-z0-9]/g, '');
  return `${title}|${movie.year || ''}`;
}

// An entry that actually matched TMDb is worth more than a bare one
function isEnriched(movie) {
  return !!(movie.tmdbId && (movie.posterUrl || movie.posterUrlLarge));
}

class LibraryView {
  isEnabled(source) { return this.config.sources?.[source] !== false; }
  rebuildCombinedLibrary() {
    // A disabled system keeps its cached library but contributes nothing to the
    // display, so toggling one off takes effect without a restart
    const combined = [
      ...(this.isEnabled('kaleidescape') ? this.kaleidescapeLibrary : []),
      ...(this.isEnabled('plex') ? this.plexLibrary : []),
      ...(this.isEnabled('jellyfin') ? this.jellyfinLibrary : [])
    ];

    // Plex and Jellyfin commonly index the same files, so the same film arrives
    // twice. Keep one copy per title, preferring the better-sourced entry, but
    // remember every system it came from so the UI can show all of them.
    const best = new Map();
    for (const movie of combined) {
      const key = dedupeKey(movie);
      const group = best.get(key);

      if (!group) {
        best.set(key, { movie, sources: new Set([movie.source]) });
        continue;
      }

      group.sources.add(movie.source);

      const better = isEnriched(movie) !== isEnriched(group.movie)
        ? isEnriched(movie)
        : (SOURCE_PRIORITY[movie.source] ?? 99) < (SOURCE_PRIORITY[group.movie.source] ?? 99);

      if (better) group.movie = movie;
    }

    const merged = combined.length - best.size;
    if (merged !== this.lastMergedCount) {
      this.lastMergedCount = merged;
      if (merged > 0) {
        console.log(`Merged ${merged} title${merged === 1 ? '' : 's'} present in more than one system`);
      }
    }

    // Copy rather than tagging the originals: these objects are the same ones
    // held in the per-source arrays and written back to the metadata cache.
    this.allLibraries = [...best.values()]
      .map(({ movie, sources }) => ({
        ...movie,
        sources: [...sources].sort((a, b) =>
          (SOURCE_PRIORITY[a] ?? 99) - (SOURCE_PRIORITY[b] ?? 99))
      }))
      .sort((a, b) => sortKey(a.title).localeCompare(sortKey(b.title), undefined, {
        numeric: true,        // "Ocean's 8" before "Ocean's 11"
        sensitivity: 'base'
      }));

    return this.allLibraries;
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

    // Filter for slideshow if requested (only show movies not explicitly disabled)
    if (slideshowOnly) {
      library = library.filter(movie => movie.slideshowEnabled !== false);
    }

    return library;
  }

}
module.exports = LibraryView;
