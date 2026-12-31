/**
 * remote_control.js — Lightweight bridge for external tools (Claude Code, etc.)
 * Connects to either the local Dave server or a standalone helper server,
 * receives commands via SSE, and dispatches them into Dave's existing systems.
 *
 * Two modes:
 *  - Same-origin: Dave runs locally at localhost:7777 (full server)
 *  - Cross-origin: Dave runs on the live site (dave-viewer.vercel.app), connects to localhost helper
 *    via ?server=localhost:7778 URL parameter
 */

import { detectFileType } from '../utils/fileTypeDetector.js';

const BATCH_KEY = 'dave:agentBatch';
const COMMAND_LIMIT_MS = 3000; // below the server's 5s wait for a state report

const isViewerOpen = () => document.getElementById('fullscreenOverlay')?.style.display === 'flex';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Origin of a ?server= value, or null unless it is on this computer. A link must
 * not be able to connect Dave to someone else's server.
 */
function loopbackBase(server) {
  try {
    const url = new URL(/^https?:\/\//i.test(server) ? server : `http://${server}`);
    return LOOPBACK_HOSTS.has(url.hostname) && !url.username ? url.origin : null;
  } catch {
    return null;
  }
}

class RemoteControl {
  constructor() {
    this.eventSource = null;
    this.connected = false;
    this.serverBase = ''; // empty = same-origin, or 'http://localhost:7778'
    this.session = '';    // which agent conversation this tab belongs to (?session=)
    this._lastCommand = Promise.resolve();
    this._lastActive = 0; // when the user last came to this tab
    this.clientId = crypto.randomUUID(); // this page, so the server can tell tabs apart
  }

  init() {
    this._resolveServer();
    this.session = new URLSearchParams(window.location.search).get('session') || '';
    if (document.hasFocus()) this._lastActive = Date.now();
    this._connect();

    // Commands go to the tab in use, not to every open Dave
    window.addEventListener('focus', () => {
      this._lastActive = Date.now();
      this._reportActive();
    });
    document.addEventListener('dave:filesReplaced', () => this._rememberBatch());

    this._handleUrlParams() || this._restoreBatch();
    console.log('[RemoteControl] Initialized, server:', this.serverBase || '(same-origin)');
  }

  // -----------------------------------------------------------------------
  // Server resolution — detect whether to use same-origin or a local helper
  // -----------------------------------------------------------------------
  _resolveServer() {
    const params = new URLSearchParams(window.location.search);

    // Explicit ?server= param takes priority
    if (params.has('server')) {
      const base = loopbackBase(params.get('server'));
      if (base) {
        this.serverBase = base;
        return;
      }
      console.warn('[RemoteControl] Ignored ?server= because it is not on this computer');
    }

    // If we're on localhost, use same-origin (full Dave server)
    if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
      this.serverBase = '';
      return;
    }

    // On the live site or another remote host — try the default helper port
    this.serverBase = 'http://localhost:7778';
  }

  // -----------------------------------------------------------------------
  // URL helpers — resolve API paths against the server base
  // -----------------------------------------------------------------------
  _apiUrl(path) {
    return `${this.serverBase}${path}`;
  }

  // The version makes a regenerated file a new address, so no cache shows the old one
  _fileUrl(filePath, version) {
    const url = `${this.serverBase}/api/file?path=${encodeURIComponent(filePath)}`;
    return version ? `${url}&v=${version}` : url;
  }

  _post(route, body) {
    return fetch(this._apiUrl(`/api/control/${route}`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  _reportActive() {
    if (this.connected) this._post('focus', { client: this.clientId, active: this._lastActive }).catch(() => {});
  }

  // -----------------------------------------------------------------------
  // SSE connection
  // -----------------------------------------------------------------------
  _connect() {
    const params = new URLSearchParams({ client: this.clientId, active: this._lastActive });
    if (this.session) params.set('session', this.session);
    this.eventSource = new EventSource(this._apiUrl(`/api/control/events?${params}`));

    this.eventSource.onmessage = (event) => {
      try {
        const cmd = JSON.parse(event.data);
        this._enqueue(cmd);
      } catch (e) {
        console.error('[RemoteControl] Parse error:', e);
      }
    };

    let reconnected = false;
    this.eventSource.onopen = () => {
      this.connected = true;
      // A reconnect repeats the address of the first connection, with its old time
      if (reconnected) this._reportActive();
      reconnected = true;
      this._updateStatusUI(true);
      console.log('[RemoteControl] SSE connected');
    };

    this.eventSource.onerror = () => {
      this.connected = false;
      this._updateStatusUI(false);
      // EventSource auto-reconnects
    };
  }

  // -----------------------------------------------------------------------
  // Command dispatch — in order, so "show" then "state" reports the shown file.
  // A file that never finishes opening must not hold up the commands after it.
  // -----------------------------------------------------------------------
  _enqueue(cmd) {
    this._lastCommand = this._lastCommand.then(() => Promise.race([
      this._dispatch(cmd).catch(e => console.error('[RemoteControl] Command failed:', cmd.type, e)),
      new Promise(resolve => setTimeout(resolve, COMMAND_LIMIT_MS)),
    ]));
  }

  async _dispatch(cmd) {
    switch (cmd.type) {
      case 'show':
        await this._handleShow(cmd);
        break;
      case 'annotate':
        await this._handleAnnotate(cmd);
        break;
      case 'navigate':
        await this._handleNavigate(cmd);
        break;
      case 'report_state':
        await this._reportState(cmd.requestId);
        break;
    }
  }

  // -----------------------------------------------------------------------
  // Show — load files into Dave
  // -----------------------------------------------------------------------
  async _handleShow({ files, meta = [], fullscreen = -1, clear = true }) {
    const details = new Map(meta.map(m => [m.path, m]));
    const batch = files.map(filePath => {
      const name = filePath.split(/[\\/]/).pop();
      const typeInfo = detectFileType(name);
      if (!typeInfo) return null;
      const { size, lastModified } = details.get(filePath) || {};
      return {
        name,
        type: typeInfo.type,
        subtype: typeInfo.subtype,
        fullPath: filePath,
        remoteUrl: this._fileUrl(filePath, lastModified),
        size,
        lastModified,
      };
    });
    const newFiles = batch.filter(Boolean);
    if (newFiles.length === 0) return;

    // Inject into Dave via the same event cloud files use
    window.dispatchEvent(new CustomEvent('cloudFilesLoaded', {
      detail: { files: newFiles, append: !clear }
    }));

    // The position counts the files as the agent listed them, whatever the grid order
    const target = batch[fullscreen];
    if (target) await this._open(target);
  }

  async _open(asset) {
    const [AssetLoading, UI] = await Promise.all([import('./asset_loading.js'), import('./ui.js')]);
    if (isViewerOpen()) UI.exitFullscreen(AssetLoading.currentFullscreenViewer, { keepBrowserFullscreen: true });
    await AssetLoading.showFullscreen(asset);
  }

  // -----------------------------------------------------------------------
  // Refresh — the tab remembers the agent's files until something else is opened
  // -----------------------------------------------------------------------
  async _rememberBatch() {
    const { modelFiles } = await import('./asset_loading.js');
    const files = modelFiles.filter(f => f.remoteUrl).map(f => f.fullPath);
    if (files.length === 0) sessionStorage.removeItem(BATCH_KEY);
    else sessionStorage.setItem(BATCH_KEY, JSON.stringify({ server: this.serverBase, files }));
  }

  async _restoreBatch() {
    let batch = null;
    try { batch = JSON.parse(sessionStorage.getItem(BATCH_KEY)); } catch { /* not ours */ }
    if (!batch || batch.server !== this.serverBase) return;
    const { meta, readable } = await this._lookUp(batch.files);
    const { modelFiles } = await import('./asset_loading.js');
    if (readable.length === 0 || modelFiles.length > 0) return;
    await this._handleShow({ files: readable, meta });
  }

  /** Ask the server which files it will hand over, with their size and date. */
  async _lookUp(files) {
    const meta = [];
    const refused = [];
    const readable = [];
    await Promise.all(files.map(async (path) => {
      let response = null;
      try { response = await fetch(this._fileUrl(path), { method: 'HEAD' }); } catch { /* no server */ }
      if (!response) return;
      if (response.status === 403) { refused.push(path); return; }
      readable.push(path);   // an older helper has no HEAD, so anything but a refusal counts
      if (response.ok) {
        meta.push({
          path,
          size: Number(response.headers.get('Content-Length')) || 0,
          lastModified: Number(response.headers.get('X-Dave-Modified'))
            || Date.parse(response.headers.get('Last-Modified')) || undefined,
        });
      }
    }));
    return { meta, refused, readable: files.filter(f => readable.includes(f)) };
  }

  // -----------------------------------------------------------------------
  // Annotate — open annotation mode on the current/specified image
  // -----------------------------------------------------------------------
  async _handleAnnotate(cmd) {
    const { fileIndex, tool, color } = cmd;
    const { imageViewer } = await import('../viewers/image_viewer.js');

    // If a specific file index is requested, open it fullscreen first
    if (fileIndex !== undefined) {
      const AssetLoading = await import('./asset_loading.js');
      const imageFiles = AssetLoading.filteredModelFiles.filter(f => f.type === 'image');
      if (fileIndex >= 0 && fileIndex < imageFiles.length) {
        const target = imageFiles[fileIndex];
        if (!imageViewer.isOpen || imageViewer.model?.id !== target.id) await this._open(target);
      }
    }

    // Activate annotation mode
    if (imageViewer.isOpen && !imageViewer.isAnnotationMode) {
      await imageViewer._activateAnnotation();
    }

    // Set tool and color if specified (direct property assignment)
    if (tool && imageViewer._annotationModule) {
      imageViewer._annotationModule.tool = tool;
    }
    if (color && imageViewer._annotationModule) {
      imageViewer._annotationModule.color = color;
    }
  }

  // -----------------------------------------------------------------------
  // Navigate — next/prev/fullscreen/close/zoom
  // -----------------------------------------------------------------------
  async _handleNavigate(cmd) {
    const { action } = cmd;

    if (action === 'next') {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'ArrowRight', bubbles: true
      }));
    } else if (action === 'prev') {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'ArrowLeft', bubbles: true
      }));
    } else if (action === 'close') {
      document.getElementById('returnButton')?.click();
    } else if (action.startsWith('fullscreen:')) {
      const { filteredModelFiles } = await import('./asset_loading.js');
      const target = filteredModelFiles[parseInt(action.split(':')[1])];
      if (target) await this._open(target);
    } else if (action.startsWith('page:')) {
      const page = parseInt(action.split(':')[1]);
      Promise.all([
        import('./asset_loading.js'),
        import('./ui.js')
      ]).then(([AL, UI]) => {
        UI.setCurrentPage(page);
        AL.renderPage(page);
        UI.updatePagination(Math.ceil(AL.filteredModelFiles.length / UI.getItemsPerPage()));
      });
    } else if (action.startsWith('zoom:')) {
      const zoomVal = action.split(':')[1];
      import('../viewers/image_viewer.js').then(({ imageViewer }) => {
        if (!imageViewer.isOpen) return;
        if (zoomVal === 'fit') imageViewer._zoomToFit?.(true);
        else if (zoomVal === '100') imageViewer._zoomTo100?.();
      });
    }
  }

  // -----------------------------------------------------------------------
  // State reporting — collect state and POST back to server
  // -----------------------------------------------------------------------
  async _reportState(requestId) {
    const AssetLoading = await import('./asset_loading.js');
    const UI = await import('./ui.js');
    let annotationState = { active: false };
    let annotatedFiles = [];

    try {
      const { imageViewer } = await import('../viewers/image_viewer.js');
      annotationState = {
        active: !!imageViewer.isAnnotationMode,
        tool: imageViewer._annotationModule?.tool || null,
        color: imageViewer._annotationModule?.color || null,
        strokeCount: imageViewer._annotationModule?.strokes?.length || 0,
        strokes: imageViewer._annotationModule?.serialize() || [],
      };
      annotatedFiles = imageViewer._annotationModule?.report() || [];
    } catch (_) { /* image viewer not loaded yet */ }

    const openFile = isViewerOpen() ? AssetLoading.currentFullscreenViewer?.asset : null;

    const state = {
      session: this.session || 'default',
      loaded: {
        fileCount: AssetLoading.filteredModelFiles.length,
        totalFiles: AssetLoading.modelFiles.length,
        files: AssetLoading.filteredModelFiles.slice(0, 100).map(f => ({
          name: f.name,
          type: f.type,
          path: f.fullPath || f.name,
        })),
        currentPage: UI.getCurrentPage(),
        totalPages: Math.ceil(AssetLoading.filteredModelFiles.length / UI.getItemsPerPage()),
      },
      fullscreen: {
        active: !!openFile,
        fileName: openFile?.name || null,
        path: openFile?.fullPath || null,
      },
      annotation: annotationState,
      annotatedFiles,
      search: UI.getSearchTerm(),
    };

    await this._post('state-report', { requestId, state });
  }

  // -----------------------------------------------------------------------
  // Status UI — update the settings panel indicator
  // -----------------------------------------------------------------------
  _updateStatusUI(connected) {
    const el = document.getElementById('rcStatus');
    if (!el) return;
    if (connected) {
      el.innerHTML = '<i class="fa fa-circle rc-dot-on"></i> Connected';
    } else {
      el.innerHTML = '<i class="fa fa-circle rc-dot-off"></i> Not connected';
    }
  }

  // -----------------------------------------------------------------------
  // URL parameter handler — one-shot commands via query string
  // -----------------------------------------------------------------------
  /** @returns {boolean} whether the address named files to show */
  _handleUrlParams() {
    const params = new URLSearchParams(window.location.search);
    if (!params.has('file') && !params.has('files')) return false;

    const files = params.has('files') ? params.get('files').split(',') : [params.get('file')];
    const fullscreen = params.has('fullscreen')
      ? parseInt(params.get('fullscreen'))
      : (files.length === 1 ? 0 : -1);

    // Clean the one-shot parts so a refresh does not repeat them; keep server and session
    const url = new URL(window.location.href);
    for (const key of ['file', 'files', 'action', 'fullscreen', 'tool', 'color']) url.searchParams.delete(key);
    window.history.replaceState({}, '', url);

    this._showFromLink(files, fullscreen, params);
    return true;
  }

  async _showFromLink(files, fullscreen, params) {
    // A link names a path but cannot unlock it: only files an agent has shown are readable
    const { meta, refused, readable } = await this._lookUp(files);
    if (readable.length === 0) {
      window.errorHandler?.showNotification(refused.length > 0
        ? 'This link names a file that was not sent to Dave. Ask your agent to show it.'
        : 'Dave could not reach the helper on this computer. Ask your agent to start it.', 'warning');
      return;
    }
    await this._handleShow({ files: readable, meta, fullscreen: readable.indexOf(files[fullscreen]), clear: true });
    if (params.get('action') === 'annotate') {
      await this._handleAnnotate({
        tool: params.get('tool') || 'pen',
        color: params.get('color') || '#ff3333',
      });
    }
  }
}

export const remoteControl = new RemoteControl();
