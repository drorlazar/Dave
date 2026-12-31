const express = require('express');
const path = require('path');
const { createControl, LIVE_URL, LOCAL_ORIGINS } = require('./dave-helper.cjs');

const ROOT = path.join(__dirname, '..');

// Load environment variables from .env at project root (PORT, DAVE_HOST)
require('dotenv').config({ path: path.join(ROOT, '.env') });

const PORT = process.env.PORT || 7777;
// Only this computer by default. DAVE_HOST=0.0.0.0 shares the app itself with
// the network; the file and command API still answers this computer only.
const HOST = process.env.DAVE_HOST || '127.0.0.1';
const app = express();

// Handle favicon
app.get('/favicon.ico', (req, res) => res.sendStatus(204));

// File and command API, shared with the standalone helper
const control = createControl({
  allowedOrigins: [new URL(LIVE_URL).origin, ...LOCAL_ORIGINS],
  daveUrl: (session) => `http://localhost:${PORT}/${session && session !== 'default' ? `?session=${encodeURIComponent(session)}` : ''}`,
});
app.use((req, res, next) => { if (!control.handle(req, res)) next(); });

// URL rewriting middleware (preserve existing behavior)
// When index.html references "styles/styles.css", it becomes "/styles/styles.css"
// We need to map these to "/src/styles/styles.css"
app.use((req, res, next) => {
  if (!req.path.startsWith('/src/') && !req.path.startsWith('/assets/')) {
    const srcResources = ['/styles/', '/core/', '/handlers/', '/utils/', '/shared/', '/viewers/', '/workers/', '/cloud/'];
    for (const resource of srcResources) {
      if (req.path.startsWith(resource)) {
        req.url = '/src' + req.url;
        break;
      }
    }
  }
  next();
});

// Publish the app, never the whole repository. The vendored OpenReel editor
// (/vendor/openreel/) uses hash routing, so it needs no rewrites.
const staticOptions = {
  setHeaders: (res, filePath) => {
    // Set proper MIME types for font files not covered by express.static defaults
    const extraMimes = { '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject' };
    const mime = extraMimes[path.extname(filePath).toLowerCase()];
    if (mime) res.setHeader('Content-Type', mime);
  }
};
for (const folder of ['src', 'assets', 'vendor', 'docs', 'dist']) {
  app.use(`/${folder}`, express.static(path.join(ROOT, folder), staticOptions));
}
for (const page of ['index.html', 'landing.html', 'dave_game.html']) {
  app.get(page === 'index.html' ? ['/', '/index.html'] : `/${page}`, (req, res) => res.sendFile(path.join(ROOT, page)));
}

app.listen(PORT, HOST, () => {
  console.log(`DAVE server running at http://localhost:${PORT}/`);
  console.log(`Open http://localhost:${PORT}/ in your browser`);
});
