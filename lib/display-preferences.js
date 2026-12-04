const fs = require('fs');
const path = require('path');
const key = movie => JSON.stringify([movie.source, String(movie.title).toLowerCase().trim(), String(movie.year || '')]);

class DisplayPreferences {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'display-preferences.json');
    this.values = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
  }
  apply(movie) {
    const enabled = this.values[key(movie)];
    return enabled === undefined ? movie : { ...movie, slideshowEnabled: enabled };
  }
  set(movie, enabled) {
    const next = { ...this.values, [key(movie)]: enabled };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
    this.values = next;
  }
}
module.exports = DisplayPreferences;
