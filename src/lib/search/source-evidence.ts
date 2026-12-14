const lineBreak = /\r\n|[\r\n\u2028\u2029]/g;
const isLineBreak = (scalar: string) => /[\r\n\u2028\u2029]/u.test(scalar);

export function sourceEvidence(content: string, query: string) {
  const startOffset = content.indexOf(query);
  if (startOffset < 0) return null;
  const endOffset = startOffset + query.length;
  let startLine = 1;
  let lineStart = 0;
  for (const match of content.slice(0, startOffset).matchAll(lineBreak)) {
    startLine++;
    lineStart = match.index + match[0].length;
  }

  let snippetStart = startOffset;
  let snippetEnd = endOffset;
  let remaining = 160 - [...query].length;
  // Alternate context on each side, using the other side when one reaches the line boundary.
  while (remaining > 0) {
    const tail = content.charCodeAt(snippetStart - 1);
    const left = snippetStart > lineStart ? snippetStart - (tail >= 0xdc00 && tail <= 0xdfff ? 2 : 1) : snippetStart;
    const right = content.codePointAt(snippetEnd);
    const next = right === undefined ? "" : String.fromCodePoint(right);
    if (left === snippetStart && (!next || isLineBreak(next))) break;
    if (left < snippetStart) {
      snippetStart = left;
      remaining--;
    }
    if (remaining > 0 && next && !isLineBreak(next)) {
      snippetEnd += next.length;
      remaining--;
    }
  }
  return {
    location: { startOffset, endOffset, startLine, endLine: startLine,
      startColumn: startOffset - lineStart + 1, endColumn: endOffset - lineStart + 1 },
    snippet: { text: content.slice(snippetStart, snippetEnd), startOffset: snippetStart },
  };
}
