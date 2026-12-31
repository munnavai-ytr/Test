import { NextResponse } from 'next/server';
import {
  formatServerGeminiError,
  httpStatusFromGeminiError,
  listAllGeminiModelsServer,
} from '@/lib/gemini-server';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const models = await listAllGeminiModelsServer();
    return NextResponse.json({ models }, { status: 200 });
  } catch (err) {
    const error = formatServerGeminiError(err);
    return NextResponse.json(
      { error },
      { status: httpStatusFromGeminiError(error) }
    );
  }
}
