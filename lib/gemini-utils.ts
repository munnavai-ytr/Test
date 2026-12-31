export function maskApiKey(text: string): string {
  let result = text;
  // Redact any Google API key patterns if present in upstream error text
  result = result.replace(/AIza[0-9A-Za-z_-]{10,}/g, (match) =>
    match.length <= 8 ? '••••••' : `${match.slice(0, 4)}••••${match.slice(-4)}`
  );
  // Redact ?key=... or &key=... query parameters
  result = result.replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');
  return result;
}

export function hasBengaliScript(text: string): boolean {
  return /[\u0980-\u09FF]/.test(text);
}

export function stripMarkdownCodeFence(raw: string, languageHint?: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('```')) {
    return trimmed;
  }

  const lines = trimmed.split(/\r?\n/);
  const firstLine = lines[0].trim().toLowerCase();
  const matchesFence =
    firstLine === '```' ||
    firstLine.startsWith('```html') ||
    firstLine.startsWith('```json') ||
    firstLine.startsWith('```htm') ||
    (languageHint ? firstLine.startsWith(`\`\`\`${languageHint}`) : false);

  if (!matchesFence) {
    return trimmed;
  }

  let endIndex = lines.length - 1;
  while (endIndex > 0 && lines[endIndex].trim() === '') {
    endIndex -= 1;
  }

  if (endIndex > 0 && lines[endIndex].trim() === '```') {
    return lines.slice(1, endIndex).join('\n').trim();
  }

  return lines.slice(1).join('\n').trim();
}

export function extractHtmlDocument(raw: string): string {
  const cleaned = stripMarkdownCodeFence(raw, 'html');
  const doctypeIdx = cleaned.search(/<!doctype\s+html/i);
  const htmlIdx = cleaned.search(/<html[\s>]/i);
  const startIdx = doctypeIdx >= 0 ? doctypeIdx : htmlIdx;

  if (startIdx >= 0) {
    const slice = cleaned.slice(startIdx);
    const endMatch = slice.match(/<\/html\s*>/i);
    if (endMatch && typeof endMatch.index === 'number') {
      return slice.slice(0, endMatch.index + endMatch[0].length).trim();
    }
    return slice.trim();
  }

  return cleaned.trim();
}
