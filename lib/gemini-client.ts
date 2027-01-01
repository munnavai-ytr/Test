'use client';

import { GoogleGenAI } from '@google/genai';
import { GEMINI_API_TIMEOUT_MS, STORAGE_GEMINI_API_KEY } from './constants';
import { maskApiKey } from './gemini-utils';
import type { GeminiApiMethod, GeminiModelEntry } from './types';

const LEGACY_SKILL_MAKER_KEY = 'svt_skill_maker_gemini_api_key';

export function getMaskedApiKeyDisplay(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function redactClientSecrets(text: string, apiKey?: string): string {
  let result = maskApiKey(text);
  const trimmedKey = apiKey?.trim();
  if (trimmedKey && trimmedKey.length >= 6) {
    const preview = getMaskedApiKeyDisplay(trimmedKey);
    result = result.split(trimmedKey).join(preview);
    try {
      const encoded = encodeURIComponent(trimmedKey);
      if (encoded !== trimmedKey) {
        result = result.split(encoded).join(preview);
      }
    } catch {
      // ignore encodeURIComponent edge cases
    }
  }
  return result;
}

export function getStoredGeminiApiKey(): string {
  if (typeof window === 'undefined') return '';
  try {
    const current = (window.localStorage.getItem(STORAGE_GEMINI_API_KEY) ?? '').trim();
    if (current) return current;

    const legacy = (window.localStorage.getItem(LEGACY_SKILL_MAKER_KEY) ?? '').trim();
    if (legacy) {
      window.localStorage.setItem(STORAGE_GEMINI_API_KEY, legacy);
      window.localStorage.removeItem(LEGACY_SKILL_MAKER_KEY);
      return legacy;
    }
    return '';
  } catch {
    return '';
  }
}

export function saveStoredGeminiApiKey(apiKey: string): boolean {
  if (typeof window === 'undefined') return false;
  const trimmed = apiKey.trim();
  if (!trimmed) return false;
  try {
    window.localStorage.setItem(STORAGE_GEMINI_API_KEY, trimmed);
    window.localStorage.removeItem(LEGACY_SKILL_MAKER_KEY);
    return true;
  } catch {
    return false;
  }
}

export function removeStoredGeminiApiKey(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(STORAGE_GEMINI_API_KEY);
    window.localStorage.removeItem(LEGACY_SKILL_MAKER_KEY);
  } catch {
    // ignore storage errors
  }
}

export function createBrowserGeminiClient(apiKey: string): GoogleGenAI {
  const key = apiKey.trim();
  if (!key) {
    throw new Error('Gemini API key is required. Add your key via the API Key button.');
  }
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      timeout: GEMINI_API_TIMEOUT_MS,
    },
  });
}

export function formatBrowserGeminiError(
  err: unknown,
  modelId?: string,
  apiKey?: string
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

  const sanitized = redactClientSecrets(rawMsg, apiKey);

  let hint = '';
  if (
    /API_KEY_INVALID|API key not valid|PERMISSION_DENIED|UNAUTHENTICATED|\b401\b|\b403\b/i.test(
      sanitized
    )
  ) {
    hint = ' Check your Gemini API key in the API Key sheet and verify it has access.';
  } else if (/RESOURCE_EXHAUSTED|\b429\b|quota|rate limit/i.test(sanitized)) {
    hint = ` Quota or rate limit hit${modelId ? ` for "${modelId}"` : ''}. Try again shortly or pick another model.`;
  } else if (/NOT_FOUND|\b404\b/i.test(sanitized)) {
    hint = modelId
      ? ` Model "${modelId}" was not found or is unavailable for your key. Pick another model.`
      : ' Model was not found. Pick another model.';
  }

  return `${sanitized}${hint}`.trim();
}

export function shouldFallbackToGenerateContent(err: unknown): boolean {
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

  return /interaction|UNIMPLEMENTED|NOT_FOUND|unsupported|not supported|does not support|not available|method not found|unknown model|invalid_argument|is not a function|Cannot read properties of undefined/i.test(
    rawMsg
  );
}

export async function listAllGeminiModelsClient(
  apiKey: string
): Promise<GeminiModelEntry[]> {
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
    throw new Error(formatBrowserGeminiError(err, undefined, apiKey));
  }

  models.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return models;
}

export interface BrowserTextRequest {
  apiKey: string;
  modelId: string;
  systemInstruction: string;
  prompt: string;
  jsonSchema?: Record<string, unknown>;
}

export interface BrowserTextResult {
  rawText: string;
  apiMethod: GeminiApiMethod;
}

export async function generateTextWithFallbackClient(
  req: BrowserTextRequest
): Promise<BrowserTextResult> {
  const ai = createBrowserGeminiClient(req.apiKey);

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
      throw new Error(`Gemini returned an empty response (status: ${status}).`);
    }

    return {
      rawText: text,
      apiMethod: 'interactions.create',
    };
  } catch (interactionsErr) {
    if (!shouldFallbackToGenerateContent(interactionsErr)) {
      throw new Error(
        formatBrowserGeminiError(interactionsErr, req.modelId, req.apiKey)
      );
    }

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
        throw new Error(
          'Gemini returned an empty response from generateContent.'
        );
      }

      return {
        rawText: text,
        apiMethod: 'models.generateContent',
      };
    } catch (fallbackErr) {
      throw new Error(
        formatBrowserGeminiError(fallbackErr, req.modelId, req.apiKey)
      );
    }
  }
}
