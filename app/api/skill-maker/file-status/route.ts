import { NextRequest, NextResponse } from 'next/server';
import {
  formatServerGeminiError,
  getServerGeminiClient,
  httpStatusFromGeminiError,
} from '@/lib/gemini-server';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const name = (req.nextUrl.searchParams.get('name') ?? '').trim();
    if (!/^files\/[a-zA-Z0-9._-]+$/.test(name)) {
      return NextResponse.json(
        { error: 'Invalid Gemini file name.' },
        { status: 400 }
      );
    }

    const ai = getServerGeminiClient();
    const info = await ai.files.get({ name });
    const errDetail = (info as { error?: { message?: string } }).error?.message;

    return NextResponse.json(
      {
        name: (info.name ?? name).trim(),
        uri: (info.uri ?? '').trim(),
        mimeType: (info.mimeType ?? '').trim(),
        state: String(info.state ?? 'PROCESSING').toUpperCase(),
        ...(errDetail ? { errorMessage: errDetail } : {}),
      },
      { status: 200 }
    );
  } catch (err) {
    const error = formatServerGeminiError(err);
    return NextResponse.json(
      { error },
      { status: httpStatusFromGeminiError(error) }
    );
  }
}
