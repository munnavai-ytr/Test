import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import {
  formatServerGeminiError,
  getServerGeminiClient,
  httpStatusFromGeminiError,
} from '@/lib/gemini-server';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const MAX_VIDEO_BYTES = 200 * 1024 * 1024; // 200 MB

function normalizeMimeType(rawMime: string, fileName: string): string {
  const lower = rawMime.trim().toLowerCase();
  if (lower === 'video/quicktime') return 'video/mov';
  if (lower.startsWith('video/')) return lower;

  const lowerName = fileName.toLowerCase();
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

function safeExtForMime(mimeType: string): string {
  if (mimeType === 'video/mov') return '.mov';
  if (mimeType === 'video/webm') return '.webm';
  if (mimeType === 'video/mpeg') return '.mpeg';
  if (mimeType === 'video/mpg') return '.mpg';
  if (mimeType === 'video/avi') return '.avi';
  if (mimeType === 'video/x-flv') return '.flv';
  if (mimeType === 'video/wmv') return '.wmv';
  if (mimeType === 'video/3gpp') return '.3gp';
  return '.mp4';
}

export async function POST(req: NextRequest) {
  let tmpDir: string | null = null;
  try {
    const formData = await req.formData();
    const fileField = formData.get('file');
    if (!(fileField instanceof File)) {
      return NextResponse.json(
        { error: 'Video file field "file" is required.' },
        { status: 400 }
      );
    }

    if (fileField.size <= 0) {
      return NextResponse.json(
        { error: 'Uploaded video file is empty.' },
        { status: 400 }
      );
    }

    if (fileField.size > MAX_VIDEO_BYTES) {
      return NextResponse.json(
        { error: 'Video file exceeds maximum allowed size (200 MB).' },
        { status: 413 }
      );
    }

    const rawMime =
      typeof formData.get('mimeType') === 'string'
        ? String(formData.get('mimeType'))
        : fileField.type;
    const displayName = (
      typeof formData.get('displayName') === 'string'
        ? String(formData.get('displayName'))
        : fileField.name || 'reference-video.mp4'
    )
      .trim()
      .slice(0, 120);

    const mimeType = normalizeMimeType(rawMime, displayName);
    const ai = getServerGeminiClient();

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'svt-skill-upload-'));
    fs.chmodSync(tmpDir, 0o700);
    const tmpPath = path.join(tmpDir, `upload${safeExtForMime(mimeType)}`);
    const bytes = Buffer.from(await fileField.arrayBuffer());
    fs.writeFileSync(tmpPath, bytes, { mode: 0o600 });

    const uploaded = await ai.files.upload({
      file: tmpPath,
      config: {
        mimeType,
        displayName,
      },
    });

    const name = (uploaded.name ?? '').trim();
    if (!name) {
      throw new Error('Gemini Files API did not return a file name after upload.');
    }

    return NextResponse.json(
      {
        name,
        uri: (uploaded.uri ?? '').trim(),
        mimeType: (uploaded.mimeType ?? mimeType).trim() || mimeType,
        state: String(uploaded.state ?? 'PROCESSING').toUpperCase(),
      },
      { status: 200 }
    );
  } catch (err) {
    const error = formatServerGeminiError(err);
    return NextResponse.json(
      { error },
      { status: httpStatusFromGeminiError(error) }
    );
  } finally {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  }
}
