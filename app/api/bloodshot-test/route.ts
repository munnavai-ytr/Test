import { NextRequest, NextResponse } from 'next/server';
import {
  isBloodshotTestRunning,
  runBloodshotRuntimeTest,
  type BloodshotStreamEvent,
} from '@/lib/bloodshot-runner';

export const dynamic = 'force-dynamic';
export const maxDuration = 600;

export async function POST(req: NextRequest) {
  if (isBloodshotTestRunning()) {
    return NextResponse.json(
      { error: 'A Bloodshot test is already running. Wait for it to finish.' },
      { status: 409 }
    );
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: BloodshotStreamEvent) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // Stream may already be closed if client disconnected
        }
      };

      try {
        await runBloodshotRuntimeTest(send, req.signal);
      } catch (err) {
        send({
          type: 'run_end',
          runId: 'error',
          ok: false,
          totalMs: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        try {
          controller.close();
        } catch {
          // ignore
        }
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
