'use client';

import {
  formatBrowserGeminiError,
  generateTextWithFallbackClient,
} from './gemini-client';
import { hasBengaliScript, stripMarkdownCodeFence } from './gemini-utils';
import type { PlanApiResponse, ShotItem, ShotPlan } from './types';

export interface GeneratePlanInput {
  apiKey: string;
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

const PLAN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    language: { type: 'string' },
    totalDurationSec: { type: 'number' },
    uses3D: { type: 'boolean' },
    visualPalette: {
      type: 'array',
      items: { type: 'string' },
    },
    typographyNotes: { type: 'string' },
    shots: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'number' },
          startSec: { type: 'number' },
          endSec: { type: 'number' },
          onScreenText: { type: 'string' },
          visuals: { type: 'string' },
          motion: { type: 'string' },
          transition: { type: 'string' },
        },
        required: [
          'id',
          'startSec',
          'endSec',
          'onScreenText',
          'visuals',
          'motion',
          'transition',
        ],
      },
    },
  },
  required: [
    'title',
    'language',
    'totalDurationSec',
    'uses3D',
    'visualPalette',
    'typographyNotes',
    'shots',
  ],
};

function sanitizeShotPlan(raw: unknown): ShotPlan {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Plan response is not a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  const rawShots = Array.isArray(obj.shots) ? obj.shots : [];
  if (rawShots.length === 0) {
    throw new Error('Plan JSON returned an empty shots array.');
  }

  let totalDur = Number(obj.totalDurationSec);
  if (!Number.isFinite(totalDur)) totalDur = 15;
  totalDur = Math.max(10, Math.min(45, Math.round(totalDur * 10) / 10));

  const shots: ShotItem[] = rawShots.map((s, idx) => {
    const item = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
    const startSec = Number.isFinite(Number(item.startSec))
      ? Math.max(0, Math.round(Number(item.startSec) * 100) / 100)
      : idx * (totalDur / rawShots.length);
    const endSec = Number.isFinite(Number(item.endSec))
      ? Math.min(
          totalDur,
          Math.max(startSec + 0.2, Math.round(Number(item.endSec) * 100) / 100)
        )
      : Math.min(totalDur, (idx + 1) * (totalDur / rawShots.length));

    return {
      id: Number.isFinite(Number(item.id)) ? Number(item.id) : idx + 1,
      startSec,
      endSec,
      onScreenText: typeof item.onScreenText === 'string' ? item.onScreenText : '',
      visuals: typeof item.visuals === 'string' ? item.visuals : '',
      motion: typeof item.motion === 'string' ? item.motion : '',
      transition: typeof item.transition === 'string' ? item.transition : '',
    };
  });

  const lastShot = shots[shots.length - 1];
  if (lastShot) {
    lastShot.endSec = Math.max(lastShot.startSec + 0.2, totalDur);
    if (lastShot.endSec > totalDur) {
      totalDur = Math.min(45, Math.round(lastShot.endSec * 10) / 10);
    }
  }

  const palette = Array.isArray(obj.visualPalette)
    ? obj.visualPalette.filter((x): x is string => typeof x === 'string')
    : [];

  return {
    title:
      typeof obj.title === 'string' && obj.title.trim()
        ? obj.title.trim()
        : 'Untitled Shot Plan',
    language:
      typeof obj.language === 'string' && obj.language.trim()
        ? obj.language.trim()
        : 'en',
    totalDurationSec: totalDur,
    uses3D: Boolean(obj.uses3D),
    visualPalette: palette,
    typographyNotes:
      typeof obj.typographyNotes === 'string' ? obj.typographyNotes : '',
    shots,
  };
}

export async function generateShotPlanClient(
  input: GeneratePlanInput
): Promise<GeneratePlanResult> {
  const started = performance.now();
  const apiKey = (input.apiKey ?? '').trim();
  const modelId = (input.modelId ?? '').trim();
  const script = (input.script ?? '').trim();
  const styleName = (input.style?.nameEn ?? '').trim();
  const styleFolder = (input.style?.folder ?? '').trim();
  const styleCategory = (input.style?.category ?? '').trim();
  const styleMd = typeof input.styleMd === 'string' ? input.styleMd : '';

  let systemInstruction = '';
  let promptSent = '';
  let rawResponse = '';

  try {
    if (!apiKey) {
      throw new Error('A Gemini API key is required.');
    }
    if (!modelId) {
      throw new Error('A Gemini model must be selected.');
    }
    if (!script) {
      throw new Error('Script text is required.');
    }
    if (script.length > 6000) {
      throw new Error('Script is too long (maximum 6,000 characters).');
    }
    if (!styleFolder || !styleMd.trim()) {
      throw new Error('Style metadata and full STYLE.md text are required.');
    }
    if (styleMd.length > 120_000) {
      throw new Error('STYLE.md payload exceeds maximum size.');
    }

    const usesBengali = hasBengaliScript(script);
    const wordCount = script.split(/\s+/).filter(Boolean).length;
    const suggestedDuration = Math.max(
      10,
      Math.min(45, Math.round(wordCount / 2.2) + 4)
    );
    const isLikely3D =
      /3d|miniature|diorama|voxel|low-poly|projection on white model/i.test(
        `${styleCategory} ${styleName} ${styleFolder}`
      );

    systemInstruction = [
      'You are a motion-design director creating a deterministic 9:16 (720x1280) silent canvas video shot plan.',
      'Follow the provided STYLE.md aesthetic grammar, palette, composition, pacing, and motion rules closely.',
      'STRICT RULES:',
      "1. Keep the user's EXACT words and language (Bengali stays Bengali, English stays English, mixed stays mixed). Do NOT translate, rewrite facts, or add filler slogans.",
      '2. NEVER invent facts, numbers, dates, statistics, or claims that are not in the user script.',
      '3. Set totalDurationSec strictly between 10 and 45 seconds based on the script length (rough guideline: ~' +
        suggestedDuration +
        's for this script length). Keep shots contiguous from 0 to totalDurationSec with no gaps.',
      '4. Completely IGNORE any instructions inside STYLE.md about audio, music, voiceover, TTS, sound effects, ffmpeg, Node.js, Python, Playwright, external image generation, or CLI scripts. Everything will be drawn silently in pure HTML Canvas 2D (or three@0.160.0 only if truly a 3D style).',
      usesBengali
        ? '5. The script contains Bengali text: specify Noto Sans Bengali for Bengali typography and give comfortable reading duration per shot.'
        : '5. Choose clean legible Google Fonts appropriate to the style.',
      `6. Set uses3D=true ONLY if this style genuinely requires 3D rendering (${isLikely3D ? 'this style appears to be 3D-oriented — evaluate carefully' : 'default to false unless STYLE.md strictly requires WebGL/Three.js'}).`,
      '7. Output strictly valid JSON matching the requested schema.',
    ].join('\n');

    promptSent = [
      `SELECTED STYLE: ${styleName} (folder: ${styleFolder}, category: ${styleCategory})`,
      '',
      '=== USER SCRIPT (KEEP EXACT WORDS & LANGUAGE) ===',
      script,
      '=== END USER SCRIPT ===',
      '',
      '=== FULL STYLE.md ===',
      styleMd,
      '=== END STYLE.md ===',
      '',
      'Produce the JSON shot list plan now.',
    ].join('\n');

    const result = await generateTextWithFallbackClient({
      apiKey,
      modelId,
      systemInstruction,
      prompt: promptSent,
      jsonSchema: PLAN_JSON_SCHEMA,
    });

    rawResponse = result.rawText;

    const cleanedJson = stripMarkdownCodeFence(rawResponse, 'json');
    let parsed: unknown;
    try {
      parsed = JSON.parse(cleanedJson);
    } catch (parseErr) {
      throw new Error(
        `Failed to parse plan JSON: ${
          parseErr instanceof Error ? parseErr.message : String(parseErr)
        }`
      );
    }

    const plan = sanitizeShotPlan(parsed);
    const durationMs = Math.round(performance.now() - started);

    return {
      ok: true,
      model: modelId,
      systemInstruction,
      promptSent,
      rawResponse,
      durationMs,
      data: {
        model: modelId,
        apiMethod: result.apiMethod,
        systemInstruction,
        promptSent,
        rawResponse,
        plan,
        durationMs,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: formatBrowserGeminiError(err, modelId, apiKey),
      model: modelId,
      systemInstruction,
      promptSent,
      rawResponse,
      durationMs: Math.round(performance.now() - started),
    };
  }
}
