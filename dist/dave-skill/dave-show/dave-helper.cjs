#!/usr/bin/env node
/**
 * dave-helper.cjs — Tiny standalone file server for Dave remote control.
 * Zero dependencies. Run this locally so Dave (on dave-viewer.vercel.app or localhost)
 * can load files from your disk and receive commands from Claude Code.
 *
 * Usage:
 *   node dave-helper.cjs                      # starts on port 7778
 *   node dave-helper.cjs --port 9000          # custom port
 *   node dave-helper.cjs --open /path/to/file # start + open Dave with file
 *
 * What it allows:
 *   - Only this computer can connect.
 *   - Only files passed to "show" (or --open) can be read, never the whole disk.
 *   - Only Dave's own pages can read them, and no web page can send commands.
 *
 * scripts/server.cjs uses the same handler, so both programs follow the same rules.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');

const LIVE_URL = 'https://dave-viewer.vercel.app/';
const LOCAL_ORIGINS = ['http://localhost:7777', 'http://127.0.0.1:7777'];
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const DEFAULT_SESSION = 'default';
const MAX_FILE_BYTES = 500 * 1024 * 1024;
const MAX_BODY_BYTES = 10 * 1024 * 1024;

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.tiff': 'image/tiff',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
  '.fbx': 'application/octet-stream', '.obj': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf', '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

/**
 * The file and command API.
 * @param {Object} options
 * @param {string[]} options.allowedOrigins - Origins of Dave pages that may read shown files
 * @param {(session: string) => string} options.daveUrl - Page to open for a session
 * @returns {{ handle: (req, res) => boolean, grant: (file: string) => string }}
 *   handle() returns false when the request is not for the API.
 */
function createControl({ allowedOrigins, daveUrl }) {
  const origins = new Set(allowedOrigins);
  const shownFiles = new Set();     // absolute paths an agent has shown
  const tabs = new Set();           // { res, session, clientId, lastActive }
  const activity = new Map();       // clientId -> lastActive, survives reconnects
  const queues = new Map();         // session -> commands waiting for a tab
  const pendingState = new Map();   // requestId -> { res, timeout }
  let commandId = 0;

  function grant(file) {
    const abs = path.resolve(file);
    shownFiles.add(abs);
    return abs;
  }

  // When a tab was last used, by its own account. This computer has one clock, so
  // tabs keep their order even after the helper restarts. Older pages do not say.
  function activeTime(value) {
    const time = value === null || value === undefined ? NaN : Number(value);
    return Number.isFinite(time) ? Math.min(time, Date.now()) : Date.now();
  }

  // The tab to talk to: the last focused one in this session
  function targetTab(session) {
    let best = null;
    for (const tab of tabs) {
      if (tab.session === session && (!best || tab.lastActive >= best.lastActive)) best = tab;
    }
    return best;
  }

  function send(session, command) {
    const payload = { id: ++commandId, ...command, session, timestamp: Date.now() };
    const tab = targetTab(session);
    if (tab) {
      tab.res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } else {
      // A batch that replaces everything makes earlier waiting commands pointless
      const waiting = command.type === 'show' && command.clear ? [] : (queues.get(session) || []);
      queues.set(session, [...waiting, payload]);
    }
    return { id: payload.id, connected: !!tab };
  }

  function openEvents(req, res, url) {
    const session = url.searchParams.get('session') || DEFAULT_SESSION;
    const clientId = url.searchParams.get('client');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    res.write('\n');

    // A browser tab asks for an event stream. Anything else (curl checking that the
    // helper runs) is not a tab, and must not take commands waiting for one.
    if (!(req.headers.accept || '').includes('text/event-stream')) return;

    const known = clientId ? activity.get(clientId) : undefined;
    const lastActive = known ?? activeTime(url.searchParams.get('active'));
    if (clientId) activity.set(clientId, lastActive);
    const tab = { res, session, clientId, lastActive };
    tabs.add(tab);

    for (const payload of queues.get(session) || []) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    queues.delete(session);
    req.on('close', () => tabs.delete(tab));
  }

  function serveFile(req, res, url) {
    const requested = url.searchParams.get('path');
    if (!requested) return json(res, 400, { error: 'path parameter required' });
    const abs = path.resolve(requested);
    if (!shownFiles.has(abs)) {
      return json(res, 403, { error: 'This file was not shown to Dave. Send it with POST /api/control/show first.' });
    }

    fs.open(abs, 'r', (openError, fd) => {
      if (openError) return json(res, 404, { error: 'File not found' });
      fs.fstat(fd, (statError, stat) => {
        const refuse = (status, error, headers) => {
          fs.close(fd, () => {});
          json(res, status, { error }, headers);
        };
        if (statError || !stat.isFile()) return refuse(400, 'Not a file');
        if (stat.size > MAX_FILE_BYTES) return refuse(413, 'File too large (500MB max)');

        const headers = {
          'Content-Type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-cache',
          'Accept-Ranges': 'bytes',
          'Last-Modified': stat.mtime.toUTCString(),
          // The same exact time that "show" reports; Last-Modified has whole seconds only
          'X-Dave-Modified': String(Math.round(stat.mtimeMs)),
          'Access-Control-Expose-Headers': 'X-Dave-Modified',
        };
        // An SVG opened on its own must not run as a page. (Not for PDFs: Chrome's viewer refuses a sandbox.)
        if (headers['Content-Type'] === MIME['.svg']) headers['Content-Security-Policy'] = 'sandbox';
        let start = 0;
        let end = stat.size - 1;
        let status = 200;
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        if (range && (range[1] || range[2])) {
          if (range[1]) {
            start = Number(range[1]);
            if (range[2]) end = Math.min(Number(range[2]), end);
          } else {
            start = Math.max(0, stat.size - Number(range[2]));
          }
          if (start > end) return refuse(416, 'Range not satisfiable', { 'Content-Range': `bytes */${stat.size}` });
          status = 206;
          headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
        }
        headers['Content-Length'] = Math.max(0, end - start + 1);
        res.writeHead(status, headers);
        if (req.method === 'HEAD' || stat.size === 0) {
          fs.close(fd, () => {});
          return res.end();
        }
        const stream = fs.createReadStream(null, { fd, start, end });
        stream.on('error', () => res.destroy());
        res.on('close', () => stream.destroy());
        stream.pipe(res);
      });
    });
  }

  function show(res, data, session) {
    const { files, fullscreen, clear } = data;
    if (!Array.isArray(files) || files.length === 0 || !files.every(f => typeof f === 'string' && f)) {
      return json(res, 400, { error: 'files must be a list of file paths' });
    }
    const meta = [];
    for (const f of files) {
      const abs = path.resolve(f);
      let stat = null;
      try { stat = fs.statSync(abs); } catch { /* missing, locked or impossible path */ }
      if (!stat) return json(res, 404, { error: `File not found: ${f}` });
      if (!stat.isFile()) return json(res, 400, { error: `Not a file: ${f}` });
      meta.push({ path: abs, size: stat.size, lastModified: Math.round(stat.mtimeMs) });
    }
    meta.forEach(m => grant(m.path));
    const sent = send(session, {
      type: 'show', files: meta.map(m => m.path), meta, fullscreen: fullscreen ?? -1, clear: clear ?? true,
    });
    json(res, 200, {
      ok: true, commandId: sent.id, fileCount: meta.length,
      connected: sent.connected, url: daveUrl(session),
    });
  }

  function reportState(res, session) {
    if (!targetTab(session)) {
      return json(res, 504, { error: `Dave is not open. Open ${daveUrl(session)}` });
    }
    const requestId = ++commandId;
    const timeout = setTimeout(() => {
      pendingState.delete(requestId);
      json(res, 504, { error: 'Browser did not respond in time' });
    }, 5000);
    pendingState.set(requestId, { res, timeout });
    send(session, { type: 'report_state', requestId });
  }

  function handlePost(res, route, data) {
    const session = typeof data.session === 'string' && data.session ? data.session : DEFAULT_SESSION;
    switch (route) {
      case 'show':
        return show(res, data, session);
      case 'annotate': {
        const sent = send(session, { type: 'annotate', fileIndex: data.fileIndex, tool: data.tool, color: data.color });
        return json(res, 200, { ok: true, commandId: sent.id, connected: sent.connected });
      }
      case 'navigate': {
        if (typeof data.action !== 'string' || !data.action) return json(res, 400, { error: 'action is required' });
        const sent = send(session, { type: 'navigate', action: data.action });
        return json(res, 200, { ok: true, commandId: sent.id, connected: sent.connected });
      }
      case 'focus':
        for (const tab of tabs) {
          if (data.client && tab.clientId === data.client) {
            tab.lastActive = activeTime(data.active);
            activity.set(tab.clientId, tab.lastActive);
          }
        }
        return json(res, 200, {});
      case 'state-report': {
        const pending = pendingState.get(data.requestId);
        if (pending) {
          clearTimeout(pending.timeout);
          pendingState.delete(data.requestId);
          json(pending.res, 200, data.state);
        }
        return json(res, 200, {});
      }
      default:
        return json(res, 404, { error: 'Not found' });
    }
  }

  function handle(req, res) {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { json(res, 400, { error: 'Bad URL' }); return true; }
    if (!url.pathname.startsWith('/api/')) return false;

    // Only this computer, and only under its own name (a foreign Host is DNS rebinding)
    const host = req.headers.host || '';
    if (!LOOPBACK_ADDRESSES.has(req.socket.remoteAddress) || !LOOPBACK_HOSTS.has(host.replace(/:\d+$/, ''))) {
      json(res, 403, { error: 'Dave only answers this computer' });
      return true;
    }

    const origin = req.headers.origin;
    if (origin) {
      if (!origins.has(origin) && origin !== `http://${host}`) {
        json(res, 403, { error: 'This website may not use the Dave helper' });
        return true;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Range',
      });
      res.end();
      return true;
    }

    const isRead = req.method === 'GET' || req.method === 'HEAD';
    if (url.pathname === '/api/file' && isRead) { serveFile(req, res, url); return true; }
    if (url.pathname === '/api/control/events' && req.method === 'GET') {
      // Another website can ask without naming itself (a no-cors request has no Origin).
      // It could not read the answer, but it would take commands meant for Dave's tab.
      const site = req.headers['sec-fetch-site'];
      if (!origin && site && site !== 'same-origin') {
        json(res, 403, { error: 'This website may not use the Dave helper' });
        return true;
      }
      openEvents(req, res, url);
      return true;
    }

    const route = url.pathname.startsWith('/api/control/') ? url.pathname.slice('/api/control/'.length) : null;

    // Commands come from agents on the command line. Browsers always identify
    // themselves with one of these headers, so no page can send one, Dave included.
    const fromBrowser = !!(origin || req.headers['sec-fetch-site']);
    if (fromBrowser && ['show', 'annotate', 'navigate', 'state'].includes(route)) {
      json(res, 403, { error: 'Web pages cannot send commands to Dave' });
      return true;
    }

    if (route === 'state' && req.method === 'GET') {
      reportState(res, url.searchParams.get('session') || DEFAULT_SESSION);
      return true;
    }
    if (route && req.method === 'POST') {
      readJson(req, res, data => handlePost(res, route, data));
      return true;
    }
    json(res, 404, { error: 'Not found' });
    return true;
  }

  return { handle, grant };
}

function readJson(req, res, done) {
  const chunks = [];
  let size = 0;
  req.on('data', chunk => {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  });
  req.on('end', () => {
    if (size > MAX_BODY_BYTES) return json(res, 413, { error: 'Request too large' });
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* reported below */ }
    if (!data || typeof data !== 'object') return json(res, 400, { error: 'Invalid JSON' });
    done(data);
  });
}

function json(res, status, obj, headers = {}) {
  if (res.writableEnded || res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(obj ?? null));
}

module.exports = { createControl, LIVE_URL, LOCAL_ORIGINS };

// ---------------------------------------------------------------------------
// Start (only when run directly)
// ---------------------------------------------------------------------------
if (require.main === module) {
  const args = process.argv.slice(2);
  const getArg = (flag, fallback) => {
    const idx = args.indexOf(flag);
    return idx === -1 || args[idx + 1] === undefined ? fallback : args[idx + 1];
  };
  const PORT = Number(getArg('--port', 7778));
  const OPEN_FILE = getArg('--open', null);
  const DAVE_URL = getArg('--dave', LIVE_URL);

  const daveUrl = (session) => {
    const url = new URL(DAVE_URL);
    url.searchParams.set('server', `localhost:${PORT}`);
    if (session && session !== DEFAULT_SESSION) url.searchParams.set('session', session);
    return url.href;
  };
  const control = createControl({
    allowedOrigins: [new URL(LIVE_URL).origin, new URL(DAVE_URL).origin, ...LOCAL_ORIGINS],
    daveUrl,
  });

  const server = http.createServer((req, res) => {
    if (!control.handle(req, res)) json(res, 404, { error: 'Not found' });
  });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Dave helper running at http://localhost:${PORT} (this computer only)`);
    console.log(`Dave UI: ${daveUrl()}`);
    console.log('');
    console.log('Commands:');
    console.log(`  curl -X POST http://localhost:${PORT}/api/control/show -H 'Content-Type: application/json' -d '{"files":["/path/to/file.png"]}'`);
    console.log(`  curl http://localhost:${PORT}/api/control/state`);

    if (OPEN_FILE) {
      const url = new URL(daveUrl());
      url.searchParams.set('file', control.grant(OPEN_FILE));
      console.log(`\nOpening: ${url.href}`);
      // No shell: a file name must never be read as a command
      const { spawn } = require('child_process');
      const [cmd, cmdArgs] = process.platform === 'darwin' ? ['open', []]
        : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler']]
        : ['xdg-open', []];
      spawn(cmd, [...cmdArgs, url.href], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    }
  });
}
