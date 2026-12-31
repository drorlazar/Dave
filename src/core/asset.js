// asset.js - The one answer to "which file is this?" and "how do I read it?"
//
// An asset is the plain object the grid works with: { name, type, subtype, fullPath, ... }.
// Its bytes come from exactly one of:
//   file       a File the user opened or dropped
//   remoteUrl  a file an agent sent through the local helper
//   source     's3' or 'gdrive', read through the user's own credentials
//
// Two assets may share a name, so nothing may identify an asset by name: use asset.id.

import * as CloudStorage from '../cloud/CloudStorageProvider.js';

function locationOf(asset) {
  if (asset.source === 's3') return `s3:${asset.cloudProfileId || ''}/${asset.cloudBucket || ''}/${asset.cloudKey}`;
  if (asset.source === 'gdrive') return `gdrive:${asset.cloudFileId}`;
  if (asset.remoteUrl) return `agent:${asset.fullPath}`;
  return `local:${asset.fullPath || asset.name}`;
}

/**
 * Give every asset an id made from where it lives, so loading the same folder
 * again gives the same ids. Files whose location is unknown beyond the name
 * (dropped files) get #2, #3 and so on.
 * @returns the same array
 */
export function assignAssetIds(assets) {
  const seen = new Map();
  for (const asset of assets) {
    const location = locationOf(asset);
    const count = (seen.get(location) || 0) + 1;
    seen.set(location, count);
    asset.id = count === 1 ? location : `${location}#${count}`;
  }
  return assets;
}

export const findAsset = (assets, id) => assets.find(asset => asset.id === id);

/**
 * An address the browser can load this asset from. Call release() when done.
 * @returns {Promise<{ url: string, release: () => void }>}
 */
export async function resolveAssetUrl(asset) {
  let url;
  if (asset.file) url = URL.createObjectURL(asset.file);
  else if (asset.remoteUrl) url = asset.remoteUrl;
  else if (asset.source === 's3' || asset.source === 'gdrive') url = await CloudStorage.getFileUrl(asset);
  else throw new Error(`Dave does not know where to read ${asset.name} from`);

  return {
    url,
    release: () => { if (url.startsWith('blob:')) URL.revokeObjectURL(url); },
  };
}

/** The asset's contents. Rejects when they cannot be read. */
export async function readAssetBlob(asset) {
  if (asset.file) return asset.file;
  const { url, release } = await resolveAssetUrl(asset);
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Could not read ${asset.name} (HTTP ${response.status})`);
    return await response.blob();
  } finally {
    release();
  }
}

/** One file name per asset, in order, with repeats numbered: a.png, a (2).png. */
export function uniqueNames(assets) {
  const taken = new Set(assets.map(asset => asset.name.toLowerCase()));
  const used = new Set();
  return assets.map(({ name }) => {
    let result = name;
    if (used.has(name.toLowerCase())) {
      const dot = name.lastIndexOf('.');
      const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
      for (let n = 2; taken.has(result.toLowerCase()); n++) result = `${stem} (${n})${ext}`;
      taken.add(result.toLowerCase());
    }
    used.add(result.toLowerCase());
    return result;
  });
}
