# Dave Foundation Implementation Plan

Date: 2026-12-31. Project: Dave (no-build ES modules, Express dev server, zero-dependency agent helper).

**Goal:** Close the security holes, then make file identity, agent-sent files and annotations correct, so the review loop can be built on top.

**Architecture:** One request handler (`scripts/dave-helper.cjs`) serves both the standalone helper and `scripts/server.cjs`. One module (`src/core/asset.js`) owns what a file is: its ID, its URL and its bytes. Annotations are stored in image coordinates, per asset.

**Tech Stack:** Vanilla JS, Express 4, Playwright.

**Spec:** `plans/dave-top-to-bottom-review_2026-12-31.md`, build-order steps 1 to 4.

## Global Constraints

- No build tools, no framework, no emoji in product code or UI.
- The helper stays a single file with zero dependencies.
- The new helper must work with the Dave page that is live today, and the new page with an old helper.
- Work stays uncommitted until Dror asks. Nothing is deployed.
- User-facing changes get a release-log entry in `src/cloud/SettingsModal.js`.

## Decisions

- **Reach:** the file and command API answers only on loopback, only to a loopback `Host`.
- **Who may read:** pages from `https://dave-viewer.vercel.app`, `http://localhost:7777`, `http://127.0.0.1:7777`, the `--dave` origin, or the server's own origin. Never `*`.
- **Who may command:** `show`, `annotate`, `navigate` and `state` are refused when a browser `Origin` is present. Agents use curl; Dave's page never sends these.
- **What may be read:** only files an agent has passed to `show` (or `--open`). A path in a link grants nothing, so the `?file=` link form in the skill docs is replaced by `show` plus opening Dave.
- **Old routes:** `/api/s3`, `/api/gdrive`, `/api/config` and their two SDK dependencies are removed. A full search found no callers.
- **Static files:** an allowlist of public folders replaces serving the repo root.
- **Asset ID:** `source:location`, with `#2`, `#3` for repeats in one batch. Stable when the same folder is loaded again.
- **Agent session:** optional `session` name on every command and as `?session=` on the page. A command goes to one tab: the last focused one in that session.
- **Refresh:** the tab remembers its last agent batch in `sessionStorage`.
- **Annotations:** 0..1 across the visible picture, not the letterboxed element. Kept per asset ID and modified date. Rotating the picture rotates them.

## Review Focus

1. Two files with the same name in a ZIP: both must be there.
2. An agent re-sends a path after regenerating the file: the new picture must show, without old annotations.
3. Fast Next, Next: the last picture requested wins.
4. File names with quotes, `#`, `%`, spaces and angle brackets: open, select and download normally.
5. A shown file deleted before Dave reads it: a clear error, and the helper keeps running.

---

### Task 1: One hardened handler for server and helper

**Files:** Modify `scripts/dave-helper.cjs`, `scripts/server.cjs`, `package.json`, `package-lock.json`, `config/README.md`. Delete `scripts/routes/`. Test: `tests/e2e/test_server_security.js`.

**Produces:** `createControl({ allowedOrigins: string[] }) -> { handle(req, res): boolean, grant(path): string }`. `handle` returns true when it answered.

- [x] Failing tests: evil `Origin` gets 403 and no CORS header; foreign `Host` gets 403; a file not shown gets 403, then 200 after `show`; `show` with any `Origin` gets 403; both listeners bind to `127.0.0.1`; `/package.json`, `/scripts/server.cjs`, `/config/README.md` get 404; `/api/s3/buckets` gets 404; a deleted file gets 404 and the helper still answers.
- [x] Implement, run, pass.

### Task 2: File names and Markdown are text, never code

**Files:** Create `src/utils/escapeHtml.js` (`escapeHtml(value): string`, escapes `& < > " '`). Modify `TextHandler.js`, `image_viewer.js`, `errorHandler.js`, `asset_loading.js`, `CloudBrowserModal.js`, `SettingsModal.js`, `tree_folder_view.js`, `model_inspector.js`, `Model3DHandler.js`, `dave_debug.js`, `remote_control.js`. Test: `tests/e2e/test_untrusted_content.js`.

- [x] Failing tests: a crafted file name plus `I` runs nothing and shows literally; a crafted Markdown link has no event attributes; `javascript:` links are not links; `?server=` with a non-loopback host is ignored.
- [x] Implement, run, pass.

### Task 3: Asset identity

**Files:** Create `src/core/asset.js`. Modify `asset_loading.js`, `ui.js`, `openreel_bridge.js`, `image_viewer.js`. Test: `tests/e2e/test_asset_identity.js`.

**Produces:** `assignAssetIds(models): models`, `findAsset(models, id)`, `resolveAssetUrl(model): Promise<{url, release()}>`, `readAssetBlob(model): Promise<Blob>`, `uniqueNames(models): string[]`. Tiles carry `data-asset-id`; `data-model-name` stays.

- [x] Failing tests, four files with three sharing a name: clicking tile 2 selects tile 2 only; Select All selects 4; Next moves 1, 2, 3, 4; the ZIP holds 4 entries.
- [x] Implement, run, pass.

### Task 4: Agent files behave like any other file

**Files:** Modify `remote_control.js`, `asset_loading.js`, `ui.js`, `image_viewer.js`, `TextHandler.js`, `BaseAssetHandler.js`, `photopea_panel.js`, `openreel_bridge.js`, `externalEditors.js`, the skill docs and zip. Test: `tests/e2e/test_agent_files.js`.

- [x] Failing tests: Next shows a real picture; one download matches the bytes; three give a ZIP with three; a text file opens; `clear: false` adds; index 0 of `[09, 02]` opens 09; size and date are real; refresh keeps the batch; two tabs in different sessions each get only their own; a re-sent changed file shows the new picture.
- [x] Implement, run, pass.

### Task 5: Annotations

**Files:** Modify `image_annotation.js`, `image_viewer.js`, `image_export.js`, `remote_control.js`. Test: `tests/e2e/test_annotations.js`.

**Produces:** `ImageAnnotation.switchTo(key: string)`, `rotateQuarter()`, `hasUnsaved(): boolean`, `markSaved()`, `serialize(): object[]`.

- [x] Failing tests: a mark drawn at a picture point exports at that point, for wide, tall and rotated pictures; the next picture starts clean and going back restores the marks; leaving the page with unsaved marks warns, and not after export; agent state holds positions in picture coordinates.
- [x] Implement, run, pass.

### Task 6: Finish

- [x] Release log, `docs/HANDOFF.md`, skill docs, helper copies in the repo, zip.
- [x] Full Playwright suite, then an independent review of the whole diff.
- [ ] AFTER this is live: update the two installed skill copies (`~/.claude/skills/dave-show`, `~/.codex/skills/dave-show`), then run `harness-sync` once. Not before: the page live today ignores `session`, so commands from the new skill text would never reach it. Keep each copy's own description and install path.

## Independent review, 2026-12-31

Nine findings, all fixed, each with a test that failed first except where noted:

1. An impossible or locked path in `show` crashed the helper and the server.
2. Marks were lost when an unchanged file was shown again after a refresh (whole seconds against milliseconds). The helper now sends the exact time in `X-Dave-Modified`.
3. No warning for unsaved marks in a folder that is no longer on the grid, or on an open picture after a new batch.
4. Export followed at once by Next marked the wrong picture as saved.
5. A Drive tile could lose its address when sorting during a download.
6. The agent could get another picture's size.
7. After a helper restart, commands could go to the wrong tab. Tabs now report when they were last used.
8. Any website could take commands meant for Dave's tab by opening the event stream.
9. A slow file could replace a newer one. Also found on the way: Next did nothing while the first picture was loading.

Known limits:

- A command sent in the few seconds between a helper restart and the tabs reconnecting goes to the first tab of that session that returns.
- A website that already knows the full path of a shown file can display it as an image, but cannot read it. Closing this needs the live page to load tiles in CORS mode.
- Rotated wide pictures run off the screen, as before.
