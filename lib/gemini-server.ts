import { GoogleGenAI } from '@google/genai';
import { GEMINI_API_TIMEOUT_MS } from './constants';
import { maskApiKey } from './gemini-utils';
import type { GeminiApiMethod, GeminiModelEntry } from './types';

function redactServerSecrets(text: string): string {
  let result = maskApiKey(text);
  const serverKey = process.env.GEMINI_API_KEY?.trim();
  if (serverKey && serverKey.length >= 6) {
    const preview =
      serverKey.length <= 8
        ? '••••••'
        : `${serverKey.slice(0, 4)}••••${serverKey.slice(-4)}`;
    result = result.split(serverKey).join(preview);
  }
  return result;
}

export function getServerGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Add it in the Settings > Secrets panel.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: { 'User-Agent': 'aistudio-build' },
      timeout: GEMINI_API_TIMEOUT_MS,
    },
  });
}

export function formatServerGeminiError(err: unknown, modelId?: string): string {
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

  const sanitized = redactServerSecrets(rawMsg);

  let hint = '';
  if (
    /API_KEY_INVALID|API key not valid|PERMISSION_DENIED|UNAUTHENTICATED|\b401\b|\b403\b/i.test(
      sanitized
    )
  ) {
    hint =
      ' Check GEMINI_API_KEY in the Settings > Secrets panel and verify it is valid and enabled for this model.';
  } else if (/RESOURCE_EXHAUSTED|\b429\b|quota|rate limit/i.test(sanitized)) {
    hint = ` Quota or rate limit hit${modelId ? ` for "${modelId}"` : ''}. Try again shortly or check your billing/quota in Settings > Secrets.`;
  } else if (/NOT_FOUND|\b404\b/i.test(sanitized)) {
    hint = modelId
      ? ` Model "${modelId}" was not found or is unavailable for the configured key. Pick another model.`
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

export async function listAllGeminiModelsServer(): Promise<GeminiModelEntry[]> {
  const ai = getServerGeminiClient();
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
    throw new Error(formatServerGeminiError(err));
  }

  models.sort((a, b) => a.displayName.localeCompare(b.displayName));
  return models;
}

export interface ServerTextRequest {
  modelId: string;
  systemInstruction: string;
  prompt: string;
  jsonSchema?: Record<string, unknown>;
}

export interface ServerTextResult {
  rawText: string;
  apiMethod: GeminiApiMethod;
}

export async function generateTextWithFallbackServer(
  req: ServerTextRequest
): Promise<ServerTextResult> {
  const ai = getServerGeminiClient();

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
      throw new Error(formatServerGeminiError(interactionsErr, req.modelId));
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
      throw new Error(formatServerGeminiError(fallbackErr, req.modelId));
    }
  }
}

export interface ServerMultimodalRequest {
  modelId: string;
  systemInstruction: string;
  interactionInput: Array<Record<string, unknown>>;
  generateContentParts: Array<Record<string, unknown>>;
}

export async function generateMultimodalWithFallbackServer(
  req: ServerMultimodalRequest
): Promise<ServerTextResult> {
  const ai = getServerGeminiClient();

  try {
    const interaction = await ai.interactions.create({
      model: req.modelId,
      system_instruction: req.systemInstruction,
      input: req.interactionInput as unknown as Parameters<
        typeof ai.interactions.create
      >[0]['input'],
      store: false,
    });

    const text = interaction.output_text?.trim() ?? '';
    if (!text) {
      const status = String(
        (interaction as { status?: string }).status ?? 'unknown'
      );
      throw new Error(`Gemini returned an empty analysis (status: ${status}).`);
    }

    return {
      rawText: text,
      apiMethod: 'interactions.create',
    };
  } catch (interactionsErr) {
    if (!shouldFallbackToGenerateContent(interactionsErr)) {
      throw new Error(formatServerGeminiError(interactionsErr, req.modelId));
    }

    try {
      const response = await ai.models.generateContent({
        model: req.modelId,
        contents: [
          {
            role: 'user',
            parts: req.generateContentParts,
          },
        ] as unknown as Parameters<typeof ai.models.generateContent>[0]['contents'],
        config: {
          systemInstruction: req.systemInstruction,
        },
      });

      const text = response.text?.trim() ?? '';
      if (!text) {
        throw new Error(
          'Gemini returned an empty analysis from generateContent.'
        );
      }

      return {
        rawText: text,
        apiMethod: 'models.generateContent',
      };
    } catch (fallbackErr) {
      throw new Error(formatServerGeminiError(fallbackErr, req.modelId));
    }
  }
}

export function httpStatusFromGeminiError(message: string): number {
  if (/GEMINI_API_KEY is not configured/i.test(message)) return 503;
  if (/API_KEY_INVALID|API key not valid|\b401\b/i.test(message)) return 401;
  if (/PERMISSION_DENIED|\b403\b/i.test(message)) return 403;
  if (/RESOURCE_EXHAUSTED|\b429\b|quota|rate limit/i.test(message)) return 429;
  if (/NOT_FOUND|\b404\b/i.test(message)) return 404;
  return 500;
}
