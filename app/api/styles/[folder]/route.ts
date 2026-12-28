import { NextRequest, NextResponse } from 'next/server';
import { getStyleDoc } from '@/lib/styles';

export const dynamic = 'force-dynamic';

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ folder: string }> }
) {
  try {
    const { folder } = await context.params;
    const doc = await getStyleDoc(folder);
    return NextResponse.json(doc, { status: 200 });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Failed to fetch STYLE.md.';
    const isClientErr =
      /Invalid style folder|not found|requires an image generator/i.test(message);
    return NextResponse.json(
      { error: message },
      { status: isClientErr ? 400 : 502 }
    );
  }
}
