// test_server_security.js - Who may reach the server and the agent helper, and what they may read.
// Every check runs against both programs: they must be equally closed.

import { test, expect } from '@playwright/test';
import { spawn, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EVIL = 'https://evil.example';
const LIVE = 'https://dave-viewer.vercel.app';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// Raw http so the test controls Host and Origin (fetch forbids both)
function request(port, urlPath, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path: urlPath, method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const fileUrl = p => `/api/file?path=${encodeURIComponent(p)}`;

for (const program of ['helper', 'server']) {
  test.describe(`${program}: access`, () => {
    let child, port, dir, secret, shown;

    test.beforeAll(async () => {
      port = await freePort();
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dave-sec-')));
      secret = path.join(dir, 'secret.txt');
      shown = path.join(dir, 'shown.txt');
      fs.writeFileSync(secret, 'canary-secret');
      fs.writeFileSync(shown, 'canary-shown');
      child = program === 'helper'
        ? spawn('node', ['scripts/dave-helper.cjs', '--port', String(port)], { cwd: ROOT, stdio: 'ignore' })
        : spawn('node', ['scripts/server.cjs'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(port) } });
      await expect.poll(() => request(port, '/api/nothing').then(r => r.status, () => 0), { timeout: 15000 }).toBeGreaterThan(0);
    });

    test.afterAll(() => {
      child?.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    test('listens on this machine only', () => {
      const out = execFileSync('lsof', ['-nP', '-a', '-p', String(child.pid), '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8' });
      expect(out).toContain(`127.0.0.1:${port}`);
      expect(out).not.toContain(`*:${port}`);
    });

    test('serves only files that were shown', async () => {
      expect((await request(port, fileUrl(secret))).status).toBe(403);
      const show = await request(port, '/api/control/show', { method: 'POST', body: { files: [shown] } });
      expect(show.status).toBe(200);
      const ok = await request(port, fileUrl(shown));
      expect(ok.status).toBe(200);
      expect(ok.text).toBe('canary-shown');
      expect((await request(port, fileUrl(secret))).status).toBe(403);
      expect((await request(port, fileUrl('/etc/hosts'))).status).toBe(403);
    });

    test('answers Dave but no other website', async () => {
      await request(port, '/api/control/show', { method: 'POST', body: { files: [shown] } });
      const live = await request(port, fileUrl(shown), { headers: { Origin: LIVE } });
      expect(live.status).toBe(200);
      expect(live.headers['access-control-allow-origin']).toBe(LIVE);

      const evil = await request(port, fileUrl(shown), { headers: { Origin: EVIL } });
      expect(evil.status).toBe(403);
      expect(evil.headers['access-control-allow-origin']).toBeUndefined();
      expect(evil.text).not.toContain('canary');
    });

    test('refuses a foreign Host (DNS rebinding)', async () => {
      await request(port, '/api/control/show', { method: 'POST', body: { files: [shown] } });
      expect((await request(port, fileUrl(shown), { headers: { Host: 'evil.example' } })).status).toBe(403);
    });

    test('no web page can send commands, not even Dave', async () => {
      for (const origin of [EVIL, LIVE, `http://localhost:${port}`]) {
        for (const [route, body] of [['show', { files: [secret] }], ['annotate', {}], ['navigate', { action: 'next' }]]) {
          const res = await request(port, `/api/control/${route}`, { method: 'POST', headers: { Origin: origin }, body });
          expect(res.status, `${route} from ${origin}`).toBe(403);
        }
        expect((await request(port, '/api/control/state', { headers: { Origin: origin } })).status).toBe(403);
      }
      expect((await request(port, fileUrl(secret))).status).toBe(403);
    });

    test('a deleted file is a 404 and the program keeps running', async () => {
      const gone = path.join(dir, 'gone.txt');
      fs.writeFileSync(gone, 'x');
      await request(port, '/api/control/show', { method: 'POST', body: { files: [gone] } });
      fs.unlinkSync(gone);
      expect((await request(port, fileUrl(gone))).status).toBe(404);
      expect((await request(port, fileUrl(shown))).status).toBe(200);
    });

    test('bad input is a 400, not a crash', async () => {
      expect((await request(port, '/api/control/show', { method: 'POST', body: { files: [42] } })).status).toBe(400);
      expect((await request(port, '/api/control/show', { method: 'POST', body: null })).status).toBe(400);
      expect((await request(port, '/api/file')).status).toBe(400);
      expect((await request(port, fileUrl(shown))).status).toBe(200);
    });

    test('a liveness check does not swallow a command meant for the tab', async () => {
      const session = `probe-${program}`;
      // Reads the event stream for a moment, like curl --max-time or an opening tab
      const listen = headers => new Promise((resolve, reject) => {
        let text = '';
        const req = http.get({ host: '127.0.0.1', port, path: `/api/control/events?session=${session}`, headers }, res => {
          res.on('data', c => { text += c; });
          res.on('error', () => {});
          setTimeout(() => { req.destroy(); resolve(text); }, 400);
        });
        req.on('error', reject);
      });
      const show = await request(port, '/api/control/show', { method: 'POST', body: { files: [shown], session } });
      expect(JSON.parse(show.text).connected).toBe(false);
      expect(await listen({ Accept: '*/*' })).not.toContain('shown.txt');
      expect(await listen({ Accept: 'text/event-stream', Origin: LIVE })).toContain('shown.txt');
    });

    test('an impossible or locked path is a 404, and the program keeps running', async () => {
      const locked = path.join(dir, 'locked');
      fs.mkdirSync(locked);
      fs.writeFileSync(path.join(locked, 'a.txt'), 'x');
      fs.chmodSync(locked, 0o000);
      try {
        for (const file of [path.join(dir, 'x'.repeat(300)), path.join(locked, 'a.txt')]) {
          const res = await request(port, '/api/control/show', { method: 'POST', body: { files: [file] } });
          expect(res.status).toBe(404);
        }
        expect((await request(port, '/api/nothing')).status).toBe(404);
      } finally {
        fs.chmodSync(locked, 0o700);
      }
    });

    test('another website cannot listen in place of the tab', async () => {
      // What a browser sends for fetch(events, { mode: 'no-cors' }): no Origin at all
      for (const site of ['cross-site', 'same-site']) {
        const res = await request(port, '/api/control/events', { headers: { Accept: 'text/event-stream', 'Sec-Fetch-Site': site } });
        expect(res.status).toBe(403);
      }
    });

    test('supports seeking (byte ranges)', async () => {
      await request(port, '/api/control/show', { method: 'POST', body: { files: [shown] } });
      const part = await request(port, fileUrl(shown), { headers: { Range: 'bytes=7-9' } });
      expect([part.status, part.text, part.headers['content-range']]).toEqual([206, 'sho', 'bytes 7-9/12']);
      const tail = await request(port, fileUrl(shown), { headers: { Range: 'bytes=-5' } });
      expect([tail.status, tail.text]).toEqual([206, 'shown']);
      expect((await request(port, fileUrl(shown), { headers: { Range: 'bytes=99-' } })).status).toBe(416);
      const head = await request(port, fileUrl(shown), { method: 'HEAD' });
      expect([head.status, head.text, head.headers['content-length']]).toEqual([200, '', '12']);
    });

    if (program === 'server') {
      test('publishes the app, not the repository', async () => {
        for (const p of ['/', '/src/core/main.js', '/assets/favicon.png', '/dist/dave-skill.zip', '/docs/cloud-setup.html', '/dave_game.html']) {
          expect((await request(port, p)).status, p).toBe(200);
        }
        for (const p of ['/package.json', '/scripts/server.cjs', '/config/README.md', '/node_modules/express/package.json',
          '/.git/config', '/src/../package.json', '/src/%2e%2e/package.json', '/api/s3/buckets', '/api/gdrive/status', '/api/config/status']) {
          expect((await request(port, p)).status, p).toBe(404);
        }
      });
    }
  });
}
