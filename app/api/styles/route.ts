import { NextRequest, NextResponse } from 'next/server';
import { getStylesList } from '@/lib/styles';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const refresh = req.nextUrl.searchParams.get('refresh') === '1';
    const data = await getStylesList(refresh);
    return NextResponse.json(data, { status: 200 });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Failed to load Lemo-Opuscar styles.';
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
