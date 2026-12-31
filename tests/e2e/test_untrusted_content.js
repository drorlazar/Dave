// test_untrusted_content.js - File names, paths and file contents are data. They must never run as code.

import { test, expect } from '@playwright/test';
import { TEST_CONFIG } from './test_config.js';
import { dropFiles, png } from './fixtures.js';

const PNG = png(1, 1);

test.describe('Untrusted content', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(TEST_CONFIG.viewerUrl);
    await page.evaluate(() => { window.__pwned = 0; });
  });

  test('a crafted image name is shown as text in the info panel', async ({ page }) => {
    const name = `x"onmouseover="window.__pwned=1"><img src=x onerror=window.__pwned=1>.png`;
    await dropFiles(page, [{ name, data: PNG, type: 'image/png' }]);
    await page.locator('.model-tile .fullscreen-btn').first().click({ force: true });
    await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 1');
    await page.keyboard.press('i');
    const cell = page.locator('.iv-info-row span').nth(1);
    await expect(cell).toHaveText(name);
    await expect(cell).toHaveAttribute('title', name);
    await cell.hover();
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__pwned)).toBe(0);
  });

  test('Markdown links cannot carry handlers or script addresses', async ({ page }) => {
    const md = [
      '[good](https://example.com/a?b=1&c=2)',
      '[quote](https://example.com/"onfocus="window.__pwned=1"autofocus="")',
      '[script](javascript:window.__pwned=1)',
      '[hidden](JaVaScRiPt:window.__pwned=1)',
      '[data](data:text/html,<script>window.__pwned=1</script>)',
      '<img src=x onerror="window.__pwned=1">',
    ].join('\n\n');
    await dropFiles(page, [{ name: 'evil.md', data: md, type: 'text/markdown' }]);
    await page.locator('.model-tile .fullscreen-btn').first().click({ force: true });
    const pre = page.locator('.text-fullscreen-pre');
    await expect(pre).toContainText('good');
    const links = await pre.locator('a').evaluateAll(as => as.map(a => ({
      text: a.textContent, href: a.getAttribute('href'), attrs: a.getAttributeNames().sort(),
    })));
    expect(links.find(l => l.text === 'good').href).toBe('https://example.com/a?b=1&c=2');
    for (const l of links) {
      expect(l.href).toMatch(/^https:/);
      expect(l.attrs).toEqual(['class', 'href', 'rel', 'target']);
    }
    await expect(pre).toContainText('script');       // the words stay readable
    expect(await pre.locator('img, script').count()).toBe(0);
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__pwned)).toBe(0);
  });

  test('error messages are shown as text', async ({ page }) => {
    await page.evaluate(() => window.errorHandler.showNotification('<img src=x onerror=window.__pwned=1>', 'error'));
    await expect(page.locator('.error-message')).toHaveText('<img src=x onerror=window.__pwned=1>');
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => window.__pwned)).toBe(0);
  });

  test('a link cannot point Dave at a server that is not on this computer', async ({ page }) => {
    const asked = [];
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname.endsWith('.example')) { asked.push(url.href); return route.abort(); }
      return route.continue();
    });
    for (const server of ['evil.example', 'https://evil.example', 'localhost.evil.example:7778', 'localhost:1@evil.example', 'http.evil.example']) {
      await page.goto(`${TEST_CONFIG.viewerUrl}?server=${encodeURIComponent(server)}&file=/x.png`);
      await page.waitForTimeout(300);
    }
    expect(asked).toEqual([]);
  });
});
