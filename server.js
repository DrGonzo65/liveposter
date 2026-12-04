// Keep the existing node server.js / npm start / Docker command working.
require('dotenv').config();
require('./lib/launcher').launch();
