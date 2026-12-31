import { NextRequest, NextResponse } from 'next/server';
import { CANVAS_HEIGHT, CANVAS_WIDTH, THREE_JS_CDN_URL } from '@/lib/constants';
import {
  formatServerGeminiError,
  generateTextWithFallbackServer,
  httpStatusFromGeminiError,
} from '@/lib/gemini-server';
import { extractHtmlDocument, hasBengaliScript } from '@/lib/gemini-utils';
import type { ShotPlan } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const started = Date.now();
  let modelId = '';
  let systemInstruction = '';
  let promptSent = '';
  let rawResponse = '';

  try {
    const body = (await req.json()) as {
      modelId?: string;
      script?: string;
      style?: { nameEn?: string; folder?: string; category?: string };
      styleMd?: string;
      plan?: ShotPlan;
      isRetry?: boolean;
      previousCode?: string;
      failureReport?: string;
    };

    modelId = (body.modelId ?? '').trim();
    const script = (body.script ?? '').trim();
    const styleName = (body.style?.nameEn ?? '').trim();
    const styleFolder = (body.style?.folder ?? '').trim();
    const styleCategory = (body.style?.category ?? '').trim();
    const styleMd = typeof body.styleMd === 'string' ? body.styleMd : '';
    const plan = body.plan;
    const isRetry = Boolean(body.isRetry);
    const previousCode =
      typeof body.previousCode === 'string' ? body.previousCode : '';
    const failureReport =
      typeof body.failureReport === 'string' ? body.failureReport : '';

    if (!modelId) {
      return NextResponse.json(
        { ok: false, error: 'A Gemini model must be selected.', model: '' },
        { status: 400 }
      );
    }
    if (!script || !styleFolder || !styleMd.trim() || !plan) {
      return NextResponse.json(
        {
          ok: false,
          error: 'script, style, styleMd, and plan are required.',
          model: modelId,
        },
        { status: 400 }
      );
    }
    if (styleMd.length > 120_000 || previousCode.length > 250_000) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Input payload exceeds allowed limits.',
          model: modelId,
        },
        { status: 400 }
      );
    }

    const totalDur = Math.max(
      10,
      Math.min(45, Number(plan.totalDurationSec) || 15)
    );
    const planText = JSON.stringify(plan, null, 2);
    const needsBengali = hasBengaliScript(`${script}\n${planText}`);
    const allowThree = Boolean(plan.uses3D);

    systemInstruction = [
      'You are an expert creative coder who outputs ONE complete, self-contained HTML file that renders a deterministic 9:16 vertical motion-graphics video on a single <canvas>.',
      'Return ONLY the raw HTML document starting with <!DOCTYPE html> and ending with </html>. Do NOT include explanations or commentary.',
      '',
      'HARD TECHNICAL CONTRACT (MUST OBEY EVERY SINGLE RULE):',
      `1. Exactly ONE <canvas> element with width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" (internal pixel resolution strictly 720x1280, 9:16). Style html, body to margin:0; background:#000; display:flex; align-items:center; justify-content:center; height:100vh; overflow:hidden; and style canvas to width:100%; height:100%; max-width:720px; max-height:1280px; object-fit:contain; display:block;.`,
      `2. Set window.DUR = ${totalDur}; (number, length in seconds).`,
      '3. Expose window.render = function(t) { ... }; where t is seconds in [0, window.DUR].',
      '   - Calling window.render(t) MUST draw the complete frame at time t synchronously onto the canvas.',
      '   - Calling window.render(t) twice with the same t MUST produce the exact same pixels (100% deterministic!).',
      '   - FORBIDDEN inside the entire file: Math.random, Date.now, new Date, performance.now. If you need pseudo-random noise, grain, stars, jitter, or particles, write a tiny seeded PRNG (e.g. mulberry32) or pure hash function of integer indices!',
      '   - Do NOT start any requestAnimationFrame, setInterval, or auto-playing animation loop that modifies the canvas after READY. The host controls playback and calls window.render(t).',
      '4. Wait for fonts (await document.fonts.ready) before setting window.READY = true. Draw window.render(0) immediately before setting window.READY = true so the initial frame is populated and non-blank.',
      allowThree
        ? `5. This is a 3D style: load Three.js ONLY from this exact URL via a classic script tag: <script src="${THREE_JS_CDN_URL}"></script> (global THREE). Create WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true, alpha: false }), set renderer.setPixelRatio(1) and renderer.setSize(${CANVAS_WIDTH}, ${CANVAS_HEIGHT}, false). Ensure there are zero external textures/HDRIs/models — generate all geometry, lighting, and CanvasTexture procedurally.`
        : '5. Use pure HTML Canvas 2D (canvas.getContext("2d")). Do NOT load Three.js or any external JS libraries.',
      needsBengali
        ? '6. MANDATORY: Load Google Font Noto Sans Bengali via <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Sans+Bengali:wght@400;600;700&display=swap"> and include "Noto Sans Bengali" in canvas ctx.font whenever drawing Bengali text! Ensure proper Bengali text wrapping so zero letters clip outside margins.'
        : '6. You may load Google Fonts strictly from https://fonts.googleapis.com/css2?... (no other external CSS/CDNs).',
      '7. NO audio, NO WebAudio, NO <audio>, NO <video>, NO external images (<img>, background-image url), NO fetch/XMLHttpRequest, NO WebSockets, NO window.alert/confirm/prompt/open, NO localStorage.',
      `8. SAFE MARGINS: keep ALL on-screen text strictly inside x=[56, ${CANVAS_WIDTH - 56}] and y=[96, ${CANVAS_HEIGHT - 96}]. Wrap long lines manually using ctx.measureText(). Never let text overflow or clip.`,
      '9. NO blank frames: every sampled timestamp from 0.03*DUR through 0.97*DUR must show clear, styled visual content with strong contrast and clear motion/change across shots.',
      "10. Keep the user's EXACT words and language from the shot plan. Never invent facts or numbers.",
      '11. Completely IGNORE all STYLE.md instructions about audio, voiceover, music, ffmpeg, Node.js, Python, Playwright, or external tools.',
      '12. Make the visual craft extraordinary: faithfully translate STYLE.md textures (procedural paper grain via precomputed offscreen canvas, halftone dots, grids, ink strokes, layered shadows, geometric typography, smooth easing curves) directly into deterministic Canvas code.',
    ].join('\n');

    const baseContext = [
      `SELECTED STYLE: ${styleName} (folder: ${styleFolder}, category: ${styleCategory})`,
      `RENDER MODE: ${allowThree ? 'Three.js (three@0.160.0 UMD from jsdelivr)' : 'Canvas 2D'}`,
      `BENGALI DETECTED: ${needsBengali ? 'YES (include Noto Sans Bengali Google Font)' : 'NO'}`,
      '',
      '=== USER SCRIPT ===',
      script,
      '=== END USER SCRIPT ===',
      '',
      '=== SHOT LIST PLAN JSON ===',
      planText,
      '=== END SHOT LIST PLAN JSON ===',
      '',
      '=== FULL STYLE.md ===',
      styleMd,
      '=== END STYLE.md ===',
    ].join('\n');

    if (isRetry && previousCode && failureReport) {
      promptSent = [
        baseContext,
        '',
        '=== PREVIOUS ATTEMPT FAILED VERIFICATION ===',
        failureReport,
        '=== END FAILURE REPORT ===',
        '',
        '=== PREVIOUS HTML CODE ===',
        previousCode,
        '=== END PREVIOUS HTML CODE ===',
        '',
        'Fix ALL reported errors, blank frames, static/no-change issues, and forbidden calls (Math.random / Date / performance.now). Output the complete corrected self-contained HTML file.',
      ].join('\n');
    } else {
      promptSent = [
        baseContext,
        '',
        'Write the complete self-contained HTML file now.',
      ].join('\n');
    }

    const result = await generateTextWithFallbackServer({
      modelId,
      systemInstruction,
      prompt: promptSent,
    });

    rawResponse = result.rawText;

    const html = extractHtmlDocument(rawResponse);
    if (!/<canvas[\s>]/i.test(html) || !/<html[\s>]/i.test(html)) {
      throw new Error(
        'Generated output does not look like a complete HTML document containing a <canvas> element.'
      );
    }

    const durationMs = Date.now() - started;

    return NextResponse.json(
      {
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
          html,
          durationMs,
        },
      },
      { status: 200 }
    );
  } catch (err) {
    const error = formatServerGeminiError(err, modelId);
    return NextResponse.json(
      {
        ok: false,
        error,
        model: modelId,
        systemInstruction,
        promptSent,
        rawResponse,
        durationMs: Date.now() - started,
      },
      { status: httpStatusFromGeminiError(error) }
    );
  }
}
