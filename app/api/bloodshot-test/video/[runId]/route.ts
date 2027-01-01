import { NextRequest, NextResponse } from 'next/server';
import { readBloodshotSandboxVideo } from '@/lib/bloodshot-runner';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ runId: string }> }
) {
  const { runId } = await context.params;
  if (!runId || !/^[a-zA-Z0-9-]+$/.test(runId)) {
    return NextResponse.json({ error: 'Invalid runId.' }, { status: 400 });
  }

  const entry = await readBloodshotSandboxVideo(runId);
  if (!entry) {
    return NextResponse.json(
      { error: 'Bloodshot test video not found in sandbox or expired.' },
      { status: 404 }
    );
  }

  const fileSize = entry.sizeBytes;
  const rangeHeader = req.headers.get('range');

  if (rangeHeader) {
    const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
    if (match) {
      const start = match[1] ? Number.parseInt(match[1], 10) : 0;
      const end = match[2] ? Number.parseInt(match[2], 10) : fileSize - 1;
      if (
        Number.isNaN(start) ||
        Number.isNaN(end) ||
        start < 0 ||
        end >= fileSize ||
        start > end
      ) {
        return new Response(null, {
          status: 416,
          headers: {
            'Content-Range': `bytes */${fileSize}`,
          },
        });
      }

      const slice = entry.buffer.subarray(start, end + 1);
      return new Response(new Uint8Array(slice), {
        status: 206,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(slice.byteLength),
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        },
      });
    }
  }

  return new Response(new Uint8Array(entry.buffer), {
    status: 200,
    headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': String(fileSize),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    },
  });
}
