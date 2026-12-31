// asset_loading.js
import { memoryManager } from '../utils/memoryManager.js';
import { detectFileType } from '../utils/fileTypeDetector.js';
import { isSystemFile } from '../utils/systemFiles.js';
import { assetHandlerFactory } from '../handlers/AssetHandlerFactory.js';
import { TextHandler } from '../handlers/TextHandler.js';
import { errorHandler } from '../utils/errorHandler.js';
import { activeFilters, getFilterCategory } from '../shared/filters.js';
import { CloudBrowserModal } from '../cloud/CloudBrowserModal.js';
import { GDriveAuth } from '../cloud/GDriveAuth.js';
import { SettingsModal } from '../cloud/SettingsModal.js';
import * as CloudStorage from '../cloud/CloudStorageProvider.js';
import { getEditorForType, openInEditor } from '../utils/externalEditors.js';
import { photopeaPanel } from '../viewers/photopea_panel.js';
import { destroyDAV9000Terminal, markHadFiles, cancelTakeover } from './dav9000_terminal.js';
import {
  getCurrentPage,
  getItemsPerPage,
  getLoadSubfolders,
  getSubfolderDepth,
  getCurrentSort,
  getSelectedFiles,
  pruneSelection,
  setCurrentPage,
  setItemsPerPage,
  setLoadSubfolders,
  setCurrentSort,
  updatePagination,
  toggleSelectionUI,
  getLastSelectedIndex,
  selectRangeUI,
  fileMatchesSearch,
  getUIElements,
  initializeUI,
  openCustomTextModal,
  showWelcomeMessage
} from './ui.js';
import { escapeHtml } from '../utils/escapeHtml.js';
import { assignAssetIds, resolveAssetUrl } from './asset.js';

// --- Lazy loaders for Three.js-dependent modules ---
// These are loaded on-demand when 3D content is first encountered,
// avoiding the ~800KB Three.js download for users who never view 3D files.

let _FBXViewer = null;
async function getFBXViewer() {
  if (!_FBXViewer) {
    const mod = await import('../viewers/viewer_fbx.js');
    _FBXViewer = mod.default;
  }
  return _FBXViewer;
}

let _ModelInspectorPanel = null;
async function getModelInspectorPanel() {
  if (!_ModelInspectorPanel) {
    const mod = await import('../viewers/model_inspector.js');
    _ModelInspectorPanel = mod.ModelInspectorPanel;
  }
  return _ModelInspectorPanel;
}

let _FBXInspectorAdapter = null;
async function getFBXInspectorAdapter() {
  if (!_FBXInspectorAdapter) {
    const mod = await import('../viewers/model_inspector_fbx.js');
    _FBXInspectorAdapter = mod.FBXInspectorAdapter;
  }
  return _FBXInspectorAdapter;
}

let _GLBInspectorAdapter = null;
async function getGLBInspectorAdapter() {
  if (!_GLBInspectorAdapter) {
    const mod = await import('../viewers/model_inspector_glb.js');
    _GLBInspectorAdapter = mod.GLBInspectorAdapter;
  }
  return _GLBInspectorAdapter;
}

// Text handler instance for legacy code paths
const textHandler = new TextHandler();

// Thumbnail Parameters
const MAX_THUMBNAIL_WIDTH = 400; // Max width for generated thumbnails
const MAX_THUMBNAIL_HEIGHT = 400; // Max height for generated thumbnails

// REMOVED: S3 Functions have been removed
// Keep track of active FBX viewers
// Deprecated - now managed by memoryManager
// export const activeFbxViewers = new Set();

const folderPickerButton = document.getElementById("folderPicker");
// Remove folderPathInput reference since we no longer use it
const viewerContainer = document.getElementById("viewerContainer");
const filterOptions = document.querySelectorAll('.filter-option');
const itemsOptions = document.querySelectorAll('.items-option');
// Use a specific selector to get the correct button by ID instead of class
const itemsBtn = document.getElementById('itemsPerPageBtn');
const sortOptions = document.querySelectorAll('.sort-option');
const sortDirectionBtn = document.querySelector('.sort-direction');

let modelFiles = [];
let filteredModelFiles = [];
let lastDirectoryHandle = null;
let currentFullscreenViewer = null;

// Intersection Observer setup for lazy loading
const observerOptions = {
  root: null,
  rootMargin: '50px',
  threshold: 0.1
};

// Track loading state to prevent multiple loads
const tileLoadingStates = new WeakMap();
// Track cleanup timeouts to allow cancellation
const tileCleanupTimeouts = new WeakMap();

const tileObserver = new IntersectionObserver((entries, observer) => {
  entries.forEach(entry => {
    const tile = entry.target;
    const model = tile.model;

    if (entry.isIntersecting) {
      // Cancel any pending cleanup
      const cleanupTimeout = tileCleanupTimeouts.get(tile);
      if (cleanupTimeout) {
        clearTimeout(cleanupTimeout);
        tileCleanupTimeouts.delete(tile);
      }

      // Check if tile is already loading or loaded
      const loadingState = tileLoadingStates.get(tile);
      if (!loadingState || loadingState === 'unloaded') {
        tileLoadingStates.set(tile, 'loading');
        loadTileContent(tile).then(() => {
          tileLoadingStates.set(tile, 'loaded');
        }).catch((error) => {
          console.error('Failed to load tile content:', error);
          tileLoadingStates.set(tile, 'error');
        });
      }
    } else {
      // Tile is no longer intersecting (scrolled out of view)
      const loadingState = tileLoadingStates.get(tile);

      // Only cleanup if tile is loaded and not currently loading
      if (model && loadingState === 'loaded') {
        // Delay cleanup to avoid issues during rapid scrolling
        const cleanupTimeout = setTimeout(() => {
        // Revoke blob URL if it exists (only for local files, cloud files don't have blob URLs)
        if (model.blobUrl && !model.source) {
          memoryManager.revokeBlobUrl(model.id);
          model.blobUrl = null;
          model.blobData = null; // Clear blob data as well
          console.log(`Revoked blobUrl for out-of-view tile: ${model.name}`);
        }

        // Dispose FBXViewer if it exists for this tile and is not loading
        if (tile.fbxViewerInstance) {
          // Only dispose if the viewer is not currently loading and not already disposed
          if (!tile.fbxViewerInstance.isLoading && !tile.fbxViewerInstance.isDisposed) {
            console.log(`Disposing FBXViewer for out-of-view tile: ${model.name}`);
            tile.fbxViewerInstance.dispose();
            memoryManager.disposeFbxViewer(tile.fbxViewerInstance);
            tile.fbxViewerInstance = null;
          } else if (tile.fbxViewerInstance.isLoading) {
            console.log(`Skipping disposal of FBXViewer for ${model.name} - still loading`);
          }
        }

        // Specific cleanup for GLB (<model-viewer>)
        if (model.type === "glb") {
          const modelViewerElement = tile.querySelector('model-viewer');
          if (modelViewerElement) {
            console.log(`Removing <model-viewer> for out-of-view tile: ${model.name}`);
            modelViewerElement.remove();
          }
        }

        // Clear thumbnailDataUrl to free memory
        if (model.thumbnailDataUrl) {
            console.log(`Clearing thumbnailDataUrl for out-of-view tile: ${model.name}`);
            model.thumbnailDataUrl = null;
        }

        // Abort video scrub listeners before removing content (prevents document-level listener leak)
        const videoPreview = tile.querySelector('.video-preview');
        if (videoPreview?._abortController) {
            videoPreview._abortController.abort();
        }

        // Clear the placeholder content of the tile to ensure it's reloaded if it comes back into view
        // This ensures loadTileContent will re-trigger fully.
        // For GLB, modelViewerElement.remove() is already done.
        // For FBX, fbxViewerInstance.dispose() also removes the renderer's DOM element.
        // This generic currentContent.remove() might be redundant for FBX but ensures other types are handled.
        const currentContent = tile.querySelector('.three-viewer, .video-preview, .audio-tile, .image-preview, .font-preview, .text-preview');
        if (currentContent) {
            currentContent.remove(); // model-viewer already removed if GLB
        }

        const placeholder = tile.querySelector('.placeholder');
        if (!placeholder) { // If placeholder was removed (e.g. by replacing it with content)
            tile.appendChild(createPlaceholder(model.type));
        } else { // If placeholder still exists (e.g. content was loaded next to it, or it's already there)
             placeholder.innerHTML = `<i class="fa fa-spinner fa-spin"></i><br>Loading ${model.type}...`;
             placeholder.style.display = 'block'; // Ensure it's visible
        }

        // Mark tile as unloaded so it can be reloaded when it comes back into view
        tileLoadingStates.set(tile, 'unloaded');
        }, 500); // 500ms delay before cleanup

        // Store the timeout so it can be cancelled if tile comes back into view
        tileCleanupTimeouts.set(tile, cleanupTimeout);
      }
    }
  });
}, observerOptions);

// Helper function to generate thumbnails
async function generateThumbnail(imageUrl, maxWidth, maxHeight) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "Anonymous"; // Handle CORS if image is from a different origin and server supports it
    img.onload = () => {
      let { width, height } = img;
      const aspectRatio = width / height;

      if (width > maxWidth) {
        width = maxWidth;
        height = width / aspectRatio;
      }
      if (height > maxHeight) {
        height = maxHeight;
        width = height * aspectRatio;
      }

      // Ensure dimensions are at least 1px to avoid canvas errors
      width = Math.max(1, Math.floor(width));
      height = Math.max(1, Math.floor(height));

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);

      try {
        const dataUrl = canvas.toDataURL('image/jpeg', 0.8); // Use JPEG for smaller size, quality 0.8
        resolve(dataUrl);
      } catch (e) {
        console.error("Error converting canvas to Data URL:", e);
        // This can happen due to tainted canvas (CORS issues) or other errors
        reject(e);
      }
    };
    img.onerror = (err) => {
      console.error("Error loading image for thumbnail generation:", imageUrl, err);
      reject(err);
    };
    img.src = imageUrl;
  });
}

// Format file size in a human-readable format
function formatFileSize(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// Function to load a font using FontFace API
async function loadFont(fontUrl, fontName) {
  try {
    const fontFace = new FontFace(fontName, `url(${fontUrl})`);
    await fontFace.load();
    document.fonts.add(fontFace);
    return fontFace;
  } catch (error) {
    console.error(`Error loading font ${fontName}:`, error);
    throw error;
  }
}

// Format date in a readable format
function formatDate(date) {
  return new Date(date).toLocaleString();
}

function formatTime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return `${h > 0 ? `${h}:` : ''}${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
}

const TYPE_LABELS = {
  '3d': '3D model', video: 'video', audio: 'audio', image: 'image',
  font: 'font', ai: 'AI file', text: 'text', document: 'document', other: 'file'
};

function typeLabel(type) {
  return TYPE_LABELS[type] || type || 'file';
}

function createPlaceholder(type) {
  const placeholder = document.createElement('div');
  placeholder.className = 'placeholder';
  placeholder.innerHTML = `<i class="fa fa-spinner fa-spin"></i><br>Loading ${typeLabel(type)}...`;
  return placeholder;
}

// Tile loading is handled directly without caching

// File retrieval function - Recursively collects files from selected directory
// This function is being replaced by the Web Worker logic for handleFolderPick.
// It can be removed if not used elsewhere, or kept if other parts of the application use it.
// For now, we will leave it but ensure handleFolderPick does not use it.
async function getFilesFromDirectory(dirHandle, recursive, currentDepth = 0) {
  console.warn("getFilesFromDirectory is deprecated for handleFolderPick, use worker instead.");
  let files = [];
  const depthSetting = getSubfolderDepth(); // Use the same source for depth as the worker will
  const maxRecursiveDepth = depthSetting === 'all' ? Infinity : depthSetting === 'off' ? 0 : parseInt(depthSetting);

  for await (const [name, handle] of dirHandle.entries()) {
    if (handle.kind === "file") {
      files.push({ name, handle });
    } else if (handle.kind === "directory" && recursive && currentDepth < maxRecursiveDepth) {
      const subFiles = await getFilesFromDirectory(handle, true, currentDepth + 1);
      files = files.concat(subFiles);
    }
  }
  return files;
}

// Sort files based on current sort settings
function sortFiles() {
  const currentSort = getCurrentSort();
  filteredModelFiles.sort((a, b) => {
    let comparison = 0;
    switch (currentSort.field) {
      case 'name':
        comparison = a.name.localeCompare(b.name);
        break;
      case 'size':
        comparison = (a.size ?? a.file?.size ?? 0) - (b.size ?? b.file?.size ?? 0);
        break;
      case 'type':
        comparison = a.type.localeCompare(b.type);
        break;
      case 'date':
        comparison = (a.lastModified ?? a.file?.lastModified ?? 0) - (b.lastModified ?? b.file?.lastModified ?? 0);
        break;
    }
    return currentSort.direction === 'asc' ? comparison : -comparison;
  });

  // Re-render the current page with sorted files
  renderPage(getCurrentPage());
  document.dispatchEvent(new CustomEvent('dave:sort', { detail: { field: currentSort.field, direction: currentSort.direction } }));
}


// The only way to change which files are loaded: gives every file its id and
// forgets selections of files that are gone.
function setModelFiles(files, { append = false } = {}) {
  assignAssetIds(files);
  if (append) {
    const incoming = new Set(files.map(file => file.id));
    files = [...modelFiles.filter(file => !incoming.has(file.id)), ...files];
  }
  modelFiles = [...files].sort((a, b) => a.name.localeCompare(b.name));
  pruneSelection(new Set(modelFiles.map(file => file.id)));
  document.dispatchEvent(new CustomEvent('dave:filesReplaced'));
}

// Filter management - Updates displayed assets based on active file type filters and search
function updateFilteredModelFiles() {
  const previousLength = filteredModelFiles.length;
  filteredModelFiles = modelFiles.filter(item =>
    !isSystemFile(item.name) &&
    activeFilters.has(getFilterCategory(item)) && fileMatchesSearch(item)
  );

  // Only trigger full re-render if filter actually changed the visible items
  if (previousLength !== filteredModelFiles.length) {
    setCurrentPage(0);
    renderPage(getCurrentPage());
    document.dispatchEvent(new CustomEvent('dave:filter', { detail: { count: filteredModelFiles.length, total: modelFiles.length } }));
  }
}

// Initialize filter options
filterOptions.forEach(option => {
  const type = option.dataset.type;
  option.classList.add('active');

  option.addEventListener('click', () => {
    const isActive = option.classList.toggle('active');
    if (isActive) {
      activeFilters.add(type);
    } else {
      activeFilters.delete(type);
    }
    updateFilteredModelFiles();
  });
});

async function handleFolderPick(dirHandle, basePath) {
  console.log("Starting folder processing with Web Worker");

  // Dispose of all active FBX viewers before loading new set
  // Clean up all FBX viewers before local folder pick
  memoryManager.disposeAllFbxViewers();

  modelFiles = []; // Clear existing model files
  hideCloudPathBar(); // Hide cloud path bar when loading local files
  viewerContainer.innerHTML = `<div class="loading-message"><i class="fa fa-spinner fa-spin"></i> Scanning folder... <span id="file-scan-count">0</span> files found.</div>`;
  const fileScanCountElement = document.getElementById('file-scan-count');

  try {
    const depthSetting = getSubfolderDepth(); // e.g., 'off', '1', '2', 'all'

    // The worker's maxDepth parameter expects 'off', 'all', or a number.
    // 'off' in UI means depth 0 for worker (scan only top-level files, no recursion for subdirs)
    // '1', '2', etc. are passed as is.
    // 'all' is passed as is.
    const workerMaxDepth = depthSetting;


    // Resolve worker path relative to this module, works regardless of serving path
    const worker = new Worker(new URL('../workers/folder_scanner_worker.js', import.meta.url));
    let newModelFiles = [];
    let scanErrorOccurred = false;

    worker.postMessage({
      dirHandle: dirHandle,
      maxDepth: workerMaxDepth, // Pass the UI setting directly
      currentPath: basePath || (dirHandle.name + '/') // Initial path prefix
    });

    worker.onmessage = (event) => {
      if (event.data.status === 'fileFound') {
        newModelFiles.push(event.data.fileEntry);
        if (fileScanCountElement) {
          fileScanCountElement.textContent = newModelFiles.length;
        }
      } else if (event.data.status === 'scanComplete') {
        if (scanErrorOccurred) {
            console.warn("Scan completed, but errors occurred during the process.");
            // Potentially show a summary of errors or a general warning.
            // For now, we proceed to render what was found.
        }
        setModelFiles(newModelFiles);
        updateFilteredModelFiles();
        setCurrentPage(0);
        updatePagination(Math.ceil(filteredModelFiles.length / getItemsPerPage()));
        renderPage(getCurrentPage());
        console.log(`Worker scan complete. Processed ${modelFiles.length} supported files.`);
        document.dispatchEvent(new CustomEvent('dave:filesLoaded', { detail: { count: modelFiles.length } }));
        if (modelFiles.length === 0 && !scanErrorOccurred) {
            viewerContainer.innerHTML = "<div class='no-files-message'>No supported files found in this folder.</div>";
        }
        worker.terminate();
      } else if (event.data.status === 'scanError') {
        scanErrorOccurred = true;
        console.error("Error from folder scanner worker:", event.data.error);
        // Display a persistent error for this specific file/directory, but allow scan to continue for others.
        // For a fatal error that should stop everything, we might need a different status or handle it in worker.onerror
        // For now, we log it and let scanComplete finalize the UI.
        // A more robust solution might collect all errors and display them at the end.
        const errorMsgDiv = document.createElement('div');
        errorMsgDiv.className = 'error-message';
        errorMsgDiv.textContent = `Scan error: ${event.data.error}`;
        viewerContainer.appendChild(errorMsgDiv); // Append error to viewer
      } else if (event.data.status === 'scanProgress') {
        // Optional: Update UI with progress messages, e.g., "Scanning directory X..."
        // console.log("Worker progress:", event.data.message, event.data.count);
      }
    };

    worker.onerror = (error) => {
      console.error("Critical error in folder scanner worker:", error);
      viewerContainer.innerHTML = `<div class='error-message'>Critical worker error: ${escapeHtml(error.message)}. Please try again or check console.</div>`;
      worker.terminate();
    };

  } catch (error) {
    console.error("Error initializing folder scan with worker:", error);
    viewerContainer.innerHTML = `<div class='error-message'>Error setting up folder scan: ${escapeHtml(error.message)}</div>`;
    // alert(`Error: ${error.message}\n\nFailed to access folder contents. Ensure you have permission.`);
  }
}

async function loadTileContent(tile) {
  const model = tile.model;
  let placeholder = tile.querySelector('.placeholder');

  // Ensure any existing content (including previous FBX viewers) is cleared
  // This is important if a tile is reloaded after scrolling out and back in.
  if (tile.fbxViewerInstance) {
    console.log(`Clearing previous FBXViewer instance for tile: ${model.name}`);
    tile.fbxViewerInstance.dispose();
    memoryManager.disposeFbxViewer(tile.fbxViewerInstance);
    tile.fbxViewerInstance = null;
  }
  const existingContent = tile.querySelector('model-viewer, .three-viewer, .video-preview, .audio-tile, .image-preview, .font-preview, .text-preview, .other-tile');
  if (existingContent) {
    existingContent.remove();
  }

  // Re-create or reset placeholder if it was removed or if content was cleared
  if (!placeholder) {
    placeholder = createPlaceholder(model.type);
    // Ensure placeholder is at the correct position (e.g., before name/info divs if they exist)
    const nameDiv = tile.querySelector('.model-name, .video-name');
    if (nameDiv) {
        tile.insertBefore(placeholder, nameDiv);
    } else {
        tile.appendChild(placeholder);
    }
  } else {
    placeholder.innerHTML = `<i class="fa fa-spinner fa-spin"></i><br>Loading ${typeLabel(model.type)}...`;
    placeholder.style.display = 'block'; // Make sure it's visible
  }


  try {
    // Get file URL - local files use blob URLs, cloud files use signed/proxy URLs
    const { url: fileUrl, release } = await resolveAssetUrl(model);
    // Sorting or paging may have replaced this tile meanwhile. Registering its URL
    // now would revoke the one the visible tile uses.
    if (!tile.isConnected) { release(); return; }
    if (fileUrl.startsWith('blob:')) {
      // Track the URL so tile teardown (renderPage / out-of-view cleanup) revokes it;
      // registerBlobUrl also revokes any URL left over from a previous render of this model.
      if (model.file) model.blobUrl = fileUrl;
      memoryManager.registerBlobUrl(model.id, fileUrl);
    }

    // Check if we should use the new asset handler system
    const useNewHandler = false; // Temporarily disabled to fix issues

    if (useNewHandler && model.subtype && assetHandlerFactory && assetHandlerFactory.isSupported) {
      try {
        if (assetHandlerFactory.isSupported(model.subtype)) {
          // Use the new asset handler system
          placeholder.remove();
          await assetHandlerFactory.loadThumbnail(model, tile, { tileElement: tile });
          return;
        }
      } catch (handlerError) {
        console.error('Error using asset handler:', handlerError);
        // Fall through to legacy handler
      }
    }

    // Legacy content loading based on type
    if (model.subtype === "glb") {
      if (!customElements.get('model-viewer')) {
        const script = document.createElement('script');
        script.type = 'module';
        script.src = 'https://unpkg.com/@google/model-viewer@3.5.0/dist/model-viewer.min.js';
        document.head.appendChild(script);
        await new Promise(resolve => script.onload = resolve);
      }

      const mv = document.createElement("model-viewer");
      mv.src = fileUrl;
      mv.setAttribute("camera-controls", "");
      mv.setAttribute("environment-image", "neutral");
      mv.setAttribute("animation-name", "*");
      mv.setAttribute("disable-zoom", ""); // Disable mouse wheel zoom to allow page scrolling
      placeholder.replaceWith(mv);

    } else if (model.subtype === "fbx") {
      const viewerDiv = document.createElement("div");
      viewerDiv.className = "three-viewer";
      placeholder.replaceWith(viewerDiv);
      const FBXViewer = await getFBXViewer();
      const viewer = new FBXViewer(viewerDiv, {
        enableZoom: false, // Disable zoom in grid view
        onError: (error) => {
          console.error(`Failed to load FBX file ${model.name}:`, error);
          errorHandler.reportAssetError('fbx', model.name, error);

          // Replace viewer with error message
          viewerDiv.innerHTML = `<div class="load-error"><i class="fa fa-exclamation-triangle"></i><br>Error loading FBX</div>`;

          // Clean up the failed viewer
          if (tile.fbxViewerInstance) {
            memoryManager.disposeFbxViewer(tile.fbxViewerInstance);
            tile.fbxViewerInstance = null;
          }

          // Mark as error state
          tileLoadingStates.set(tile, 'error');
        }
      });
      tile.fbxViewerInstance = viewer; // Store viewer instance on the tile
      memoryManager.registerFbxViewer(viewer);
      viewer.loadModel(fileUrl);

    } else if (model.type === "video") {
      const videoPreview = document.createElement("div");
      videoPreview.className = "video-preview";
      const video = document.createElement("video");
      video.src = fileUrl;
      video.muted = true;
      video.className = 'preview-video'; // Add class for easy selection
      videoPreview.appendChild(video);

      const scrubBarContainer = document.createElement("div");
      scrubBarContainer.className = "scrub-bar-container";
      const scrubBar = document.createElement("div");
      scrubBar.className = "scrub-bar";
      scrubBarContainer.appendChild(scrubBar);
      const timeMarker = document.createElement("div");
      timeMarker.className = "time-marker";
      scrubBar.appendChild(timeMarker);
      videoPreview.appendChild(scrubBarContainer);

      let isDragging = false;

      function onScrubMove(e) {
        if (!isDragging) return;
        updateVideoTime(e);
      }
      function onScrubUp() {
        isDragging = false;
        document.removeEventListener('mousemove', onScrubMove);
        document.removeEventListener('mouseup', onScrubUp);
      }

      scrubBarContainer.addEventListener('mousedown', (e) => {
        isDragging = true;
        updateVideoTime(e);
        document.addEventListener('mousemove', onScrubMove);
        document.addEventListener('mouseup', onScrubUp);
      });

      function updateVideoTime(e) {
        if (!video.duration) return;
        const rect = scrubBarContainer.getBoundingClientRect();
        const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
        const percentage = x / rect.width;
        const newTime = percentage * video.duration;
        video.currentTime = newTime;
        scrubBar.style.width = `${percentage * 100}%`;
        timeMarker.textContent = formatTime(newTime);
        timeMarker.style.left = `${percentage * 100}%`;
      }

      scrubBarContainer.addEventListener('mousemove', updateVideoTime);
      placeholder.replaceWith(videoPreview);

    } else if (model.type === "audio") {
      const audioTile = document.createElement("div");
      audioTile.className = "audio-tile";
      const audioHeader = document.createElement("div");
      audioHeader.className = "audio-header";
      const ext = model.name.split('.').pop().toUpperCase();
      audioHeader.innerHTML = '<i class="fa fa-music"></i> ' + ext;
      const audioControls = document.createElement("div");
      audioControls.className = "audio-controls";
      const audioElem = document.createElement("audio");
      audioElem.src = fileUrl;
      audioElem.controls = true;

      // Add event listener to stop other audio when this one starts playing
      audioElem.addEventListener('play', () => {
        // Stop all other audio elements
        document.querySelectorAll('audio').forEach(audio => {
          if (audio !== audioElem && !audio.paused) {
            audio.pause();
            audio.currentTime = 0;
          }
        });
      });

      audioControls.appendChild(audioElem);
      audioTile.appendChild(audioHeader);
      audioTile.appendChild(audioControls);

      // Add fullscreen button
      const fsBtn = document.createElement('button');
      fsBtn.className = 'fullscreen-btn';
      fsBtn.innerHTML = '<i class="fa fa-expand"></i>';
      fsBtn.onclick = () => showFullscreen(model);
      audioTile.appendChild(fsBtn);

      placeholder.replaceWith(audioTile);

    } else if (model.type === "image") {
      const imagePreview = document.createElement("div");
      imagePreview.className = "image-preview";
      const imgElem = document.createElement("img");
      imgElem.draggable = false; // Prevent dragging of images

      if (model.thumbnailDataUrl) {
        imgElem.src = model.thumbnailDataUrl;
        console.log(`Using cached thumbnail for ${model.name}`);
      } else {
        try {
          console.log(`Generating thumbnail for ${model.name} from ${fileUrl}`);
          const thumbnailDataUrl = await generateThumbnail(fileUrl, MAX_THUMBNAIL_WIDTH, MAX_THUMBNAIL_HEIGHT);
          model.thumbnailDataUrl = thumbnailDataUrl;
          imgElem.src = model.thumbnailDataUrl;
          console.log(`Successfully generated and applied thumbnail for ${model.name}`);
        } catch (thumbError) {
          console.error(`Thumbnail generation failed for ${model.name}:`, thumbError);
          imgElem.src = fileUrl; // Fallback to full image
          // Optionally, store the original fileUrl as thumbnail to prevent reprocessing if it's small
          // This would require an additional check (e.g. image dimensions) before trying to generate.
          // For now, we always attempt generation if no thumbnail exists.
        }
      }

      imagePreview.appendChild(imgElem);
      placeholder.replaceWith(imagePreview);
    } else if (model.type === "font") {
      // Create font preview container
      const fontPreview = document.createElement("div");
      fontPreview.className = "font-preview";

      // Get preview text (default or custom)
      const previewText = localStorage.getItem('fontPreviewText') ||
        "The quick brown fox jumps over the lazy dog";

      // Generate a unique font family name to avoid conflicts
      const fontId = `font-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

      try {
        // Load the font using FontFace API
        await loadFont(fileUrl, fontId);

        // Get the saved font size or use default
        const savedFontSize = localStorage.getItem(`fontSize_${model.name}`) || localStorage.getItem('defaultFontSize') || '16';

        // Create text container with the loaded font
        const textContainer = document.createElement("div");
        textContainer.style.fontFamily = fontId;
        textContainer.style.fontSize = `${savedFontSize}px`;
        textContainer.textContent = previewText;
        fontPreview.appendChild(textContainer);

        // Add custom text button (functionality to be added later)
        const customBtn = document.createElement("button");
        customBtn.className = "custom-text-btn";
        customBtn.innerHTML = '<i class="fa fa-edit"></i>';
        customBtn.title = "Customize preview text";
        customBtn.onclick = (e) => {
          e.stopPropagation();
          console.log('Font custom button clicked', model, fontId);
          try {
            openCustomTextModal(model, fontId);
          } catch (error) {
            console.error('Error opening custom text modal:', error);
          }
        };
        fontPreview.appendChild(customBtn);

        placeholder.replaceWith(fontPreview);
      } catch (fontLoadError) {
        console.error(`Error loading font ${model.name}:`, fontLoadError);
        placeholder.innerHTML = `<i class="fa fa-exclamation-triangle"></i><br>Error loading font`;
      }
    } else if (model.type === "text" || model.type === "ai") {
      // Use TextHandler for text file preview (AI files are text-rendered too)
      const textContainer = document.createElement('div');
      textContainer.style.width = '100%';
      textContainer.style.height = '100%';
      try {
        await textHandler.loadThumbnail(model, textContainer);
        const textPreview = textContainer.querySelector('.text-preview');
        if (textPreview) {
          placeholder.replaceWith(textPreview);
        } else {
          placeholder.replaceWith(textContainer);
        }
      } catch (textError) {
        console.error(`Error loading text file ${model.name}:`, textError);
        placeholder.innerHTML = `<i class="fa fa-exclamation-triangle"></i><br>Error loading text`;
      }
    } else {
      // No previewer for this type (other, plus 3D formats beyond GLB/FBX and PDFs): generic file tile
      const otherTile = document.createElement("div");
      otherTile.className = "other-tile";
      const ext = model.name.split('.').pop().toUpperCase();
      otherTile.innerHTML = `<i class="fa fa-file"></i><span class="other-ext">.${escapeHtml(ext)}</span>`;
      placeholder.replaceWith(otherTile);
    }
  } catch (error) {
    console.error(`Error loading ${model.type} content:`, error);
    errorHandler.reportAssetError(model.subtype || model.type, model.name, error);
    document.dispatchEvent(new CustomEvent('dave:error', { detail: { name: model.name, type: model.type } }));
    placeholder.innerHTML = `<i class="fa fa-exclamation-triangle"></i><br>Error loading ${model.type}`;
  }
}

function renderPage(pageIndex) {
  cancelTakeover();
  destroyDAV9000Terminal();
  markHadFiles();

  // Clean up resources of existing tiles before clearing them
  for (const tileElement of viewerContainer.childNodes) {
    if (tileElement.nodeType === Node.ELEMENT_NODE && tileElement.classList.contains('model-tile')) {
      memoryManager.cleanupTile(tileElement);
      // Clear loading state when tile is removed
      tileLoadingStates.delete(tileElement);
    }
  }

  viewerContainer.innerHTML = "";
  const startIndex = pageIndex * getItemsPerPage();
  const pageItems = filteredModelFiles.slice(startIndex, startIndex + getItemsPerPage());
  const selectedFiles = getSelectedFiles();

  pageItems.forEach((model, tileIndex) => {
    const tile = document.createElement("div");
    tile.className = "model-tile" + (selectedFiles.has(model.id) ? " selected" : "");
    tile.dataset.modelType = model.type;
    tile.dataset.modelName = model.name;
    tile.dataset.assetId = model.id;

    const selectionIndicator = document.createElement('div');
    selectionIndicator.className = 'selection-indicator';
    selectionIndicator.innerHTML = '<i class="fa fa-check"></i>';
    tile.appendChild(selectionIndicator);

    tile.addEventListener('mousedown', (e) => {
      if (e.shiftKey && e.target.closest('.selection-indicator')) {
        e.preventDefault(); // prevent browser text selection on shift+click
      }
    });

    tile.addEventListener('click', (e) => {
      if (e.target.closest('.fullscreen-btn') || e.target.closest('.scrub-bar-container')) {
        return;
      }
      if (e.target.closest('.selection-indicator')) {
        const globalIndex = startIndex + tileIndex;
        const lastIndex = getLastSelectedIndex();
        if (e.shiftKey && lastIndex >= 0) {
          selectRangeUI(filteredModelFiles, lastIndex, globalIndex);
        } else {
          toggleSelectionUI(model.id, globalIndex);
        }
      }
    });

    const fsBtn = document.createElement('button');
    fsBtn.className = 'fullscreen-btn';
    fsBtn.innerHTML = '<i class="fa fa-expand"></i>';
    fsBtn.onclick = () => showFullscreen(model);
    tile.appendChild(fsBtn);

    const editorInfo = getEditorForType(model.type, model.subtype);
    const isVideo = model.type === 'video';
    if (editorInfo || isVideo) {
      const editBtn = document.createElement('button');
      editBtn.className = 'edit-btn';
      editBtn.innerHTML = '<i class="fa fa-pen-to-square"></i>';
      editBtn.title = isVideo ? 'Edit video' : editorInfo.tip;
      editBtn.onclick = (e) => {
        e.stopPropagation();
        // Videos open Dave's built-in editor, images the embedded Photopea panel,
        // everything else its web editor.
        if (isVideo) showFullscreen(model);
        else if (model.type === 'image') photopeaPanel.open(model);
        else openInEditor(model);
      };
      tile.appendChild(editBtn);
    }

    tile.appendChild(createPlaceholder(model.type));
    tile.model = model;

    const nameDiv = document.createElement("div");
    nameDiv.className = model.type === "video" ? "video-name" : "model-name";
    nameDiv.textContent = model.name;
    tile.appendChild(nameDiv);

    const fileInfo = document.createElement("div");
    fileInfo.className = "file-info";
    const fileSize = model.size ?? model.file?.size ?? 0;
    const fileDate = model.lastModified ?? model.file?.lastModified ?? 0;
    fileInfo.innerHTML = `
      ${formatFileSize(fileSize)} •
      ${formatDate(fileDate)}
    `;
    tile.appendChild(fileInfo);

    viewerContainer.appendChild(tile);
    tileObserver.observe(tile);
  });

  updatePagination(Math.ceil(filteredModelFiles.length / getItemsPerPage()));
  document.dispatchEvent(new CustomEvent('dave:pageRender', { detail: { page: pageIndex, total: Math.ceil(filteredModelFiles.length / getItemsPerPage()) } }));

  // Show welcome message if no files loaded
  if (modelFiles.length === 0) {
    showWelcomeMessage();
  }
}

async function showFullscreen(model) {
  document.dispatchEvent(new CustomEvent('dave:fullscreen', { detail: { name: model.name, type: model.type } }));
  const fullscreenOverlay = document.getElementById('fullscreenOverlay');
  const fullscreenViewer = document.getElementById('fullscreenViewer');
  const fullscreenViewerWrap = document.getElementById('fullscreenViewerWrap');
  const fullscreenVideo = document.getElementById('fullscreenVideo');
  const fullscreenInfo = document.getElementById('fullscreenInfo');
  const fullscreenFilename = document.querySelector('.fullscreen-filename');
  const fullscreenDetails = document.querySelector('.fullscreen-details');
  const fullscreenPath = document.querySelector('.fullscreen-path');

  // Update file information
  fullscreenFilename.textContent = model.name;
  const fsSize = model.size ?? model.file?.size ?? 0;
  const fsDate = model.lastModified ?? model.file?.lastModified ?? 0;
  fullscreenDetails.textContent = `${formatFileSize(fsSize)} • ${model.type.toUpperCase()} • ${formatDate(fsDate)}`;
  fullscreenPath.textContent = model.fullPath || '';

  fullscreenOverlay.style.display = 'flex';
  fullscreenOverlay.style.opacity = '1';
  document.body.style.overflow = 'hidden';
  fullscreenViewer.innerHTML = '';
  fullscreenVideo.style.display = 'none';
  fullscreenViewerWrap.style.display = '';

  // Edit button in fullscreen
  const oldEditBtn = document.getElementById('fullscreenEditBtn');
  if (oldEditBtn) oldEditBtn.remove();
  const fsEditorInfo = getEditorForType(model.type, model.subtype);
  if (fsEditorInfo) {
    const editBtn = document.createElement('button');
    editBtn.id = 'fullscreenEditBtn';
    editBtn.className = 'fullscreen-edit-btn';
    editBtn.innerHTML = '<i class="fa fa-pen-to-square"></i>';
    editBtn.title = fsEditorInfo.tip;
    editBtn.onclick = () => openInEditor(model);
    fullscreenOverlay.appendChild(editBtn);
  }

  // Check if we should use the new asset handler system
  const useNewHandler = false; // Temporarily disabled to fix issues

  if (useNewHandler && model.subtype && assetHandlerFactory && assetHandlerFactory.isSupported) {
    try {
      if (assetHandlerFactory.isSupported(model.subtype)) {
        const cleanupInfo = await assetHandlerFactory.loadFullscreen(model, fullscreenViewer, {
          fullscreenVideo,
          fullscreenInfo
        });

        currentFullscreenViewer = {
          ...cleanupInfo,
          fileName: model.name,
          assetId: model.id
        };
        return;
      }
    } catch (error) {
      console.error('Error loading fullscreen with new handler:', error);
      // Fall back to legacy handler
    }
  }

  // Legacy fullscreen handling
  let fileUrl;
  let releaseFile = () => {};

  // From here until the viewer is ready, this stands in for it. Closing it, or
  // opening another file, makes a slow file give up instead of taking over later.
  const opening = {
    fileName: model.name,
    assetId: model.id,
    asset: model,
    closed: false,
    cleanup() { this.closed = true; }
  };
  currentFullscreenViewer = opening;
  const isCurrent = () => currentFullscreenViewer === opening && !opening.closed;

  try {
    ({ url: fileUrl, release: releaseFile } = await resolveAssetUrl(model));
    if (!isCurrent()) { releaseFile(); return; }

    // Now process based on file type
    if (model.subtype === "glb") {
      if (!customElements.get('model-viewer')) {
        const script = document.createElement('script');
        script.type = 'module';
        script.src = 'https://unpkg.com/@google/model-viewer@3.5.0/dist/model-viewer.min.js';
        document.head.appendChild(script);
        await new Promise(resolve => script.onload = resolve);
        if (!isCurrent()) { releaseFile(); return; }
      }

      const mv = document.createElement("model-viewer");
      mv.src = fileUrl;
      mv.setAttribute("camera-controls", "");
      mv.setAttribute("environment-image", "neutral");
      mv.setAttribute("animation-name", "*");
      mv.setAttribute("min-field-of-view", "10deg");
      mv.setAttribute("max-field-of-view", "120deg");
      mv.style.width = "100%";
      mv.style.height = "100%";
      fullscreenViewer.innerHTML = '';
      fullscreenViewer.appendChild(mv);
      fullscreenViewer.style.display = 'block';
      // Create inspector adapter and panel for GLB (lazy loaded)
      const [GLBInspectorAdapter, ModelInspectorPanel] = await Promise.all([
        getGLBInspectorAdapter(),
        getModelInspectorPanel()
      ]);
      if (!isCurrent()) { releaseFile(); return; }
      const glbAdapter = new GLBInspectorAdapter(mv);
      const glbInspector = new ModelInspectorPanel(glbAdapter);

      currentFullscreenViewer = {
        fileName: model.name,
        assetId: model.id,
        asset: model,
        inspector: glbInspector,
        cleanup: () => {
          glbInspector.dispose();
          glbAdapter.dispose();
          releaseFile();
        }
      };

    } else if (model.subtype === "fbx") {
      const container = document.createElement('div');
      container.style.width = '100%';
      container.style.height = '100%';
      container.className = 'three-viewer';
      fullscreenViewer.innerHTML = '';
      fullscreenViewer.appendChild(container);
      fullscreenViewer.style.display = 'block';

      const FBXViewer = await getFBXViewer();
      if (!isCurrent()) { releaseFile(); return; }
      const viewer = new FBXViewer(container, { enableZoom: true }); // Enable zoom in fullscreen
      memoryManager.registerFbxViewer(viewer);

      // Set error handler for fullscreen viewer
      viewer.onLoadError = (error) => {
        console.error(`Failed to load FBX file ${model.name} in fullscreen:`, error);
        errorHandler.reportAssetError('fbx', model.name, error);

        if (!container.isConnected) return memoryManager.disposeFbxViewer(viewer);

        // Show error in fullscreen
        fullscreenViewer.innerHTML = `
          <div class="fullscreen-error">
            <i class="fa fa-exclamation-triangle fa-2x"></i><br>
            Error loading FBX file<br>
            <small>${escapeHtml(error.message || 'Unknown error')}</small>
          </div>
        `;

        // Clean up the failed viewer
        memoryManager.disposeFbxViewer(viewer);
      };

      viewer.loadModel(fileUrl);

      // Create inspector adapter and panel for FBX (lazy loaded)
      const [FBXInspectorAdapter, ModelInspectorPanel] = await Promise.all([
        getFBXInspectorAdapter(),
        getModelInspectorPanel()
      ]);
      if (!isCurrent()) { memoryManager.disposeFbxViewer(viewer); releaseFile(); return; }
      const fbxAdapter = new FBXInspectorAdapter(viewer);
      const inspector = new ModelInspectorPanel(fbxAdapter);

      currentFullscreenViewer = {
        viewerInstance: viewer,
        inspector,
        cleanup: () => {
          console.log(`Cleaning up fullscreen FBX viewer for: ${model.name}`);
          inspector.dispose();
          fbxAdapter.dispose();
          memoryManager.disposeFbxViewer(viewer);
          releaseFile();
        },
        fileName: model.name,
        assetId: model.id,
        asset: model
      };

    } else if (model.type === "video") {
      fullscreenViewerWrap.style.display = 'block';
      fullscreenViewer.style.display = 'block';
      fullscreenVideo.style.display = 'none';

      const { videoEditor } = await import('../viewers/video_editor.js');
      if (!isCurrent()) { releaseFile(); return; }
      const ready = videoEditor.open(model, fileUrl);

      currentFullscreenViewer = {
        type: 'video',
        fileName: model.name,
        assetId: model.id,
        asset: model,
        videoEditor,
        cleanup: () => {
          videoEditor.close();
          releaseFile();
        }
      };
      await ready;

    } else if (model.type === "image") {
      fullscreenViewer.style.display = 'block';
      fullscreenVideo.style.display = 'none';

      // Use the new image viewer module
      const { imageViewer } = await import('../viewers/image_viewer.js');
      if (!isCurrent()) { releaseFile(); return; }
      const imageFiles = filteredModelFiles.filter(f => f.type === 'image');
      const imageIndex = imageFiles.findIndex(f => f.id === model.id);
      const ready = imageViewer.open(model, fileUrl, imageFiles, imageIndex);

      currentFullscreenViewer = {
        type: 'image',
        element: imageViewer.img,
        fileName: model.name,
        assetId: model.id,
        asset: model,
        imageViewer,
        cleanup: () => {
          imageViewer.close();
          releaseFile();
        }
      };
      // Store external ref so imageViewer navigation can update fileName
      window._ivExternalRef = currentFullscreenViewer;
      await ready;

    } else if (model.type === "audio") {
      fullscreenViewer.style.display = 'block';
      fullscreenVideo.style.display = 'none';

      const audioContainer = document.createElement("div");
      audioContainer.className = "fullscreen-audio";

      const audioHeader = document.createElement("div");
      audioHeader.className = "fullscreen-audio-header";
      const ext = model.name.split('.').pop().toUpperCase();
      audioHeader.innerHTML = '<i class="fa fa-music"></i> ' + ext;

      const audioControls = document.createElement("div");
      audioControls.className = "fullscreen-audio-controls";
      const audioElem = document.createElement("audio");
      audioElem.src = fileUrl;
      audioElem.controls = true;
      audioElem.style.width = "100%";

      audioControls.appendChild(audioElem);
      audioContainer.appendChild(audioHeader);
      audioContainer.appendChild(audioControls);

      fullscreenViewer.innerHTML = "";
      fullscreenViewer.appendChild(audioContainer);

      currentFullscreenViewer = {
        type: 'audio',
        element: audioElem,
        fileName: model.name,
        assetId: model.id,
        asset: model,
        cleanup: () => {
          audioElem.pause();
          audioElem.currentTime = 0;
          releaseFile();
        }
      };
    } else if (model.type === "font") {
      fullscreenViewer.style.display = 'flex'; // Use flex to center content
      fullscreenVideo.style.display = 'none';

      const fontDisplayContainer = document.createElement("div");
      fontDisplayContainer.className = "fullscreen-font-display"; // For styling

      // Get preview text (default or custom)
      const previewText = localStorage.getItem('fontPreviewText') ||
        "The quick brown fox jumps over the lazy dog. 0123456789";

      // Generate a unique font family name
      const fontId = `font-fullscreen-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

      try {
        await loadFont(fileUrl, fontId);
        if (!isCurrent()) { releaseFile(); return; }

        // Get the saved font size or use a larger default for fullscreen
        const savedFontSize = localStorage.getItem(`fontSize_${model.name}`) || localStorage.getItem('defaultFontSize') || '40';

        const textElement = document.createElement("p");
        textElement.style.fontFamily = fontId;
        textElement.textContent = previewText;
        textElement.style.fontSize = `${savedFontSize}px`;
        textElement.style.textAlign = "center";
        textElement.style.padding = "20px";
        textElement.style.wordBreak = "break-word";

        fontDisplayContainer.appendChild(textElement);
        fullscreenViewer.innerHTML = ""; // Clear any loading messages
        fullscreenViewer.appendChild(fontDisplayContainer);

        // Show and update the font size control
        const fontSizeControl = document.getElementById('fullscreenFontSizeControl');
        const fontSizeSlider = document.getElementById('fullscreenFontSizeSlider');
        const fontSizeValue = document.getElementById('fullscreenFontSizeValue');

        if (fontSizeControl && fontSizeSlider && fontSizeValue) {
          fontSizeControl.style.display = 'flex';
          fontSizeSlider.value = savedFontSize;
          fontSizeValue.textContent = savedFontSize;
        }

        currentFullscreenViewer = {
          type: 'font',
          fileName: model.name,
          assetId: model.id,
        asset: model,
          fontId: fontId, // Store fontId for potential cleanup if needed
          cleanup: () => {
            // Hide the font size control when exiting fullscreen
            const fontSizeControl = document.getElementById('fullscreenFontSizeControl');
            if (fontSizeControl) {
              fontSizeControl.style.display = 'none';
            }

            // Optional: remove font from document.fonts if it causes issues
            // document.fonts.delete(fontId);
            releaseFile();
          }
        };
      } catch (fontLoadError) {
        console.error(`Error loading font ${model.name} for fullscreen:`, fontLoadError);
        if (!isCurrent()) { releaseFile(); return; }
        fullscreenViewer.innerHTML = `<div class="fullscreen-error"><i class="fa fa-exclamation-triangle fa-2x"></i><br>Error loading font</div>`;
      }
    } else if (model.type === "text" || model.type === "ai") {
      fullscreenViewer.style.display = 'flex';
      fullscreenVideo.style.display = 'none';

      try {
        const result = await textHandler.loadFullscreen(model, fullscreenViewer, { isCurrent });
        if (!isCurrent()) { releaseFile(); return; }
        currentFullscreenViewer = {
          type: 'text',
          fileName: model.name,
          assetId: model.id,
        asset: model,
          cleanup: () => {
            if (result && result.cleanup) result.cleanup();
            releaseFile();
          }
        };
      } catch (textError) {
        console.error(`Error loading text file ${model.name} for fullscreen:`, textError);
        if (!isCurrent()) { releaseFile(); return; }
        fullscreenViewer.innerHTML = `<div class="fullscreen-error"><i class="fa fa-exclamation-triangle fa-2x"></i><br>Error loading text file</div>`;
      }
    } else {
      fullscreenViewer.style.display = 'flex';
      fullscreenVideo.style.display = 'none';
      const ext = model.name.split('.').pop().toUpperCase();
      const otherContainer = document.createElement("div");
      otherContainer.className = "fullscreen-other";
      otherContainer.innerHTML = `<i class="fa fa-file fa-4x"></i><span class="fullscreen-other-ext">.${escapeHtml(ext)}</span><span class="fullscreen-other-hint">No preview available for this file type</span>`;
      fullscreenViewer.innerHTML = "";
      fullscreenViewer.appendChild(otherContainer);
      currentFullscreenViewer = {
        type: 'other',
        fileName: model.name,
        assetId: model.id,
        asset: model,
        cleanup: () => {
          releaseFile();
        }
      };
    }
  } catch (error) {
    console.error("Error in showFullscreen:", error);
    // The error may belong to a file the user has already left
    if (currentFullscreenViewer?.asset !== model || opening.closed) { releaseFile(); return; }
    fullscreenViewer.innerHTML = `<div class="fullscreen-error"><i class="fa fa-exclamation-triangle fa-2x"></i><br>Error: ${escapeHtml(error.message)}</div>`;
  }
}

let isDirectoryPickerActive = false;

async function handleFolderSelection() {
  console.log("Selecting folder");
  if (isDirectoryPickerActive) {
    console.log("Directory picker is already active");
    return;
  }

  try {
    isDirectoryPickerActive = true;
    const dirHandle = await window.showDirectoryPicker({
      startIn: lastDirectoryHandle || 'downloads'
    });

    lastDirectoryHandle = dirHandle;

    try {
      const relativeParts = [];
      let current = dirHandle;
      while (current) {
        relativeParts.unshift(current.name);
        current = await current.getParent();
      }
      const fullPath = relativeParts.join('\\');
      console.log("Full path:", fullPath);
    } catch (error) {
      console.log("Could not get full path:", error);
    }

    await handleFolderPick(dirHandle);

    try {
      const { processFolderDrop } = await import('../viewers/tree_folder_view.js');
      await processFolderDrop(dirHandle);
    } catch (e) {
      console.warn('Could not update tree view:', e);
    }
  } catch (error) {
    console.error("Error selecting folder:", error);
    if (error.name !== 'AbortError') {
      alert(`Error: ${error.message}`);
    }
  } finally {
    isDirectoryPickerActive = false;
  }
}

async function loadFolderFromPath(path) {
  console.log("Attempting to load folder from path:", path);
  if (isDirectoryPickerActive) {
    console.log("Directory picker is already active");
    return;
  }

  try {
    isDirectoryPickerActive = true;
    if (lastDirectoryHandle && path) {
      try {
        const parts = path.split('\\').filter(p => p);
        let currentHandle = lastDirectoryHandle;

        for (const part of parts) {
          currentHandle = await currentHandle.getDirectoryHandle(part);
        }

        await handleFolderPick(currentHandle);
        return;
      } catch (error) {
        console.log("Failed to navigate from last handle:", error);
      }
    }

    const dirHandle = await window.showDirectoryPicker({
      startIn: lastDirectoryHandle || 'downloads'
    });

    lastDirectoryHandle = dirHandle;

    let fullPath = dirHandle.name;
    try {
      const relativeParts = [];
      let current = dirHandle;
      while (current) {
        relativeParts.unshift(current.name);
        current = await current.getParent();
      }
      fullPath = relativeParts.join('\\');
    } catch (error) {
      console.log("Could not get full path:", error);
    }

    await handleFolderPick(dirHandle);
  } catch (error) {
    console.error("Error loading folder from path:", error);
    if (error.name !== 'AbortError') {
      alert(`Error: ${error.message}`);
    }
  } finally {
    isDirectoryPickerActive = false;
  }
}


// Cloud browser modal instance
const cloudBrowser = new CloudBrowserModal();

// Source dropdown option handlers
document.querySelectorAll('.source-option').forEach(option => {
  option.addEventListener('click', async (e) => {
    e.stopPropagation();
    const source = option.dataset.source;
    const sourceDropdown = document.getElementById('sourceDropdown');
    if (sourceDropdown) sourceDropdown.classList.remove('active');

    switch (source) {
      case 'local':
        try {
          await handleFolderSelection();
        } catch (error) {
          console.error("Error in local folder pick:", error);
          alert(`Error: ${error.message}`);
        }
        break;
      case 's3':
        cloudBrowser.open('s3');
        break;
      case 'gdrive':
        try {
          const isAuth = await GDriveAuth.checkStatus();
          if (!isAuth) {
            const success = await GDriveAuth.login();
            if (!success) {
              alert('Google Drive login failed or was cancelled. Please try again.');
              return;
            }
            GDriveAuth.updateStatusIndicator(true);
          }
          cloudBrowser.open('gdrive');
        } catch (error) {
          console.error("Error with Google Drive:", error);
          alert(`Google Drive error: ${error.message}`);
        }
        break;
    }
  });
});

// Cloud storage settings (opened from settings dropdown)
const settingsModal = new SettingsModal();
const cloudSettingsRow = document.getElementById('cloudSettingsRow');
if (cloudSettingsRow) {
  cloudSettingsRow.addEventListener('click', () => settingsModal.open());
}

// Also keep backward compatibility if folderPickerButton is clicked directly (shouldn't happen with dropdown, but just in case)
if (folderPickerButton && !document.getElementById('sourceDropdown')) {
  folderPickerButton.addEventListener("click", async () => {
    try {
      await handleFolderSelection();
    } catch (error) {
      console.error("Error in folderPicker click:", error);
      alert(`Error: ${error.message}`);
    }
  });
}

// Listen for cloud files loaded from CloudBrowserModal or URL parsing
window.addEventListener('cloudFilesLoaded', (event) => {
  const { files, context, append = false } = event.detail;
  memoryManager.disposeAllFbxViewers();
  setModelFiles(files, { append });
  updateFilteredModelFiles();
  setCurrentPage(0);
  updatePagination(Math.ceil(filteredModelFiles.length / getItemsPerPage()));
  renderPage(getCurrentPage());
  document.dispatchEvent(new CustomEvent('dave:filesLoaded', { detail: { count: modelFiles.length } }));

  // Show cloud path bar if context is available
  if (context) {
    showCloudPathBar(context);
  }
});

function showCloudPathBar(context) {
  const pathBar = document.getElementById('cloudPathBar');
  const pathIcon = document.getElementById('cloudPathIcon');
  const pathBreadcrumb = document.getElementById('cloudPathBreadcrumb');
  const browseBtn = document.getElementById('cloudPathBrowse');
  if (!pathBar) return;

  // Update icon based on source
  pathIcon.className = context.source === 'gdrive'
    ? 'fab fa-google-drive cloud-path-icon'
    : 'fa fa-cloud cloud-path-icon';

  // Render breadcrumbs
  pathBreadcrumb.innerHTML = '';
  if (context.breadcrumbs) {
    context.breadcrumbs.forEach((crumb, i) => {
      if (i > 0) {
        const sep = document.createElement('span');
        sep.className = 'cloud-path-sep';
        sep.textContent = ' / ';
        pathBreadcrumb.appendChild(sep);
      }
      const item = document.createElement('span');
      item.className = 'cloud-path-item';
      item.textContent = crumb.name;
      pathBreadcrumb.appendChild(item);
    });
  }

  // Browse button reopens the cloud browser at the current location
  browseBtn.onclick = () => {
    if (context.source === 's3') {
      cloudBrowser.open('s3', { bucket: context.bucket, prefix: context.path, profileId: context.profileId });
    } else {
      cloudBrowser.open('gdrive', { folderId: context.folderId });
    }
  };

  // Open S3 / GDrive buttons
  const openS3Btn = document.getElementById('cloudPathOpenS3');
  const openGDriveBtn = document.getElementById('cloudPathOpenGDrive');
  if (openS3Btn) {
    openS3Btn.onclick = () => cloudBrowser.open('s3');
  }
  if (openGDriveBtn) {
    openGDriveBtn.onclick = async () => {
      try {
        const isAuth = await GDriveAuth.checkStatus();
        if (!isAuth) {
          const success = await GDriveAuth.login();
          if (!success) {
            alert('Google Drive login failed or was cancelled. Please try again.');
            return;
          }
          GDriveAuth.updateStatusIndicator(true);
        }
        cloudBrowser.open('gdrive');
      } catch (error) {
        console.error('Error opening Google Drive:', error);
        alert(`Google Drive error: ${error.message}`);
      }
    };
  }

  // Highlight current source button
  if (openS3Btn) openS3Btn.classList.toggle('active', context.source === 's3');
  if (openGDriveBtn) openGDriveBtn.classList.toggle('active', context.source === 'gdrive');

  pathBar.style.display = 'flex';
}

function hideCloudPathBar() {
  const pathBar = document.getElementById('cloudPathBar');
  if (pathBar) pathBar.style.display = 'none';
}


itemsOptions.forEach(option => {
  option.addEventListener('click', () => {
    // Update active state in dropdown
    itemsOptions.forEach(opt => opt.classList.remove('active'));
    option.classList.add('active');

    // Update items per page value via the proper UI function
    setItemsPerPage(parseInt(option.dataset.value));

    // Don't manually update the button text here - let the setItemsPerPage function handle it
    // This was causing a duplicate update that could lead to the wrong button being updated

    // Update page and render
    setCurrentPage(0);
    updatePagination(Math.ceil(filteredModelFiles.length / getItemsPerPage()));
    renderPage(getCurrentPage());
  });
});

sortOptions.forEach(option => {
  option.addEventListener('click', () => {
    sortOptions.forEach(opt => opt.classList.remove('active'));
    option.classList.add('active');
    const currentSort = getCurrentSort();
    setCurrentSort({ ...currentSort, field: option.dataset.value });
    sortFiles();
    setCurrentPage(0);
    updatePagination(Math.ceil(filteredModelFiles.length / getItemsPerPage()));
    renderPage(getCurrentPage());
  });
});

// Sort direction is now handled in ui.js

// Initialize UI and add pagination event listeners
initializeUI().then(() => {
  const { prevPageBtn, nextPageBtn } = getUIElements();

  if (prevPageBtn && nextPageBtn) {
    prevPageBtn.addEventListener("click", () => {
      const currentPage = getCurrentPage();
      if (currentPage > 0) {
        setCurrentPage(currentPage - 1);
        renderPage(getCurrentPage());
        updatePagination(Math.ceil(filteredModelFiles.length / getItemsPerPage()));
      }
    });

    nextPageBtn.addEventListener("click", () => {
      const currentPage = getCurrentPage();
      const maxPage = Math.ceil(filteredModelFiles.length / getItemsPerPage()) - 1;
      if (currentPage < maxPage) {
        setCurrentPage(currentPage + 1);
        renderPage(getCurrentPage());
        updatePagination(Math.ceil(filteredModelFiles.length / getItemsPerPage()));
      }
    });
  }
});

// Drag and Drop Handlers
function handleDragOver(e) {
  e.preventDefault();
  e.stopPropagation();
  viewerContainer.classList.add('drag-over');
}

function handleDragLeave(e) {
  e.preventDefault();
  e.stopPropagation();
  // Remove overlay when the cursor leaves the container entirely
  if (!viewerContainer.contains(e.relatedTarget)) {
    viewerContainer.classList.remove('drag-over');
  }
}

async function handleDrop(e) {
  e.preventDefault();
  e.stopPropagation();
  viewerContainer.classList.remove('drag-over');

  console.log("Drop event triggered");

  // Check for dropped cloud URLs (text/links dragged from browser)
  const droppedText = e.dataTransfer.getData('text/plain') || e.dataTransfer.getData('text/uri-list');
  if (droppedText && CloudStorage.isCloudUrl(droppedText)) {
    console.log("Cloud URL dropped:", droppedText);
    handleCloudUrl(droppedText);
    return;
  }

  let folderProcessed = false;

  try {
    // 1. Check for dropped folders using e.dataTransfer.items
    if (e.dataTransfer.items && e.dataTransfer.items.length > 0) {
      for (const item of e.dataTransfer.items) {
        if (item.kind === 'file') {
          // Attempt to get the entry as a FileSystemFileEntry or FileSystemDirectoryEntry
          const entry = item.webkitGetAsEntry();
          if (entry && entry.isDirectory) {
            try {
              const directoryHandle = await item.getAsFileSystemHandle();
              if (directoryHandle && directoryHandle.kind === 'directory') {
                console.log("Folder dropped:", directoryHandle.name);
                await handleFolderPick(directoryHandle); // Reuse existing function
                folderProcessed = true;
                break; // Process first folder and exit loop
              }
            } catch (err) {
              console.error("Error getting directory handle:", err);
              // Continue with other items or fallback
            }
          }
        }
      }
    }

    // 2. If no folder was processed, fall back to existing file processing logic
    if (!folderProcessed) {
      console.log("No folder processed, falling back to file processing");
      const droppedFiles = e.dataTransfer.files;
      console.log("Number of dropped files:", droppedFiles.length);

      // Clear existing files
      const newFiles = [];
      viewerContainer.innerHTML = "";

      // Process each dropped file
      for (const file of droppedFiles) {
        // Skip generic OS/system junk (.DS_Store, Thumbs.db, ...)
        if (isSystemFile(file.name)) {
          console.log("Skipping system file:", file.name);
          continue;
        }
        console.log("Processing file:", file.name, "size:", file.size, "type:", file.type);

        // Determine file type using centralized detector
        const typeInfo = detectFileType(file.name);

        if (typeInfo) {
          console.log("Adding file:", file.name, "as type:", typeInfo.type, "subtype:", typeInfo.subtype);
          newFiles.push({
            name: file.name,
            file,
            type: typeInfo.type,
            subtype: typeInfo.subtype,
            fullPath: file.name
          });
        }
      }

      setModelFiles(newFiles);
      console.log("Total files added:", modelFiles.length);

      if (modelFiles.length > 0) {
        // Display files
        updateFilteredModelFiles();
        setCurrentPage(0);
        updatePagination(Math.ceil(filteredModelFiles.length / getItemsPerPage()));
        renderPage(getCurrentPage());
        console.log("View updated with new files");
      } else {
        console.log("No supported files found in drop");
        alert("No supported files found. Please drop 3D models (GLB, GLTF, FBX, OBJ), videos (MP4, WebM, MOV), audio (MP3, WAV, OGG), images (JPG, PNG, GIF, WEBP, SVG), fonts (TTF, OTF, WOFF), documents (PDF), text files (TXT, MD, JSON, XML, CSV, YAML), or a folder containing them.");
      }
    }
  } catch (error) {
    console.error("Error processing dropped items:", error);
    alert(`Error processing dropped items: ${error.message}`);
  }
}

// Add event listener to stop all preview videos when returning to grid
document.getElementById('returnButton').addEventListener('click', () => {
  document.querySelectorAll('.preview-video').forEach(video => {
    video.pause();
    video.currentTime = 0;
  });
});

// Add drag and drop event listeners
viewerContainer.addEventListener('dragenter', handleDragOver);
viewerContainer.addEventListener('dragover', handleDragOver);
viewerContainer.addEventListener('dragleave', handleDragLeave);
viewerContainer.addEventListener('drop', handleDrop);

// Handle cloud URLs (pasted or dragged)
async function handleCloudUrl(url) {
  const source = CloudStorage.detectCloudSource(url);
  if (!source) return;

  // Check if subfolder loading is enabled
  const loadSubs = getLoadSubfolders();
  const depthSetting = getSubfolderDepth();
  const useRecursive = loadSubs && depthSetting !== 'off';

  try {
    if (source === 's3') {
      const parsed = CloudStorage.parseS3Url(url);
      if (parsed) {
        viewerContainer.innerHTML = `<div class="loading-message"><i class="fa fa-spinner fa-spin"></i> Loading from S3...</div>`;
        let files;
        if (useRecursive) {
          files = await CloudStorage.listFilesRecursive('s3', { bucket: parsed.bucket, prefix: parsed.prefix, maxDepth: depthSetting });
        } else {
          ({ files } = await CloudStorage.listFiles('s3', { bucket: parsed.bucket, prefix: parsed.prefix }));
        }
        if (files.length > 0) {
          window.dispatchEvent(new CustomEvent('cloudFilesLoaded', { detail: { files } }));
        } else {
          cloudBrowser.open('s3', { bucket: parsed.bucket, prefix: parsed.prefix });
        }
      }
    } else if (source === 'gdrive') {
      const parsed = CloudStorage.parseGDriveUrl(url);
      if (parsed && parsed.type === 'folder') {
        const isAuth = await GDriveAuth.checkStatus();
        if (!isAuth) {
          const success = await GDriveAuth.login();
          if (!success) {
            alert('Google Drive login required to access this link.');
            return;
          }
          GDriveAuth.updateStatusIndicator(true);
        }
        viewerContainer.innerHTML = `<div class="loading-message"><i class="fa fa-spinner fa-spin"></i> Loading from Google Drive...</div>`;
        let files;
        if (useRecursive) {
          files = await CloudStorage.listFilesRecursive('gdrive', { folderId: parsed.folderId, maxDepth: depthSetting });
        } else {
          ({ files } = await CloudStorage.listFiles('gdrive', { folderId: parsed.folderId }));
        }
        if (files.length > 0) {
          window.dispatchEvent(new CustomEvent('cloudFilesLoaded', { detail: { files } }));
        } else {
          cloudBrowser.open('gdrive', { folderId: parsed.folderId });
        }
      }
    }
  } catch (error) {
    console.error('Error handling cloud URL:', error);
    alert(`Failed to load cloud URL: ${error.message}`);
  }
}

// Expose handleCloudUrl for use from ui.js
window.handleCloudUrl = handleCloudUrl;

// Check GDrive status on startup
try {
  GDriveAuth.updateStatusIndicator(GDriveAuth.checkStatus());
} catch { /* ignore */ }

// Expose key functions to window for external access
window.assetLoading = {
  updateFilteredModelFiles,
  renderPage,
  updatePagination,
  getCurrentPage
};

export {
  getFilesFromDirectory,
  handleFolderPick,
  loadTileContent,
  renderPage,
  handleFolderSelection,
  loadFolderFromPath,
  handleDragOver,
  handleDragLeave,
  handleDrop,
  modelFiles,
  filteredModelFiles,
  updateFilteredModelFiles,
  sortFiles,
  updatePagination,
  showFullscreen,
  formatFileSize,
  formatDate,
  formatTime,
  createPlaceholder,
  lastDirectoryHandle,
  currentFullscreenViewer,
  tileObserver,
  observerOptions,
  folderPickerButton,
  viewerContainer,
  itemsOptions,
  itemsBtn,
  sortOptions,
  sortDirectionBtn
};
