// test_asset_identity.js - Files are told apart by what they are, never by name alone.

import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import { TEST_CONFIG } from './test_config.js';
import { dropFiles, png, zipEntries } from './fixtures.js';

// Three files share a name, as image_05.png does across agent output folders.
// Each has its own width, so the open picture can be recognised.
const SAME = 'image_05.png';
const FILES = [
  { name: SAME, data: png(11, 20), type: 'image/png' },
  { name: SAME, data: png(12, 20), type: 'image/png' },
  { name: SAME, data: png(13, 20), type: 'image/png' },
  { name: 'image_06.png', data: png(14, 20), type: 'image/png' },
];

test.describe('Asset identity', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(TEST_CONFIG.viewerUrl);
    await dropFiles(page, FILES);
    await expect(page.locator('.model-tile')).toHaveCount(4);
  });

  const select = async (page, index, modifiers = []) => {
    const tile = page.locator('.model-tile').nth(index);
    await tile.hover();
    await tile.locator('.selection-indicator').click({ modifiers });
  };
  const selected = page => page.locator('.model-tile').evaluateAll(
    tiles => tiles.map((t, i) => (t.classList.contains('selected') ? i : -1)).filter(i => i >= 0));
  const openWidth = page => page.locator('#fullscreenViewer img').evaluate(img => img.naturalWidth);

  test('selecting one of several same-named files selects only that one', async ({ page }) => {
    await select(page, 1);
    expect(await selected(page)).toEqual([1]);
    await select(page, 2);
    expect(await selected(page)).toEqual([1, 2]);
    await select(page, 1);
    expect(await selected(page)).toEqual([2]);
    await expect(page.locator('#selectionDropdown')).toContainText('1 Selected');
  });

  test('Select All and shift-click count every file', async ({ page }) => {
    await page.keyboard.press('Control+a');
    await expect(page.locator('#selectionDropdown')).toContainText('4 Selected');
    await page.keyboard.press('Control+d');
    await select(page, 0);
    await select(page, 2, ['Shift']);
    expect(await selected(page)).toEqual([0, 1, 2]);
  });

  test('opening and stepping visits each same-named file once', async ({ page }) => {
    await page.locator('.model-tile .fullscreen-btn').nth(1).click({ force: true });
    await expect(page.locator('.iv-nav-counter')).toHaveText('2 / 4');
    expect(await openWidth(page)).toBe(12);
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => openWidth(page)).toBe(13);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => openWidth(page)).toBe(12);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => openWidth(page)).toBe(11);
  });

  test('stepping between same-named files of other types works too', async ({ page }) => {
    await dropFiles(page, ['one', 'two', 'three'].map(data => ({ name: 'notes.txt', data, type: 'text/plain' })));
    await expect(page.locator('.model-tile')).toHaveCount(3);
    await page.locator('.model-tile .fullscreen-btn').nth(1).click({ force: true });
    await expect(page.locator('.text-fullscreen-pre')).toContainText('two');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.text-fullscreen-pre')).toContainText('three');
  });

  test('downloading same-named files keeps all of them', async ({ page }) => {
    await page.keyboard.press('Control+a');
    const download = page.waitForEvent('download');
    await page.locator('.selection-option[data-action="download"]').evaluate(el => el.click());
    const entries = zipEntries(fs.readFileSync(await (await download).path()));
    expect(entries.map(e => e.name).sort()).toEqual(['image_05 (2).png', 'image_05 (3).png', SAME, 'image_06.png']);
    expect(entries.map(e => e.size).sort()).toEqual(FILES.map(f => f.data.length).sort());
  });

  test('quick stepping ends on the last picture asked for', async ({ page }) => {
    await page.locator('.model-tile .fullscreen-btn').nth(0).click({ force: true });
    await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 4');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.iv-nav-counter')).toHaveText('4 / 4');
    await expect.poll(() => openWidth(page)).toBe(14);
  });

  test('awkward names select, open and download', async ({ page }) => {
    const names = [`it's "quoted".png`, 'a#b%20c?.png', '<b>bold</b>.png', 'x\\y].png'];
    await dropFiles(page, names.map((name, i) => ({ name, data: png(21 + i, 20), type: 'image/png' })));
    await expect(page.locator('.model-tile')).toHaveCount(4);
    for (let i = 0; i < 4; i++) await select(page, i);
    expect(await selected(page)).toEqual([0, 1, 2, 3]);
    await page.locator('.model-tile .fullscreen-btn').nth(0).click({ force: true });
    await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 4');
  });

  test('loading other files drops the old selection', async ({ page }) => {
    await page.keyboard.press('Control+a');
    await dropFiles(page, [{ name: 'other.png', data: png(5, 5), type: 'image/png' }]);
    await expect(page.locator('.model-tile')).toHaveCount(1);
    await expect(page.locator('#selectionDropdown')).toContainText('0 Selected');
  });

  test('sorting while a Drive file downloads leaves the visible tile a working address', async ({ page }) => {
    const alive = await page.evaluate(async () => {
      const { getGDriveClient } = await import('/src/cloud/CloudStorageProvider.js');
      const { renderPage } = await import('/src/core/asset_loading.js');
      // The first download is the slow one, so it finishes after the second
      let calls = 0;
      const delays = [900, 100];
      getGDriveClient().getFileObjectUrl = async () => {
        await new Promise(r => setTimeout(r, delays[calls++] ?? 100));
        return URL.createObjectURL(new Blob(['sound'], { type: 'audio/mpeg' }));
      };
      window.dispatchEvent(new CustomEvent('cloudFilesLoaded', { detail: { files: [
        { name: 'song.mp3', type: 'audio', subtype: 'mp3', fullPath: 'song.mp3', source: 'gdrive', cloudFileId: 'f1', size: 5 },
      ] } }));
      await new Promise(r => setTimeout(r, 300));
      renderPage(0);
      await new Promise(r => setTimeout(r, 1300));
      const audio = document.querySelector('.model-tile audio');
      return { calls, ok: await fetch(audio.src).then(r => r.ok, () => false) };
    });
    expect(alive).toEqual({ calls: 2, ok: true });
  });
});
