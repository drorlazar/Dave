// test_agent_files.js - Files an agent sends must behave like files the user opened.

import { test, expect } from '@playwright/test';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { TEST_CONFIG, TEST_PORT } from './test_config.js';
import { dropFiles, png, tempFolder, zipEntries } from './fixtures.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const API = `${TEST_CONFIG.serverUrl}/api/control`;

const post = async (route, body, base = API) => {
  const res = await fetch(`${base}/${route}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json()) };
};
const getState = async (session) => (await fetch(`${API}/state${session ? `?session=${session}` : ''}`)).json();

test.describe('Agent files', () => {
  let tmp, session, a, b, c;

  test.beforeEach(async ({ page }, info) => {
    tmp = tempFolder();
    session = `t${info.workerIndex}-${Date.now()}`;
    a = tmp.write('one/01.png', png(31, 20));
    b = tmp.write('one/02.png', png(32, 20));
    c = tmp.write('two/02.png', png(33, 20));
    await page.goto(`${TEST_CONFIG.viewerUrl}?session=${session}`);
  });
  test.afterEach(() => tmp.remove());

  const show = (files, extra = {}) => post('show', { files, session, ...extra });
  const tiles = page => page.locator('.model-tile');
  const openWidth = page => page.locator('#fullscreenViewer img').evaluate(img => img.naturalWidth);
  const downloadSelected = async (page) => {
    const download = page.waitForEvent('download', { timeout: 8000 });
    await page.locator('.selection-option[data-action="download"]').evaluate(el => el.click());
    const d = await download;
    return { name: d.suggestedFilename(), data: fs.readFileSync(await d.path()) };
  };

  test('Next shows the next picture', async ({ page }) => {
    await show([a, b, c], { fullscreen: 0 });
    await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 3');
    expect(await openWidth(page)).toBe(31);
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => openWidth(page)).toBe(32);
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => openWidth(page)).toBe(33);
  });

  test('downloads: one file as is, several as a full ZIP', async ({ page }) => {
    await show([a, b, c]);
    await expect(tiles(page)).toHaveCount(3);
    await tiles(page).first().hover();
    await tiles(page).first().locator('.selection-indicator').click();
    const single = await downloadSelected(page);
    expect(single.name).toBe('01.png');
    expect(single.data.equals(fs.readFileSync(a))).toBe(true);

    await page.keyboard.press('Control+a');
    const zip = zipEntries((await downloadSelected(page)).data);
    expect(zip.map(e => e.name).sort()).toEqual(['01.png', '02 (2).png', '02.png']);
    expect(zip.every(e => e.size > 0)).toBe(true);
  });

  test('a failed download is reported, not a silently short ZIP', async ({ page }) => {
    await show([a, b, c]);
    await expect(tiles(page)).toHaveCount(3);
    await page.waitForTimeout(500);
    fs.unlinkSync(b);
    await page.keyboard.press('Control+a');
    const zip = zipEntries((await downloadSelected(page)).data);
    expect(zip).toHaveLength(2);
    await expect(page.locator('.error-message')).toContainText('02.png');
  });

  test('text files open', async ({ page }) => {
    await show([tmp.write('notes.md', '# Hello agent')], { fullscreen: 0 });
    await expect(page.locator('.text-fullscreen-pre h1')).toHaveText('Hello agent');
  });

  test('clear: false adds to the batch, and re-sending a file does not duplicate it', async ({ page }) => {
    await show([a]);
    await expect(tiles(page)).toHaveCount(1);
    await show([b, c], { clear: false });
    await expect(tiles(page)).toHaveCount(3);
    await show([b], { clear: false });
    await page.waitForTimeout(400);
    await expect(tiles(page)).toHaveCount(3);
  });

  test('fullscreen opens the file at that position in the request', async ({ page }) => {
    const nine = tmp.write('09.png', png(39, 20));
    await show([nine, a], { fullscreen: 0 });
    await expect(page.locator('.iv-toolbar')).toBeVisible();
    await expect.poll(() => openWidth(page)).toBe(39);
  });

  test('an unsupported file does not shift the position', async ({ page }) => {
    await show([tmp.write('data.xyz', 'x'), b, a], { fullscreen: 1 });
    await expect(page.locator('.iv-toolbar')).toBeVisible();
    await expect.poll(() => openWidth(page)).toBe(32);
  });

  test('size and date are the real ones', async ({ page }) => {
    const file = tmp.write('big.txt', 'x'.repeat(2048));
    fs.utimesSync(file, new Date('2025-03-04T12:00:00Z'), new Date('2025-03-04T12:00:00Z'));
    await show([file]);
    await expect(page.locator('.file-info')).toContainText('2 KB');
    await expect(page.locator('.file-info')).toContainText('2025');
  });

  test('refresh keeps the batch until the user opens something else', async ({ page }) => {
    await show([a, b, c]);
    await expect(tiles(page)).toHaveCount(3);
    await page.reload();
    await expect(tiles(page)).toHaveCount(3);
    await expect.poll(() => page.locator('.image-preview img').first().evaluate(i => i.naturalWidth)).toBeGreaterThan(0);

    await dropFiles(page, [{ name: 'mine.png', data: png(5, 5), type: 'image/png' }]);
    await expect(tiles(page)).toHaveCount(1);
    await page.reload();
    await page.waitForTimeout(800);
    await expect(tiles(page)).toHaveCount(0);
  });

  test('a regenerated file shows its new contents', async ({ page }) => {
    await show([a], { fullscreen: 0 });
    await expect.poll(() => openWidth(page)).toBe(31);
    fs.writeFileSync(a, png(77, 20));
    fs.utimesSync(a, new Date(), new Date(Date.now() + 5000));
    await show([a], { fullscreen: 0 });
    await expect.poll(() => openWidth(page)).toBe(77);
  });

  test('each session gets only its own files and answers only for itself', async ({ page, context }) => {
    const other = await context.newPage();
    await other.goto(`${TEST_CONFIG.viewerUrl}?session=${session}-b`);
    await show([a]);
    await post('show', { files: [b, c], session: `${session}-b` });
    await expect(tiles(page)).toHaveCount(1);
    await expect(tiles(other)).toHaveCount(2);
    expect((await getState(session)).loaded.files.map(f => f.path)).toEqual([a]);
    expect((await getState(`${session}-b`)).loaded.files.map(f => f.path).sort()).toEqual([b, c].sort());
  });

  test('two tabs in one session: only the one in use gets the batch', async ({ page, context }) => {
    const second = await context.newPage();
    await second.goto(`${TEST_CONFIG.viewerUrl}?session=${session}`);
    await second.waitForTimeout(400);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForTimeout(200);
    await show([a, b]);
    await expect(tiles(page)).toHaveCount(2);
    await second.waitForTimeout(300);
    await expect(tiles(second)).toHaveCount(0);
  });

  test('a batch sent before Dave is open waits for it, and the agent gets the address', async ({ context }) => {
    const res = await post('show', { files: [a, b], session: `${session}-late` });
    expect(res.connected).toBe(false);
    expect(res.url).toBe(`http://localhost:${TEST_PORT}/?session=${session}-late`);
    const late = await context.newPage();
    await late.goto(res.url);
    await expect(tiles(late)).toHaveCount(2);
  });

  test('state says whether a file is open right now', async ({ page }) => {
    await show([a, b], { fullscreen: 0 });
    await expect(page.locator('.iv-toolbar')).toBeVisible();
    expect((await getState(session)).fullscreen).toMatchObject({ active: true, fileName: '01.png', path: a });
    await page.keyboard.press('Escape');
    await expect(page.locator('#fullscreenOverlay')).toBeHidden();
    expect((await getState(session)).fullscreen).toMatchObject({ active: false, fileName: null });
  });

  // Holds back one file, as a big picture on a slow disk would be
  const slowDown = (page, name, ms) => page.route(url => url.pathname === '/api/file' && url.search.includes(name), async route => {
    if (route.request().method() === 'GET') await new Promise(r => setTimeout(r, ms));
    await route.continue().catch(() => {});
  });

  test('a slow picture does not replace the newer one', async ({ page }) => {
    await slowDown(page, 'slow.png', 4500);
    await show([tmp.write('slow.png', png(41, 20))], { fullscreen: 0 });
    await show([b], { fullscreen: 0 });
    await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 1', { timeout: 8000 });
    await page.waitForTimeout(3000);
    expect(await openWidth(page)).toBe(32);
    expect((await getState(session)).fullscreen).toMatchObject({ active: true, path: b });
    await page.keyboard.press('Escape');
    await expect(page.locator('#fullscreenOverlay')).toBeHidden();
  });

  test('closing a slow picture and opening something else stays on that', async ({ page }) => {
    await slowDown(page, 'slow.png', 2500);
    const notes = tmp.write('notes.md', '# Second');
    await show([tmp.write('slow.png', png(41, 20)), notes]);
    await expect(tiles(page)).toHaveCount(2);
    await tiles(page).nth(1).locator('.fullscreen-btn').click({ force: true });
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');
    await expect(page.locator('#fullscreenOverlay')).toBeHidden();
    await tiles(page).nth(0).locator('.fullscreen-btn').click({ force: true });
    await expect(page.locator('.text-fullscreen-pre h1')).toHaveText('Second');
    await page.waitForTimeout(3000);
    await expect(page.locator('.text-fullscreen-pre h1')).toHaveText('Second');
    expect((await getState(session)).fullscreen).toMatchObject({ active: true, path: notes });
  });

  test('Next works while the first picture is still loading', async ({ page }) => {
    await slowDown(page, '01.png', 2000);
    await show([a, b], { fullscreen: 0 });
    await expect(page.locator('#fullscreenViewer img')).toBeAttached();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.iv-nav-counter')).toHaveText('2 / 2');
    await expect.poll(() => openWidth(page)).toBe(32);
    await page.waitForTimeout(2200);
    expect(await openWidth(page)).toBe(32);
    await expect(page.locator('.iv-toolbar')).toBeVisible();
    expect((await getState(session)).fullscreen).toMatchObject({ active: true, path: b });
  });

  test('after a helper restart, commands still go to the tab used last', async ({ page, context }) => {
    test.setTimeout(60000);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const base = `http://127.0.0.1:${port}/api/control`;
    const start = () => spawn('node', ['scripts/dave-helper.cjs', '--port', String(port), '--dave', TEST_CONFIG.viewerUrl], { cwd: ROOT, stdio: 'ignore' });
    const connected = p => p.evaluate(async () => (await import('/src/core/remote_control.js')).remoteControl.connected);
    let helper = start();
    try {
      await expect.poll(() => fetch(`${base}/state`).then(r => r.status, () => 0)).toBe(504);
      const others = [];
      const address = `${TEST_CONFIG.viewerUrl}?server=localhost:${port}`;
      await page.goto(address);
      for (let i = 0; i < 3; i++) { others.push(await context.newPage()); await others[i].goto(address); }
      for (const p of [page, ...others]) await expect.poll(() => connected(p)).toBe(true);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await page.waitForTimeout(200);

      // The other tabs come back last: the order must not decide who gets the files
      const control = (p, run) => p.evaluate(async src => new Function('c', src)((await import('/src/core/remote_control.js')).remoteControl), run);
      for (const p of others) await control(p, 'c.eventSource.close(); c.connected = false;');
      helper.kill();
      await expect.poll(() => connected(page)).toBe(false);
      helper = start();
      await expect.poll(() => connected(page), { timeout: 15000 }).toBe(true);
      for (const p of others) { await control(p, 'c._connect();'); await expect.poll(() => connected(p)).toBe(true); }
      await page.waitForTimeout(300);
      await post('show', { files: [a, b] }, base);
      await expect(tiles(page)).toHaveCount(2);
      for (const p of others) await expect(tiles(p)).toHaveCount(0);
    } finally {
      helper.kill();
    }
  });

  test('through the standalone helper, a picture can be stepped and exported', async ({ page }) => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const helper = spawn('node', ['scripts/dave-helper.cjs', '--port', String(port), '--dave', TEST_CONFIG.viewerUrl], { cwd: ROOT, stdio: 'ignore' });
    try {
      const base = `http://127.0.0.1:${port}/api/control`;
      await expect.poll(() => post('show', { files: [a, b], fullscreen: 0 }, base).then(r => r.status, () => 0)).toBe(200);
      await page.goto(`${TEST_CONFIG.viewerUrl}?server=localhost:${port}`);
      await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 2');
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => openWidth(page)).toBe(32);
      await page.keyboard.press('e');
      const download = page.waitForEvent('download', { timeout: 8000 });
      await page.locator('.iv-export-panel button', { hasText: /download/i }).first().click();
      expect(fs.statSync(await (await download).path()).size).toBeGreaterThan(50);
    } finally {
      helper.kill();
    }
  });
});
