import {
  IMAGE_GEN_DISABLED_REASON,
  IMAGE_GEN_REQUIRED_FOLDERS,
  STYLE_DOC_BASE_URL,
  STYLES_README_URL,
} from './constants';
import type {
  StyleCategoryGroup,
  StyleDocResponse,
  StyleEntry,
  StylesListResponse,
} from './types';

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

interface CachedList {
  data: Omit<StylesListResponse, 'cached' | 'durationMs'>;
  expiresAt: number;
}

interface CachedDoc {
  data: Omit<StyleDocResponse, 'cached' | 'durationMs'>;
  expiresAt: number;
}

let listCache: CachedList | null = null;
let listInFlight: Promise<CachedList> | null = null;

const docCache = new Map<string, CachedDoc>();
const docInFlight = new Map<string, Promise<CachedDoc>>();

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim();
}

export function parseStylesReadme(markdown: string): {
  categories: StyleCategoryGroup[];
  totalCount: number;
  disabledCount: number;
} {
  const lines = markdown.split(/\r?\n/);
  const categories: StyleCategoryGroup[] = [];
  let currentCategory: StyleCategoryGroup | null = null;
  let totalCount = 0;
  let disabledCount = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (line.startsWith('## ')) {
      const heading = line.slice(3).trim();
      if (heading) {
        currentCategory = { category: heading, styles: [] };
        categories.push(currentCategory);
      }
      continue;
    }

    if (!currentCategory || !line.startsWith('|')) {
      continue;
    }

    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());

    if (cells.length < 3) continue;

    // Skip markdown table header and divider rows
    const firstCellLower = cells[0].toLowerCase();
    if (
      firstCellLower === 'style' ||
      cells.every((cell) => /^:?-{2,}:?$/.test(cell))
    ) {
      continue;
    }

    const nameRaw = cells[0];
    const nameZh = stripInlineMarkdown(cells[1] ?? '');
    const folderCell = cells[2] ?? '';
    const demo = stripInlineMarkdown(cells[3] ?? '');
    const formerly = stripInlineMarkdown(cells[4] ?? '');

    // Extract folder and relative path from e.g. [`caption-news`](caption-news/STYLE.md)
    const linkMatch = folderCell.match(
      /\[`?([a-z0-9-]+)`?\]\(([a-z0-9-]+\/STYLE\.md)\)/i
    );
    const folderMatch =
      linkMatch ?? folderCell.match(/`?([a-z0-9-]+)`?/i);

    if (!folderMatch) continue;

    const folder = folderMatch[1].toLowerCase();
    if (!/^[a-z0-9-]+$/.test(folder)) continue;

    const styleMdPath =
      linkMatch && linkMatch[2] ? linkMatch[2] : `${folder}/STYLE.md`;

    const hasStarMarker = nameRaw.includes('✦');
    const cleanNameEn = stripInlineMarkdown(nameRaw)
      .replace(/✦/g, '')
      .trim();

    const disabled =
      IMAGE_GEN_REQUIRED_FOLDERS.has(folder) || hasStarMarker;

    const entry: StyleEntry = {
      nameEn: cleanNameEn || folder,
      nameZh,
      folder,
      category: currentCategory.category,
      formerly,
      demo,
      disabled,
      disabledReason: disabled ? IMAGE_GEN_DISABLED_REASON : undefined,
      styleMdPath,
    };

    currentCategory.styles.push(entry);
    totalCount += 1;
    if (disabled) disabledCount += 1;
  }

  return {
    categories: categories.filter((c) => c.styles.length > 0),
    totalCount,
    disabledCount,
  };
}

export async function getStylesList(forceRefresh = false): Promise<StylesListResponse> {
  const started = Date.now();
  const now = Date.now();

  if (!forceRefresh && listCache && listCache.expiresAt > now) {
    return {
      ...listCache.data,
      cached: true,
      durationMs: Date.now() - started,
    };
  }

  if (!forceRefresh && listInFlight) {
    const res = await listInFlight;
    return {
      ...res.data,
      cached: true,
      durationMs: Date.now() - started,
    };
  }

  const fetchPromise = (async (): Promise<CachedList> => {
    const response = await fetch(STYLES_README_URL, {
      headers: {
        Accept: 'text/plain, text/markdown',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      throw new Error(
        `Failed to fetch style index from GitHub (${response.status} ${response.statusText}).`
      );
    }

    const markdown = await response.text();
    const sizeBytes = Buffer.byteLength(markdown, 'utf8');
    const parsed = parseStylesReadme(markdown);

    if (parsed.totalCount === 0) {
      throw new Error(
        'Style index was fetched, but no style tables could be parsed from README.md.'
      );
    }

    const cachedEntry: CachedList = {
      data: {
        categories: parsed.categories,
        totalCount: parsed.totalCount,
        disabledCount: parsed.disabledCount,
        sourceUrl: STYLES_README_URL,
        sizeBytes,
        fetchedAt: new Date().toISOString(),
      },
      expiresAt: Date.now() + CACHE_TTL_MS,
    };

    listCache = cachedEntry;
    return cachedEntry;
  })();

  listInFlight = fetchPromise;
  try {
    const result = await fetchPromise;
    return {
      ...result.data,
      cached: false,
      durationMs: Date.now() - started,
    };
  } finally {
    if (listInFlight === fetchPromise) {
      listInFlight = null;
    }
  }
}

export async function getStyleDoc(folderInput: string): Promise<StyleDocResponse> {
  const started = Date.now();
  const folder = folderInput.trim().toLowerCase();

  if (!/^[a-z0-9-]+$/.test(folder)) {
    throw new Error(`Invalid style folder name: "${folderInput}".`);
  }

  // Validate against live fetched allowlist before making outbound request
  const list = await getStylesList(false);
  const found = list.categories
    .flatMap((group) => group.styles)
    .find((s) => s.folder === folder);

  if (!found) {
    throw new Error(`Style "${folder}" was not found in the Lemo-Opuscar index.`);
  }

  if (found.disabled) {
    throw new Error(
      found.disabledReason ??
        `Style "${found.nameEn}" (${folder}) requires an image generator.`
    );
  }

  const now = Date.now();
  const cached = docCache.get(folder);
  if (cached && cached.expiresAt > now) {
    return {
      ...cached.data,
      cached: true,
      durationMs: Date.now() - started,
    };
  }

  const existingFlight = docInFlight.get(folder);
  if (existingFlight) {
    const res = await existingFlight;
    return {
      ...res.data,
      cached: true,
      durationMs: Date.now() - started,
    };
  }

  const sourceUrl = `${STYLE_DOC_BASE_URL}/${encodeURIComponent(folder)}/STYLE.md`;

  const fetchPromise = (async (): Promise<CachedDoc> => {
    const response = await fetch(sourceUrl, {
      headers: {
        Accept: 'text/plain, text/markdown',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      throw new Error(
        `Failed to fetch ${folder}/STYLE.md from GitHub (${response.status} ${response.statusText}).`
      );
    }

    const content = await response.text();
    if (!content.trim()) {
      throw new Error(`Fetched ${folder}/STYLE.md is empty.`);
    }

    const sizeBytes = Buffer.byteLength(content, 'utf8');
    const entry: CachedDoc = {
      data: {
        folder,
        fileName: `styles/${folder}/STYLE.md`,
        sourceUrl,
        content,
        sizeBytes,
        fetchedAt: new Date().toISOString(),
      },
      expiresAt: Date.now() + CACHE_TTL_MS,
    };

    docCache.set(folder, entry);
    return entry;
  })();

  docInFlight.set(folder, fetchPromise);
  try {
    const result = await fetchPromise;
    return {
      ...result.data,
      cached: false,
      durationMs: Date.now() - started,
    };
  } finally {
    if (docInFlight.get(folder) === fetchPromise) {
      docInFlight.delete(folder);
    }
  }
}
