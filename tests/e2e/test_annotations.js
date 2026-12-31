// test_annotations.js - A mark belongs to a point of a picture, and to that picture only.

import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import { TEST_CONFIG } from './test_config.js';
import { dropFiles, png, tempFolder } from './fixtures.js';

const WIDE = { name: 'a-wide.png', data: png(800, 200), type: 'image/png' };
const TALL = { name: 'b-tall.png', data: png(200, 800), type: 'image/png' };
const SMALL = { name: 'c-small.png', data: png(120, 90), type: 'image/png' };

test.describe('Annotations', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(TEST_CONFIG.viewerUrl);
  });

  const viewer = async (page, fn, arg) => page.evaluate(async ([src, a]) => {
    const { imageViewer } = await import('/src/viewers/image_viewer.js');
    return new Function('v', 'a', `return (${src})(v, a)`)(imageViewer, a);
  }, [fn.toString(), arg]);

  const open = async (page, files, index = 0) => {
    await dropFiles(page, files);
    await page.locator('.model-tile .fullscreen-btn').nth(index).click({ force: true });
    await expect(page.locator('.iv-nav-counter')).toHaveText(`${index + 1} / ${files.length}`);
  };

  // Screen position of a point given as fractions of the visible picture, worked
  // out here from CSS alone so the test does not trust the code it checks
  const onScreen = (page, fx, fy) => page.locator('#fullscreenViewer img').evaluate((img, [x, y]) => {
    const r = img.getBoundingClientRect();
    const turned = /rotate\((90|270)deg\)/.test(img.style.transform);
    const w = turned ? img.naturalHeight : img.naturalWidth;
    const h = turned ? img.naturalWidth : img.naturalHeight;
    const s = Math.min(r.width / w, r.height / h);
    return { x: r.left + (r.width - w * s) / 2 + x * w * s, y: r.top + (r.height - h * s) / 2 + y * h * s };
  }, [fx, fy]);

  // Draws a filled red box between two points of the picture
  const drawBox = async (page, from, to) => {
    if (!(await viewer(page, v => v.isAnnotationMode))) await page.keyboard.press('a');
    await expect(page.locator('.iv-anno-bar')).toBeVisible();
    await viewer(page, v => { const m = v._annotationModule; m.tool = 'rect'; m.color = '#ff0000'; m.lineWidth = 2; m.fillEnabled = true; m.fillOpacity = 1; });
    const p = await onScreen(page, ...from);
    const q = await onScreen(page, ...to);
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.move((p.x + q.x) / 2, (p.y + q.y) / 2);
    await page.mouse.move(q.x, q.y);
    await page.mouse.up();
  };

  // Exports through the real button; returns size and the red area as fractions
  const exportRed = async (page) => {
    await page.keyboard.press('e');
    const download = page.waitForEvent('download');
    await page.locator('.iv-export-download').click();
    const data = fs.readFileSync(await (await download).path()).toString('base64');
    await page.locator('.iv-export-close').click();
    return page.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(0, 0, c.width, c.height);
      let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 200 && data[i + 1] < 60 && data[i + 2] < 60) {
          const x = (i / 4) % c.width, y = Math.floor(i / 4 / c.width);
          x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
        }
      }
      return { width: c.width, height: c.height, red: x1 < 0 ? null : [x0 / c.width, y0 / c.height, (x1 + 1) / c.width, (y1 + 1) / c.height] };
    }, data);
  };

  const expectBox = (red, box) => {
    expect(red).not.toBeNull();
    red.forEach((v, i) => expect(Math.abs(v - box[i]), `edge ${i}: ${v} vs ${box[i]}`).toBeLessThan(0.02));
  };
  const strokes = page => viewer(page, v => v._annotationModule?.strokes.length ?? 0);

  const tryToLeave = page => page.evaluate(() => {
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  });

  for (const file of [WIDE, TALL, SMALL]) {
    test(`a mark exports where it was drawn: ${file.name}`, async ({ page }) => {
      await open(page, [file]);
      await drawBox(page, [0.2, 0.25], [0.5, 0.75]);
      const out = await exportRed(page);
      expect([out.width, out.height]).toEqual([file.data.readUInt32BE(16), file.data.readUInt32BE(20)]);
      expectBox(out.red, [0.2, 0.25, 0.5, 0.75]);
    });
  }

  test('a mark drawn while zoomed in exports where it was drawn', async ({ page }) => {
    await open(page, [WIDE]);
    for (let i = 0; i < 3; i++) await page.keyboard.press('+');
    await drawBox(page, [0.4, 0.4], [0.6, 0.6]);
    expectBox((await exportRed(page)).red, [0.4, 0.4, 0.6, 0.6]);
  });

  test('a mark stays on its spot when the picture is rotated', async ({ page }) => {
    await open(page, [WIDE]);
    await drawBox(page, [0.1, 0.2], [0.3, 0.6]);
    await viewer(page, v => v._rotate());
    const turned = await exportRed(page);
    expect([turned.width, turned.height]).toEqual([200, 800]);
    expectBox(turned.red, [0.4, 0.1, 0.8, 0.3]);     // quarter turn clockwise: (x, y) -> (1 - y, x)
    for (let i = 0; i < 3; i++) await viewer(page, v => v._rotate());
    expectBox((await exportRed(page)).red, [0.1, 0.2, 0.3, 0.6]);
  });

  test('undo still works after a rotation', async ({ page }) => {
    await open(page, [WIDE]);
    await drawBox(page, [0.1, 0.2], [0.3, 0.6]);
    await viewer(page, v => { v._annotationModule.clearAll(); v._rotate(); v._annotationModule.undo(); });
    expectBox((await exportRed(page)).red, [0.4, 0.1, 0.8, 0.3]);
  });

  test('marks stay with their picture', async ({ page }) => {
    await open(page, [WIDE, TALL]);
    await drawBox(page, [0.2, 0.25], [0.5, 0.75]);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.iv-nav-counter')).toHaveText('2 / 2');
    await expect.poll(() => strokes(page)).toBe(0);
    await page.keyboard.press('Control+z');           // undo must not bring the other picture's marks here
    expect(await strokes(page)).toBe(0);
    await drawBox(page, [0.1, 0.1], [0.9, 0.2]);
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 2');
    expect(await strokes(page)).toBe(1);
    expectBox((await exportRed(page)).red, [0.2, 0.25, 0.5, 0.75]);
  });

  test('marks on a rotated picture come back upright and in place', async ({ page }) => {
    await open(page, [WIDE, TALL]);
    await viewer(page, v => v._rotate());
    await drawBox(page, [0.4, 0.3], [0.8, 0.5]);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.iv-nav-counter')).toHaveText('2 / 2');
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 2');
    expectBox((await exportRed(page)).red, [0.3, 0.2, 0.5, 0.6]);
  });

  test('closing and reopening keeps the marks, shows them, and drawing still works', async ({ page }) => {
    await open(page, [WIDE, TALL]);
    await drawBox(page, [0.2, 0.25], [0.5, 0.75]);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator('#fullscreenOverlay')).toBeHidden();

    await page.locator('.model-tile .fullscreen-btn').nth(1).click({ force: true });
    await expect(page.locator('.iv-nav-counter')).toHaveText('2 / 2');
    expect(await strokes(page)).toBe(0);
    await page.keyboard.press('Escape');

    await page.locator('.model-tile .fullscreen-btn').nth(0).click({ force: true });
    await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 2');
    expect(await strokes(page)).toBe(1);
    await expect(page.locator('#fullscreenViewer .iv-annotation-canvas')).toBeVisible();
    await drawBox(page, [0.7, 0.25], [0.8, 0.75]);
    expect(await strokes(page)).toBe(2);
    expectBox((await exportRed(page)).red, [0.2, 0.25, 0.8, 0.75]);
  });

  test('leaving with unsaved marks warns, and not once they are exported', async ({ page }) => {
    await open(page, [WIDE, TALL]);
    expect(await tryToLeave(page)).toBe(false);
    await drawBox(page, [0.2, 0.25], [0.5, 0.75]);
    expect(await tryToLeave(page)).toBe(true);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.iv-nav-counter')).toHaveText('2 / 2');
    expect(await tryToLeave(page)).toBe(true);            // the marks are on the other picture
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 2');
    await exportRed(page);
    expect(await tryToLeave(page)).toBe(false);
    await drawBox(page, [0.6, 0.25], [0.7, 0.75]);
    expect(await tryToLeave(page)).toBe(true);
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+z');
    expect(await strokes(page)).toBe(0);
    expect(await tryToLeave(page)).toBe(false);           // nothing left to lose
  });

  test('marks in a folder that is no longer on the grid still warn', async ({ page }) => {
    await open(page, [WIDE]);
    await drawBox(page, [0.2, 0.25], [0.5, 0.75]);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator('#fullscreenOverlay')).toBeHidden();
    await dropFiles(page, [TALL]);
    await expect(page.locator('.model-tile .model-name, .model-tile .video-name').first()).toContainText('b-tall');
    expect(await tryToLeave(page)).toBe(true);
    await open(page, [WIDE]);
    expect(await strokes(page)).toBe(1);
  });

  test('exporting and moving on at once marks the exported picture as saved, not the next one', async ({ page }) => {
    await open(page, [WIDE, TALL]);
    await drawBox(page, [0.2, 0.25], [0.5, 0.75]);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.iv-nav-counter')).toHaveText('2 / 2');
    await drawBox(page, [0.2, 0.25], [0.5, 0.75]);
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 2');
    await page.keyboard.press('e');
    const download = page.waitForEvent('download');
    await expect(page.locator('.iv-export-download')).toBeVisible();
    // Hold the picture encoder until the next picture is open, as a huge one would
    await page.evaluate(async () => {
      const real = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (done, ...rest) { real.call(this, blob => setTimeout(done, 700, blob), ...rest); };
      document.querySelector('.iv-export-download').click();
      const { imageViewer } = await import('/src/viewers/image_viewer.js');
      imageViewer.navigate('next');
    });
    expect((await download).suggestedFilename()).toBe('a-wide_export.png');
    const saved = await viewer(page, v => [...v._annotationModule._pictures.values()].map(p => [p.asset.name, p.revision === p.savedRevision]));
    expect(saved).toEqual([['a-wide.png', true], ['b-tall.png', false]]);
  });

  test('a mark can be picked up and moved on a tall picture', async ({ page }) => {
    await open(page, [TALL]);
    await drawBox(page, [0.2, 0.2], [0.5, 0.3]);
    await viewer(page, v => { v._annotationModule.tool = 'select'; });
    const from = await onScreen(page, 0.35, 0.25);
    const to = await onScreen(page, 0.55, 0.65);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y);
    await page.mouse.up();
    expectBox((await exportRed(page)).red, [0.4, 0.6, 0.7, 0.7]);
  });

  test('line thickness in the export matches the screen', async ({ page }) => {
    await open(page, [{ name: 'huge.png', data: png(4000, 1000), type: 'image/png' }]);
    await page.keyboard.press('a');
    await expect(page.locator('.iv-anno-bar')).toBeVisible();
    await viewer(page, v => { const m = v._annotationModule; m.tool = 'line'; m.color = '#ff0000'; m.lineWidth = 8; });
    const p = await onScreen(page, 0.2, 0.5);
    const q = await onScreen(page, 0.8, 0.5);
    await page.mouse.move(p.x, p.y);
    await page.mouse.down();
    await page.mouse.move(q.x, q.y);
    await page.mouse.up();
    const shown = (await onScreen(page, 0, 1)).y - (await onScreen(page, 0, 0)).y;
    const { red } = await exportRed(page);
    expect(Math.abs((red[3] - red[1]) - 8 / shown)).toBeLessThan(0.006);
  });

  test('the agent gets each mark in picture coordinates, for every marked picture', async ({ page }) => {
    const tmp = tempFolder();
    const session = `anno-${Date.now()}`;
    const api = `${TEST_CONFIG.serverUrl}/api/control`;
    try {
      const files = [tmp.write('one.png', WIDE.data), tmp.write('two.png', TALL.data)];
      const show = () => fetch(`${api}/show`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ files, session, fullscreen: 0 }),
      });
      await page.goto(`${TEST_CONFIG.viewerUrl}?session=${session}`);
      await show();
      await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 2');
      await drawBox(page, [0.2, 0.25], [0.5, 0.75]);
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('.iv-nav-counter')).toHaveText('2 / 2');

      const state = await (await fetch(`${api}/state?session=${session}`)).json();
      expect(state.annotation.strokeCount).toBe(0);
      expect(state.annotatedFiles).toHaveLength(1);
      const [marked] = state.annotatedFiles;
      expect(marked).toMatchObject({ path: files[0], name: 'one.png', imageSize: { width: 800, height: 200 } });
      expect(marked.strokes).toHaveLength(1);
      const { type, start, end } = marked.strokes[0];
      expect(type).toBe('rect');
      [[start.x, 0.2], [start.y, 0.25], [end.x, 0.5], [end.y, 0.75]]
        .forEach(([got, want]) => expect(Math.abs(got - want)).toBeLessThan(0.01));

      // Passing over a marked picture before it has loaded must not give it another one's size
      await viewer(page, async v => {
        v.navigate('prev');
        for (let i = 0; i < 50 && v.model.name !== 'one.png'; i++) await Promise.resolve();
        await v.navigate('next');
      });
      await expect(page.locator('.iv-nav-counter')).toHaveText('2 / 2');
      const again = await (await fetch(`${api}/state?session=${session}`)).json();
      expect(again.annotatedFiles[0].imageSize).toEqual({ width: 800, height: 200 });

      // The same file, shown again after a refresh, is the same picture
      page.on('dialog', d => d.accept());
      await page.reload();
      await expect(page.locator('.model-tile')).toHaveCount(2);
      await page.locator('.model-tile .fullscreen-btn').nth(0).click({ force: true });
      await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 2');
      await drawBox(page, [0.2, 0.25], [0.5, 0.75]);
      await show();
      await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 2');
      await expect.poll(() => strokes(page)).toBe(1);

      // A new batch behind the open picture: the marks are still on screen, so still count
      const post = body => fetch(`${api}/show`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      await post({ files: [files[1]], session });
      await expect(page.locator('.model-tile')).toHaveCount(1);
      expect(await tryToLeave(page)).toBe(true);
      const behind = await (await fetch(`${api}/state?session=${session}`)).json();
      expect(behind.fullscreen).toMatchObject({ active: true, path: files[0] });
      expect(behind.annotatedFiles.map(f => f.path)).toEqual([files[0]]);

      // A regenerated file is a new picture: old marks would point at the wrong things
      fs.utimesSync(files[0], new Date(), new Date(Date.now() + 9000));
      await show();
      await expect(page.locator('.iv-nav-counter')).toHaveText('1 / 2');
      expect(await strokes(page)).toBe(0);
    } finally {
      tmp.remove();
    }
  });
});
