'use client';

import { GoogleGenAI } from '@google/genai';
import { GEMINI_API_TIMEOUT_MS } from './constants';
import type { GeminiApiMethod, GeminiModelEntry } from './types';

export function maskApiKey(text: string, apiKey?: string): string {
  let result = text;
  if (apiKey && apiKey.trim().length >= 6) {
    const trimmed = apiKey.trim();
    result = result.split(trimmed).join(formatMaskedKeyPreview(trimmed));
  }
  // Mask any stray Google API key patterns
  result = result.replace(/AIza[0-9A-Za-z_-]{10,}/g, (match) =>
    formatMaskedKeyPreview(match)
  );
  // Mask ?key=... or &key=... query parameters
  result = result.replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');
  return result;
}

export function formatMaskedKeyPreview(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) {
    return '••••••';
  }
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function createBrowserGeminiClient(apiKey: string): GoogleGenAI {
  const trimmed = apiKey.trim();
  if (!trimmed) {
    throw new Error('No Gemini API key saved. Check the API Key button.');
  }
  return new GoogleGenAI({
    apiKey: trimmed,
    httpOptions: {
      timeout: GEMINI_API_TIMEOUT_MS,
    },
  });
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

export function formatClientGeminiError(
  err: unknown,
  apiKey?: string,
  modelId?: string
): string {
  if (!err) {
    return 'Unknown Gemini API error.';
  }

  let rawMsg: string;
  if (err instanceof Error) {
    rawMsg = err.message;
  } else if (typeof err === 'string') {
    rawMsg = err;
  } else {
    try {
      rawMsg = JSON.stringify(err);
    } catch {
      rawMsg = String(err);
    }
  }

  const sanitized = maskApiKey(rawMsg, apiKey);

  let hint = '';
  if (/API_KEY_INVALID|API key not valid|PERMISSION_DENIED|UNAUTHENTICATED|\b401\b|\b403\b/i.test(sanitized)) {
    hint = ' Check the API Key button and verify your Gemini API key is valid and enabled for this model.';
  } else if (/RESOURCE_EXHAUSTED|\b429\b|quota|rate limit/i.test(sanitized)) {
    hint = ` Quota or rate limit hit${modelId ? ` for "${modelId}"` : ''}. Wait a moment or check the API Key button to use a key with available quota.`;
  } else if (/NOT_FOUND|\b404\b/i.test(sanitized)) {
    hint = modelId
      ? ` Model "${modelId}" was not found or is unavailable for this key. Check the API Key button or pick another model.`
      : ' Model was not found. Check the API Key button or pick another model.';
  }

  return `${sanitized}${hint}`.trim();
}

function shouldFallbackToGenerateContent(err: unknown): boolean {
  if (!err) return false;
  const rawMsg =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : (() => {
            try {
              return JSON.stringify(err);
            } catch {
              return String(err);
            }
          })();

  // Never fallback on authentication or quota errors
  if (
    /API_KEY_INVALID|API key not valid|PERMISSION_DENIED|UNAUTHENTICATED|RESOURCE_EXHAUSTED|\b401\b|\b403\b|\b429\b/i.test(
      rawMsg
    )
  ) {
    return false;
  }

  // Fallback when Interactions API is missing/unsupported/not implemented for this model
  const errObj = err as { status?: number; statusCode?: number; code?: number };
  const status =
    typeof errObj.status === 'number'
      ? errObj.status
      : typeof errObj.statusCode === 'number'
        ? errObj.statusCode
        : typeof errObj.code === 'number'
          ? errObj.code
          : 0;

  if (status === 404 || status === 405 || status === 501 || status === 400) {
    return true;
  }

  if (
    /interaction|UNIMPLEMENTED|NOT_FOUND|unsupported|not supported|does not support|not available|method not found|unknown model|invalid_argument/i.test(
      rawMsg
    )
  ) {
    return true;
  }

  // Also fallback if ai.interactions is missing at runtime
  if (/is not a function|Cannot read properties of undefined/i.test(rawMsg)) {
    return true;
  }

  return false;
}

export async function listAllGeminiModels(apiKey: string): Promise<GeminiModelEntry[]> {
  const ai = createBrowserGeminiClient(apiKey);
  const models: GeminiModelEntry[] = [];
  const seen = new Set<string>();

  try {
    const pager = await ai.models.list({ config: { pageSize: 100 } });
    for await (const model of pager) {
      const resourceName = (model.name ?? '').trim();
      if (!resourceName) continue;
      const id = resourceName.startsWith('models/')
        ? resourceName.slice('models/'.length)
        : resourceName;
      if (!id || seen.has(id)) continue;
      seen.add(id);

      models.push({
        id,
        resourceName,
        displayName: (model.displayName ?? '').trim() || id,
        description: model.description,
        supportedActions: Array.isArray(model.supportedActions)
          ? model.supportedActions
          : undefined,
      });
    }
  } catch (err) {
    throw new Error(formatClientGeminiError(err, apiKey));
  }

  models.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return models;
}

export interface TextGenerationRequest {
  apiKey: string;
  modelId: string;
  systemInstruction: string;
  prompt: string;
  jsonSchema?: Record<string, unknown>;
}

export interface TextGenerationResult {
  rawText: string;
  apiMethod: GeminiApiMethod;
}

export async function generateTextWithFallback(
  req: TextGenerationRequest
): Promise<TextGenerationResult> {
  const ai = createBrowserGeminiClient(req.apiKey);

  // Primary: ai.interactions.create
  try {
    const interaction = await ai.interactions.create({
      model: req.modelId,
      system_instruction: req.systemInstruction,
      input: req.prompt,
      store: false,
      ...(req.jsonSchema
        ? {
            response_format: {
              type: 'text' as const,
              mime_type: 'application/json' as const,
              schema: req.jsonSchema,
            },
          }
        : {}),
    });

    const text = interaction.output_text?.trim() ?? '';
    if (!text) {
      const status = String(
        (interaction as { status?: string }).status ?? 'unknown'
      );
      throw new Error(
        `Gemini returned an empty response (status: ${status}).`
      );
    }

    return {
      rawText: text,
      apiMethod: 'interactions.create',
    };
  } catch (interactionsErr) {
    if (!shouldFallbackToGenerateContent(interactionsErr)) {
      throw new Error(
        formatClientGeminiError(interactionsErr, req.apiKey, req.modelId)
      );
    }

    // Fallback: ai.models.generateContent with the EXACT same request & model
    try {
      const response = await ai.models.generateContent({
        model: req.modelId,
        contents: req.prompt,
        config: {
          systemInstruction: req.systemInstruction,
          ...(req.jsonSchema
            ? {
                responseMimeType: 'application/json',
                responseJsonSchema: req.jsonSchema,
              }
            : {}),
        },
      });

      const text = response.text?.trim() ?? '';
      if (!text) {
        throw new Error('Gemini returned an empty response from generateContent.');
      }

      return {
        rawText: text,
        apiMethod: 'models.generateContent',
      };
    } catch (fallbackErr) {
      throw new Error(
        formatClientGeminiError(fallbackErr, req.apiKey, req.modelId)
      );
    }
  }
}
