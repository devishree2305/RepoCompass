export interface SourceHighlightSegment { text: string; highlighted: boolean }
export interface HighlightedSourceLine { number: number; text: string; segments: SourceHighlightSegment[] }

/** Offsets from the TypeScript API are UTF-16 code-unit offsets, matching JS string indexing. */
export function splitSourceRange(source: string, start: number, end: number): SourceHighlightSegment[] {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start > source.length) {
    return [{ text: source, highlighted: false }];
  }
  const boundedEnd = Math.min(end, source.length);
  if (start === boundedEnd) return [{ text: source, highlighted: false }];
  const segments: SourceHighlightSegment[] = [];
  if (start) segments.push({ text: source.slice(0, start), highlighted: false });
  segments.push({ text: source.slice(start, boundedEnd), highlighted: true });
  if (boundedEnd < source.length) segments.push({ text: source.slice(boundedEnd), highlighted: false });
  return segments;
}

/** Split source without normalizing CRLF so every segment retains its UTF-16 source offset. */
export function splitSourceLines(source: string, start: number, end: number): HighlightedSourceLine[] {
  const valid = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start && start <= source.length;
  let offset = 0;
  return source.split("\n").map((text, index) => {
    const lineStart = offset;
    const lineEnd = lineStart + text.length;
    offset = lineEnd + 1;
    const localStart = valid ? Math.max(0, Math.min(text.length, start - lineStart)) : text.length;
    const localEnd = valid ? Math.max(localStart, Math.min(text.length, end - lineStart)) : localStart;
    const segments: SourceHighlightSegment[] = [];
    if (localStart) segments.push({ text: text.slice(0, localStart), highlighted: false });
    if (localEnd > localStart) segments.push({ text: text.slice(localStart, localEnd), highlighted: true });
    if (localEnd < text.length) segments.push({ text: text.slice(localEnd), highlighted: false });
    if (segments.length === 0) segments.push({ text, highlighted: false });
    return { number: index + 1, text, segments };
  });
}
