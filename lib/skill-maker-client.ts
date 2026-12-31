'use client';

import { MAX_SKILL_CHARS } from './constants';
import {
  createBrowserGeminiClient,
  formatClientGeminiError,
} from './gemini-client';
import type { GeminiApiMethod } from './types';
import type { ExtractedVideoFrame } from './video-frames';

const FILE_POLL_INTERVAL_MS = 2_500;
const FILE_POLL_TIMEOUT_MS = 180_000;

export function resolveVideoMimeType(file: File): string {
  const raw = (file.type ?? '').trim().toLowerCase();
  if (raw === 'video/quicktime') return 'video/mov';
  if (raw.startsWith('video/')) return raw;

  const lowerName = file.name.toLowerCase();
  if (lowerName.endsWith('.mov')) return 'video/mov';
  if (lowerName.endsWith('.webm')) return 'video/webm';
  if (lowerName.endsWith('.mpeg')) return 'video/mpeg';
  if (lowerName.endsWith('.mpg')) return 'video/mpg';
  if (lowerName.endsWith('.avi')) return 'video/avi';
  if (lowerName.endsWith('.flv')) return 'video/x-flv';
  if (lowerName.endsWith('.wmv')) return 'video/wmv';
  if (lowerName.endsWith('.3gp') || lowerName.endsWith('.3gpp')) return 'video/3gpp';
  return 'video/mp4';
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

export interface UploadedGeminiFile {
  name: string;
  uri: string;
  mimeType: string;
  state: string;
}

export async function uploadVideoAndWaitActive(params: {
  apiKey: string;
  file: File;
  mimeType: string;
  onStatus?: (state: 'uploading' | 'processing' | 'active', fileState?: string, uri?: string, name?: string) => void;
}): Promise<UploadedGeminiFile> {
  const ai = createBrowserGeminiClient(params.apiKey);

  try {
    params.onStatus?.('uploading');
    let uploaded = await ai.files.upload({
      file: params.file,
      config: {
        mimeType: params.mimeType,
        displayName: params.file.name,
      },
    });

    const fileName = (uploaded.name ?? '').trim();
    if (!fileName) {
      throw new Error('Gemini Files API did not return a file name after upload.');
    }

    let state = String(uploaded.state ?? 'PROCESSING').toUpperCase();
    const deadline = Date.now() + FILE_POLL_TIMEOUT_MS;

    while (state !== 'ACTIVE') {
      if (state === 'FAILED') {
        const errDetail = (uploaded as { error?: { message?: string } }).error?.message;
        throw new Error(
          errDetail
            ? `Gemini file processing failed: ${errDetail}`
            : `Gemini file processing ended with state FAILED for "${params.file.name}".`
        );
      }

      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for uploaded video "${params.file.name}" to become ACTIVE (last state: ${state}).`
        );
      }

      params.onStatus?.('processing', state, uploaded.uri, fileName);
      await new Promise((r) => window.setTimeout(r, FILE_POLL_INTERVAL_MS));

      uploaded = await ai.files.get({ name: fileName });
      state = String(uploaded.state ?? 'PROCESSING').toUpperCase();
    }

    const uri = (uploaded.uri ?? '').trim();
    if (!uri) {
      throw new Error('Uploaded file became ACTIVE but did not return a file URI.');
    }

    const resolvedMime = (uploaded.mimeType ?? params.mimeType).trim() || params.mimeType;
    params.onStatus?.('active', state, uri, fileName);

    return {
      name: fileName,
      uri,
      mimeType: resolvedMime,
      state,
    };
  } catch (err) {
    throw new Error(formatClientGeminiError(err, params.apiKey));
  }
}

export async function analyzeReferenceVideoClient(params: {
  apiKey: string;
  modelId: string;
  fileName: string;
  uploadedFile: UploadedGeminiFile;
  durationSec: number;
  width: number;
  height: number;
  frames: ExtractedVideoFrame[];
  videoIndex: number;
  totalVideos: number;
}): Promise<{ text: string; apiMethod: GeminiApiMethod }> {
  const ai = createBrowserGeminiClient(params.apiKey);

  const systemInstruction = `You are a senior motion-design analyst reverse-engineering visual style from a reference video for a deterministic 720x1280 (9:16), silent, HTML5 Canvas 2D / Three.js video renderer.

CRITICAL RULES:
- Extract the VISUAL STYLE ONLY. NEVER copy or transcribe the reference video's literal words, slogans, brand names, logos, watermarks, or copyrighted characters.
- Produce CONCRETE, measurable values (exact hex codes, pixel sizes for a 720x1280 frame, percentages, cubic-bezier/easing curves, durations in seconds, angles, zoom ratios, opacity, blur/glow radii).
- Pay special attention to the 0.1s-spaced frame bursts (stamped with timestamps) to measure exact motion curves, acceleration, cut duration, anticipation, overshoot, settle, and transition timing.
- Explicitly note anything code/Canvas/Three.js CANNOT reproduce natively (e.g., real live-action footage, realistic human faces/hands, licensed photos, lens optics) and specify the closest procedural Canvas 2D / Three.js substitute.
- Ignore audio/music/voiceover completely (output videos are strictly silent).`;

  const promptText = `Analyze reference video ${params.videoIndex + 1} of ${params.totalVideos} ("${params.fileName}", ${params.durationSec.toFixed(2)}s, ${params.width}x${params.height}).

Attached:
1. Full uploaded video via Gemini Files API.
2. ${params.frames.length} extracted burst frames (6 frames spaced 0.1s apart at each key visual change, stamped with timestamps).

Output a structured Markdown style breakdown covering EVERY section below with concrete numeric values:
1. **Visual Identity Summary** (2-3 sentences describing mood, genre, aesthetic — no reference text/brands/characters)
2. **Color Palette** (exact #HEX codes with roles: background, primary surface, secondary surface, primary ink, muted ink, accent(s), highlights, shadows, gradients + stop angles/positions)
3. **Typography** (font family style, weights, sizes scaled to 720x1280, tracking, line-height, alignment, safe margins, text reveal/mask behavior, Bengali compatibility notes if relevant)
4. **Layout & Composition** (grid, anchor zones, framing margins in px for 720x1280, negative space %, layer hierarchy back-to-front)
5. **Camera Language** (angles, framing, push-in/pull-out/pan/tilt/orbit moves, zoom ratios, focal feel, depth-of-field/parallax ratios)
6. **Motion & Easing (Measured from 0.1s Bursts)** (cite burst timestamps! exact entry/hold/exit timings in seconds, easing curves e.g. cubic-bezier, overshoot/bounce %, stagger delays, micro-drift/idle motion, motion blur feel)
7. **Transitions** (every observed cut/wipe/match-cut/zoom-through/flash/dissolve with exact frame/second duration and visual mechanics)
8. **Textures, Lighting & Effects** (grain opacity/scale, halftones, vignettes, glow/bloom radii, chromatic aberration, shadows, specular highlights, color grading curves)
9. **Shot Structure & Pacing** (shot lengths in seconds, rhythm pattern, visual beats per 10s, hook/build/payoff cadence)
10. **Do / Don't List** (strict aesthetic rules specific to this video)
11. **Non-Reproducible Elements & Procedural Substitutes** (real footage, people, photography, complex textures -> closest Canvas 2D or Three.js substitute)`;

  // Build multimodal input for ai.interactions.create
  const interactionInput: Array<Record<string, unknown>> = [
    {
      type: 'video',
      uri: params.uploadedFile.uri,
      mime_type: params.uploadedFile.mimeType,
    },
    { type: 'text', text: promptText },
  ];

  for (const frame of params.frames) {
    interactionInput.push({
      type: 'text',
      text: `Frame ${frame.label} (burst ${frame.burstIndex}, step ${frame.frameInBurst}/6, t=${frame.timestampSec.toFixed(2)}s):`,
    });
    interactionInput.push({
      type: 'image',
      mime_type: frame.mimeType,
      data: frame.base64,
    });
  }

  // Primary: ai.interactions.create
  try {
    const interaction = await ai.interactions.create({
      model: params.modelId,
      system_instruction: systemInstruction,
      input: interactionInput as any,
      store: false,
    });

    const text = interaction.output_text?.trim() ?? '';
    if (!text) {
      const status = String((interaction as { status?: string }).status ?? 'unknown');
      throw new Error(`Gemini returned an empty analysis (status: ${status}).`);
    }

    return { text, apiMethod: 'interactions.create' };
  } catch (interactionsErr) {
    if (!shouldFallbackToGenerateContent(interactionsErr)) {
      throw new Error(formatClientGeminiError(interactionsErr, params.apiKey, params.modelId));
    }

    // Fallback: ai.models.generateContent with exact same request & model
    const parts: Array<Record<string, unknown>> = [
      {
        fileData: {
          fileUri: params.uploadedFile.uri,
          mimeType: params.uploadedFile.mimeType,
        },
      },
      { text: promptText },
    ];

    for (const frame of params.frames) {
      parts.push({
        text: `Frame ${frame.label} (burst ${frame.burstIndex}, step ${frame.frameInBurst}/6, t=${frame.timestampSec.toFixed(2)}s):`,
      });
      parts.push({
        inlineData: {
          mimeType: frame.mimeType,
          data: frame.base64,
        },
      });
    }

    try {
      const response = await ai.models.generateContent({
        model: params.modelId,
        contents: [{ role: 'user', parts }] as any,
        config: {
          systemInstruction,
        },
      });

      const text = response.text?.trim() ?? '';
      if (!text) {
        throw new Error('Gemini returned an empty analysis from generateContent.');
      }

      return { text, apiMethod: 'models.generateContent' };
    } catch (fallbackErr) {
      throw new Error(formatClientGeminiError(fallbackErr, params.apiKey, params.modelId));
    }
  }
}

export async function mergeAnalysesIntoSkillMdClient(params: {
  apiKey: string;
  modelId: string;
  desiredName?: string;
  analyses: Array<{ fileName: string; durationSec: number; analysis: string }>;
}): Promise<{ skillName: string; content: string; apiMethod: GeminiApiMethod }> {
  const ai = createBrowserGeminiClient(params.apiKey);

  const systemInstruction = `You are a master creative director writing a production-ready \`skill.md\` specification directly consumed by an AI video code generator that renders **720x1280 (9:16), silent, deterministic HTML5 Canvas 2D or Three.js (three@0.160.0)** videos.

CRITICAL REQUIREMENTS:
1. Merge the provided video style breakdown(s) into ONE cohesive, self-contained \`skill.md\`.
   - When multiple videos are provided: **shared traits become STRICT REQUIRED RULES**; **differences between videos become clearly labeled VARIANTS** (e.g. Variant A, Variant B).
2. Use **concrete, implementable values** everywhere: exact hex codes, pixel dimensions for 720x1280, exact margins, font weights/sizes/tracking, angles, zoom ratios, easing curves (cubic-bezier / math formula), exact durations in seconds, stagger timings, transition mechanics, grain/glow/shadow opacities and radii.
3. Must be **directly usable by our 720x1280 silent Canvas 2D or Three.js renderer**:
   - Explicitly specify whether Canvas 2D or Three.js is recommended (or which elements use each).
   - No audio, no ffmpeg, no Node/Python tools, no external images/video URLs, deterministic \`render(t)\` only (no Math.random/Date).
   - Include safe margins and Bengali (\`Noto Sans Bengali\`) typography handling notes so any user script renders cleanly.
4. Include a dedicated section **"What Code Cannot Reproduce & Closest Procedural Substitutes"** (e.g., real footage, human faces/actors, complex photography, licensed assets -> procedural silhouettes, shader/gradient backdrops, geometric rigs, animated grain overlays).
5. **Copy the STYLE ONLY** — never copy any reference text, slogans, brand names, logos, watermarks, or specific characters.
6. Keep the total Markdown strictly **under ${MAX_SKILL_CHARS.toLocaleString()} characters** (aim for rich, concrete, concise 8,000–24,000 characters).
7. Output clean Markdown ONLY — start with a \`# <Style Name>\` heading on the very first line (no surrounding markdown code fence).`;

  const mergedSource = params.analyses
    .map(
      (a, i) =>
        `## Reference Video ${i + 1}: ${a.fileName} (${a.durationSec.toFixed(2)}s)\n\n${a.analysis}`
    )
    .join('\n\n---\n\n');

  const prompt = `${
    params.desiredName?.trim()
      ? `Suggested skill name: "${params.desiredName.trim()}"\n\n`
      : 'Invent a short, descriptive, original style name (2-5 words, no brand names).\n\n'
  }Merge the following ${params.analyses.length} reference video analysis report(s) into ONE complete, concrete \`skill.md\` with these required sections:

# <Style Name>
- **Renderer Recommendation** (Canvas 2D or Three.js, 720x1280, silent, deterministic)
- **Strict Rules (Shared Traits)** ${params.analyses.length > 1 ? '(traits present across references)' : '(core defining invariants)'}
- **Style Variants** ${params.analyses.length > 1 ? '(clear options where references differ)' : '(optional controlled sub-variations)'}
- **Color Palette (Hex Codes)**
- **Typography (720x1280 & Bengali-Safe)**
- **Layout & Safe-Margin Grid**
- **Camera (Angles, Moves, Zoom, Framing)**
- **Motion & Easing (Timings & Formulas)**
- **Transitions (Mechanics & Durations)**
- **Textures, Lighting & Effects**
- **Shot Structure & Pacing**
- **Do / Don't List**
- **What Code Cannot Reproduce & Closest Substitutes**

Source analyses:

${mergedSource}`;

  const cleanSkillText = (raw: string): string => {
    let text = raw.trim();
    if (text.startsWith('```')) {
      const lines = text.split(/\r?\n/);
      if (/^```(markdown|md)?$/i.test(lines[0].trim()) && lines[lines.length - 1].trim() === '```') {
        text = lines.slice(1, -1).join('\n').trim();
      }
    }
    if (text.length > MAX_SKILL_CHARS) {
      text = text.slice(0, MAX_SKILL_CHARS - 1).trim();
    }
    return text;
  };

  const extractSkillName = (markdown: string): string => {
    if (params.desiredName?.trim()) return params.desiredName.trim();
    const heading = markdown.match(/^#\s+(.+)$/m);
    if (heading?.[1]) {
      return heading[1].replace(/[*_`]/g, '').trim().slice(0, 60) || 'Custom Skill';
    }
    return 'Custom Skill';
  };

  // Primary: ai.interactions.create
  try {
    const interaction = await ai.interactions.create({
      model: params.modelId,
      system_instruction: systemInstruction,
      input: prompt,
      store: false,
    });

    const raw = interaction.output_text?.trim() ?? '';
    if (!raw) {
      const status = String((interaction as { status?: string }).status ?? 'unknown');
      throw new Error(`Gemini returned an empty skill.md (status: ${status}).`);
    }

    const content = cleanSkillText(raw);
    return {
      skillName: extractSkillName(content),
      content,
      apiMethod: 'interactions.create',
    };
  } catch (interactionsErr) {
    if (!shouldFallbackToGenerateContent(interactionsErr)) {
      throw new Error(formatClientGeminiError(interactionsErr, params.apiKey, params.modelId));
    }

    try {
      const response = await ai.models.generateContent({
        model: params.modelId,
        contents: prompt,
        config: {
          systemInstruction,
        },
      });

      const raw = response.text?.trim() ?? '';
      if (!raw) {
        throw new Error('Gemini returned an empty skill.md from generateContent.');
      }

      const content = cleanSkillText(raw);
      return {
        skillName: extractSkillName(content),
        content,
        apiMethod: 'models.generateContent',
      };
    } catch (fallbackErr) {
      throw new Error(formatClientGeminiError(fallbackErr, params.apiKey, params.modelId));
    }
  }
}
