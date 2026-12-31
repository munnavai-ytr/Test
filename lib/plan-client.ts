'use client';

import type { PlanApiResponse } from './types';

export interface GeneratePlanInput {
  modelId: string;
  script: string;
  style: {
    nameEn: string;
    folder: string;
    category: string;
  };
  styleMd: string;
}

export interface GeneratePlanResult {
  ok: boolean;
  data?: PlanApiResponse;
  error?: string;
  model: string;
  systemInstruction: string;
  promptSent: string;
  rawResponse: string;
  durationMs: number;
}

export async function generateShotPlanClient(
  input: GeneratePlanInput
): Promise<GeneratePlanResult> {
  const started = performance.now();
  try {
    const res = await fetch('/api/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const payload = (await res.json()) as Partial<GeneratePlanResult>;
    if (!res.ok || !payload.ok) {
      return {
        ok: false,
        error: payload.error || `Plan request failed (${res.status}).`,
        model: payload.model ?? input.modelId,
        systemInstruction: payload.systemInstruction ?? '',
        promptSent: payload.promptSent ?? '',
        rawResponse: payload.rawResponse ?? '',
        durationMs: payload.durationMs ?? Math.round(performance.now() - started),
      };
    }
    return payload as GeneratePlanResult;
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
