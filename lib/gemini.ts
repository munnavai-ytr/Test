import { GoogleGenAI } from '@google/genai';
import { GEMINI_MODEL_ID } from './constants';

export { GEMINI_MODEL_ID };

let cachedClient: GoogleGenAI | null = null;

export function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Add it in Settings > Secrets.'
    );
  }
  if (!cachedClient) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
        timeout: 110_000,
      },
    });
  }
  return cachedClient;
}

export function hasBengaliScript(text: string): boolean {
  return /[\u0980-\u09FF]/.test(text);
}

export function stripMarkdownCodeFence(raw: string, languageHint?: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('```')) {
    return trimmed;
  }

  const lines = trimmed.split(/\r?\n/);
  const firstLine = lines[0].trim().toLowerCase();
  const matchesFence =
    firstLine === '```' ||
    firstLine.startsWith('```html') ||
    firstLine.startsWith('```json') ||
    firstLine.startsWith('```htm') ||
    (languageHint ? firstLine.startsWith(`\`\`\`${languageHint}`) : false);

  if (!matchesFence) {
    return trimmed;
  }

  let endIndex = lines.length - 1;
  while (endIndex > 0 && lines[endIndex].trim() === '') {
    endIndex -= 1;
  }

  if (endIndex > 0 && lines[endIndex].trim() === '```') {
    return lines.slice(1, endIndex).join('\n').trim();
  }

  return lines.slice(1).join('\n').trim();
}

export function extractHtmlDocument(raw: string): string {
  const cleaned = stripMarkdownCodeFence(raw, 'html');
  const doctypeIdx = cleaned.search(/<!doctype\s+html/i);
  const htmlIdx = cleaned.search(/<html[\s>]/i);
  const startIdx = doctypeIdx >= 0 ? doctypeIdx : htmlIdx;

  if (startIdx >= 0) {
    const slice = cleaned.slice(startIdx);
    const endMatch = slice.match(/<\/html\s*>/i);
    if (endMatch && typeof endMatch.index === 'number') {
      return slice.slice(0, endMatch.index + endMatch[0].length).trim();
    }
    return slice.trim();
  }

  return cleaned.trim();
}

export function formatGeminiError(err: unknown): {
  message: string;
  status: number;
} {
  if (!err) {
    return { message: 'Unknown Gemini API error.', status: 500 };
  }

  const rawMsg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : JSON.stringify(err);

  const errObj = err as { status?: number; code?: number; statusCode?: number };
  const statusCandidate =
    typeof errObj.status === 'number'
      ? errObj.status
      : typeof errObj.statusCode === 'number'
        ? errObj.statusCode
        : 500;

  let hint = '';
  if (/PERMISSION_DENIED|API_KEY_INVALID|403|401/i.test(rawMsg)) {
    hint =
      ' Check your GEMINI_API_KEY in Settings > Secrets and confirm it is valid for this model.';
  } else if (/RESOURCE_EXHAUSTED|429|quota/i.test(rawMsg)) {
    hint =
      ' Quota or rate limit hit for ' +
      GEMINI_MODEL_ID +
      '. Wait a moment and retry, or upgrade your API key quota in Settings > Secrets.';
  } else if (/NOT_FOUND|404/i.test(rawMsg)) {
    hint = ` Verify that model "${GEMINI_MODEL_ID}" is available for your API key.`;
  }

  const status =
    statusCandidate >= 400 && statusCandidate < 600 ? statusCandidate : 500;

  return {
    message: `${rawMsg}${hint}`.trim(),
    status,
  };
}
