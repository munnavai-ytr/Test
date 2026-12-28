/**
 * Single source of truth for the Gemini model ID used across all server routes.
 * Uses `gemini-helium` (free-tier compatible; paid Gemini Pro requires a billing-enabled key).
 */
export const GEMINI_MODEL_ID = 'gemini-helium';

export const LEMO_REPO_URL = 'https://github.com/lemomo-ai/lemo-opuscar';
export const LEMO_LICENSE_URL = 'https://creativecommons.org/licenses/by-nc/4.0/';

export const STYLES_README_URL =
  'https://raw.githubusercontent.com/lemomo-ai/lemo-opuscar/main/styles/README.md';
export const STYLE_DOC_BASE_URL =
  'https://raw.githubusercontent.com/lemomo-ai/lemo-opuscar/main/styles';

export const THREE_JS_CDN_URL =
  'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js';

export const IMAGE_GEN_REQUIRED_FOLDERS = new Set<string>([
  'manga-panels',
  'text-flash-cuts',
  'comic-history',
]);

export const IMAGE_GEN_DISABLED_REASON =
  'Requires an image generator (not available in this canvas test).';

export const MAX_RETRIES = 2;
export const CANVAS_WIDTH = 720;
export const CANVAS_HEIGHT = 1280;
