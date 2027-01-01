import { NextRequest, NextResponse } from 'next/server';
import {
  pollBloodshotSandboxTest,
  startBloodshotSandboxTest,
  stopBloodshotSandbox,
} from '@/lib/bloodshot-runner';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function getStatusCode(err: unknown): number {
  if (
    err &&
    typeof err === 'object' &&
    'statusCode' in err &&
    typeof (err as { statusCode?: unknown }).statusCode === 'number'
  ) {
    return (err as { statusCode: number }).statusCode;
  }
  return 500;
}

export async function POST(req: NextRequest) {
  let action: string | undefined;
  try {
    const raw = await req.text();
    if (raw.trim().length > 0) {
      const parsed = JSON.parse(raw) as { action?: unknown };
      if (typeof parsed?.action === 'string') {
        action = parsed.action;
      }
    }
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  try {
    if (action === 'stop') {
      const result = await stopBloodshotSandbox();
      return NextResponse.json(result, {
        status: 200,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    if (action && action !== 'start') {
      return NextResponse.json({ error: 'Unsupported action.' }, { status: 400 });
    }

    const initial = await startBloodshotSandboxTest();
    return NextResponse.json(initial, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    const status = getStatusCode(err);
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status });
  }
}

export async function GET(req: NextRequest) {
  const runId = req.nextUrl.searchParams.get('runId') ?? '';
  const cmdId = req.nextUrl.searchParams.get('cmdId') ?? undefined;

  if (!runId || !/^[a-zA-Z0-9-]+$/.test(runId)) {
    return NextResponse.json({ error: 'Missing or invalid runId.' }, { status: 400 });
  }

  if (cmdId && !/^[a-zA-Z0-9_-]+$/.test(cmdId)) {
    return NextResponse.json({ error: 'Invalid cmdId.' }, { status: 400 });
  }

  try {
    const snapshot = await pollBloodshotSandboxTest({ runId, cmdId });
    return NextResponse.json(snapshot, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    const status = getStatusCode(err);
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status });
  }
}
