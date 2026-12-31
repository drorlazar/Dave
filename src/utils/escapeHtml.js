// escapeHtml.js - File names, paths, error messages and anything else that comes
// from outside Dave must go through here before it is placed in an HTML string.

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape a value for use in HTML text or inside a quoted attribute. */
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ENTITIES[c]);
}
