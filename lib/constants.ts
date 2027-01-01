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

export const GEMINI_API_TIMEOUT_MS = 300_000; // 300 seconds
export const STORAGE_MODEL_ID = 'svt_selected_model_id';
export const STORAGE_SKILLS = 'svt_saved_skills';
export const STORAGE_GEMINI_API_KEY = 'svt_gemini_api_key';
export const SKILL_MAKER_DB_NAME = 'svt_skill_maker_db';
export const MAX_SKILL_CHARS = 100_000;

