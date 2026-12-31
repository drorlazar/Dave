# Config Directory

This directory was used by the server-side cloud storage proxy, which was removed on 2026-12-31. Nothing reads it any more.

## Current Approach

Cloud storage credentials are now stored in the **browser's local storage** and managed via the in-app Settings UI (gear icon). No server is required.

See [docs/CLOUD_STORAGE.md](../docs/CLOUD_STORAGE.md) for setup instructions.

## Leftover Files

If you used the old proxy, this directory may still contain:
- `gdrive-credentials.json` - Google OAuth client credentials
- `gdrive-tokens.json` - Auto-generated after Google Drive login

These files are gitignored and will not be committed. You can delete them.
