import { NextRequest, NextResponse } from 'next/server';
import { MAX_SKILL_CHARS } from '@/lib/constants';
import {
  formatServerGeminiError,
  generateTextWithFallbackServer,
  httpStatusFromGeminiError,
} from '@/lib/gemini-server';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

interface IncomingAnalysis {
  fileName: string;
  durationSec: number;
  analysis: string;
}

function cleanSkillText(raw: string): string {
  let text = raw.trim();
  if (text.startsWith('```')) {
    const lines = text.split(/\r?\n/);
    if (
      /^```(markdown|md)?$/i.test(lines[0].trim()) &&
      lines[lines.length - 1].trim() === '```'
    ) {
      text = lines.slice(1, -1).join('\n').trim();
    }
  }
  if (text.length > MAX_SKILL_CHARS) {
    text = text.slice(0, MAX_SKILL_CHARS - 1).trim();
  }
  return text;
}

function extractSkillName(markdown: string, desiredName?: string): string {
  if (desiredName?.trim()) return desiredName.trim();
  const heading = markdown.match(/^#\s+(.+)$/m);
  if (heading?.[1]) {
    return heading[1].replace(/[*_`]/g, '').trim().slice(0, 60) || 'Custom Skill';
  }
  return 'Custom Skill';
}

export async function POST(req: NextRequest) {
  let modelId = '';
  try {
    const body = (await req.json()) as {
      modelId?: string;
      desiredName?: string;
      analyses?: IncomingAnalysis[];
    };

    modelId = (body.modelId ?? '').trim();
    const desiredName =
      typeof body.desiredName === 'string'
        ? body.desiredName.trim().slice(0, 80)
        : undefined;
    const analyses = Array.isArray(body.analyses) ? body.analyses : [];

    if (!modelId) {
      return NextResponse.json(
        { error: 'A Gemini model must be selected.' },
        { status: 400 }
      );
    }
    if (analyses.length === 0) {
      return NextResponse.json(
        { error: 'At least one video analysis is required.' },
        { status: 400 }
      );
    }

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

    const mergedSource = analyses
      .map(
        (a, i) =>
          `## Reference Video ${i + 1}: ${String(a.fileName ?? 'video').slice(0, 120)} (${(Number(a.durationSec) || 0).toFixed(2)}s)\n\n${String(a.analysis ?? '')}`
      )
      .join('\n\n---\n\n');

    const prompt = `${
      desiredName
        ? `Suggested skill name: "${desiredName}"\n\n`
        : 'Invent a short, descriptive, original style name (2-5 words, no brand names).\n\n'
    }Merge the following ${analyses.length} reference video analysis report(s) into ONE complete, concrete \`skill.md\` with these required sections:

# <Style Name>
- **Renderer Recommendation** (Canvas 2D or Three.js, 720x1280, silent, deterministic)
- **Strict Rules (Shared Traits)** ${analyses.length > 1 ? '(traits present across references)' : '(core defining invariants)'}
- **Style Variants** ${analyses.length > 1 ? '(clear options where references differ)' : '(optional controlled sub-variations)'}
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

    const result = await generateTextWithFallbackServer({
      modelId,
      systemInstruction,
      prompt,
    });

    const content = cleanSkillText(result.rawText);
    const skillName = extractSkillName(content, desiredName);

    return NextResponse.json(
      {
        skillName,
        content,
        apiMethod: result.apiMethod,
      },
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
