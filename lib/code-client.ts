'use client';

import type { CodeApiResponse, ShotPlan } from './types';

export interface GenerateCodeInput {
  modelId: string;
  script: string;
  style: {
    nameEn: string;
    folder: string;
    category: string;
  };
  styleMd: string;
  plan: ShotPlan;
  isRetry?: boolean;
  previousCode?: string;
  failureReport?: string;
}

export interface GenerateCodeResult {
  ok: boolean;
  data?: CodeApiResponse;
  error?: string;
  model: string;
  systemInstruction: string;
  promptSent: string;
  rawResponse: string;
  durationMs: number;
}

export async function generateCanvasCodeClient(
  input: GenerateCodeInput
): Promise<GenerateCodeResult> {
  const started = performance.now();
  try {
    const res = await fetch('/api/code', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const payload = (await res.json()) as Partial<GenerateCodeResult>;
    if (!res.ok || !payload.ok) {
      return {
        ok: false,
        error: payload.error || `Code generation request failed (${res.status}).`,
        model: payload.model ?? input.modelId,
        systemInstruction: payload.systemInstruction ?? '',
        promptSent: payload.promptSent ?? '',
        rawResponse: payload.rawResponse ?? '',
        durationMs: payload.durationMs ?? Math.round(performance.now() - started),
      };
    }
    return payload as GenerateCodeResult;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      model: input.modelId,
      systemInstruction: '',
      promptSent: '',
      rawResponse: '',
      durationMs: Math.round(performance.now() - started),
    };
  }
}
