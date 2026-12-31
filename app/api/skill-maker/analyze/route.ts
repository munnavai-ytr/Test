import { NextRequest, NextResponse } from 'next/server';
import {
  formatServerGeminiError,
  generateMultimodalWithFallbackServer,
  httpStatusFromGeminiError,
} from '@/lib/gemini-server';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

interface IncomingFrame {
  timestampSec: number;
  label: string;
  burstIndex: number;
  frameInBurst: number;
  mimeType: string;
  base64: string;
}

const MAX_FRAMES = 60;

export async function POST(req: NextRequest) {
  let modelId = '';
  try {
    const body = (await req.json()) as {
      modelId?: string;
      fileName?: string;
      uploadedFile?: { name?: string; uri?: string; mimeType?: string };
      durationSec?: number;
      width?: number;
      height?: number;
      frames?: IncomingFrame[];
      videoIndex?: number;
      totalVideos?: number;
    };

    modelId = (body.modelId ?? '').trim();
    const fileName = (body.fileName ?? 'reference-video').trim().slice(0, 200);
    const uploadedUri = (body.uploadedFile?.uri ?? '').trim();
    const uploadedMime = (body.uploadedFile?.mimeType ?? 'video/mp4').trim();
    const durationSec = Number.isFinite(Number(body.durationSec))
      ? Math.max(0, Number(body.durationSec))
      : 0;
    const width = Number.isFinite(Number(body.width)) ? Number(body.width) : 720;
    const height = Number.isFinite(Number(body.height))
      ? Number(body.height)
      : 1280;
    const frames = Array.isArray(body.frames) ? body.frames : [];
    const videoIndex = Math.max(0, Number(body.videoIndex) || 0);
    const totalVideos = Math.max(1, Number(body.totalVideos) || 1);

    if (!modelId) {
      return NextResponse.json(
        { error: 'A Gemini model must be selected.' },
        { status: 400 }
      );
    }
    if (
      !uploadedUri ||
      !/^https:\/\/generativelanguage\.googleapis\.com\//i.test(uploadedUri)
    ) {
      return NextResponse.json(
        { error: 'Valid Gemini Files API video URI is required.' },
        { status: 400 }
      );
    }
    if (frames.length > MAX_FRAMES) {
      return NextResponse.json(
        { error: `Too many frames supplied (max ${MAX_FRAMES}).` },
        { status: 400 }
      );
    }

    const systemInstruction = `You are a senior motion-design analyst reverse-engineering visual style from a reference video for a deterministic 720x1280 (9:16), silent, HTML5 Canvas 2D / Three.js video renderer.

CRITICAL RULES:
- Extract the VISUAL STYLE ONLY. NEVER copy or transcribe the reference video's literal words, slogans, brand names, logos, watermarks, or copyrighted characters.
- Produce CONCRETE, measurable values (exact hex codes, pixel sizes for a 720x1280 frame, percentages, cubic-bezier/easing curves, durations in seconds, angles, zoom ratios, opacity, blur/glow radii).
- Pay special attention to the 0.1s-spaced frame bursts (stamped with timestamps) to measure exact motion curves, acceleration, cut duration, anticipation, overshoot, settle, and transition timing.
- Explicitly note anything code/Canvas/Three.js CANNOT reproduce natively (e.g., real live-action footage, realistic human faces/hands, licensed photos, lens optics) and specify the closest procedural Canvas 2D / Three.js substitute.
- Ignore audio/music/voiceover completely (output videos are strictly silent).`;

    const promptText = `Analyze reference video ${videoIndex + 1} of ${totalVideos} ("${fileName}", ${durationSec.toFixed(2)}s, ${width}x${height}).

Attached:
1. Full uploaded video via Gemini Files API.
2. ${frames.length} extracted burst frames (6 frames spaced 0.1s apart at each key visual change, stamped with timestamps).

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

    const interactionInput: Array<Record<string, unknown>> = [
      {
        type: 'video',
        uri: uploadedUri,
        mime_type: uploadedMime,
      },
      { type: 'text', text: promptText },
    ];

    const generateContentParts: Array<Record<string, unknown>> = [
      {
        fileData: {
          fileUri: uploadedUri,
          mimeType: uploadedMime,
        },
      },
      { text: promptText },
    ];

    for (const frame of frames) {
      if (!frame || typeof frame.base64 !== 'string' || !frame.base64) continue;
      const mime =
        frame.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
      const label = String(frame.label ?? '').slice(0, 60);
      const t = Number(frame.timestampSec) || 0;
      const caption = `Frame ${label} (burst ${Number(frame.burstIndex) || 1}, step ${Number(frame.frameInBurst) || 1}/6, t=${t.toFixed(2)}s):`;

      interactionInput.push({ type: 'text', text: caption });
      interactionInput.push({
        type: 'image',
        mime_type: mime,
        data: frame.base64,
      });

      generateContentParts.push({ text: caption });
      generateContentParts.push({
        inlineData: {
          mimeType: mime,
          data: frame.base64,
        },
      });
    }

    const result = await generateMultimodalWithFallbackServer({
      modelId,
      systemInstruction,
      interactionInput,
      generateContentParts,
    });

    return NextResponse.json(
      { text: result.rawText, apiMethod: result.apiMethod },
      { status: 200 }
    );
  } catch (err) {
    const error = formatServerGeminiError(err, modelId);
    return NextResponse.json(
      { error },
      { status: httpStatusFromGeminiError(error) }
    );
  }
}
