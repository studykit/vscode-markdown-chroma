import type MarkdownIt from 'markdown-it';

/** Preserve occurrence locations before inline syntax loses its source spelling. */
export function trackSourcePositions(md: MarkdownIt, source: string): void {
  const sourceLines = source.split('\n');
  const positioned = new Set(['image', 'link_open', 'obsidian_wiki', 'obsidian_embed', 'obsidian_tag']);
  md.inline.ruler.before('obsidian_comment', 'chroma_cursor', (state: any, silent: boolean) => {
    if (silent) return false;
    state.chromaCursor = state.pos;
    if (!state.chromaPush) {
      state.chromaPush = state.push;
      state.push = function (type: string, tag: string, nesting: number) {
        const token = this.chromaPush(type, tag, nesting);
        if (positioned.has(type)) token.meta = { ...token.meta, chromaOffset: this.chromaCursor, chromaSource: this.src };
        return token;
      };
    }
    return false;
  });
  md.core.ruler.push('chroma_positions', (state: any) => {
    const lineCol = (inlineSource: string, baseLine: number, offset: number) => {
      const before = inlineSource.slice(0, offset);
      const relativeLine = before.split('\n').length - 1;
      const line = baseLine + relativeLine;
      const column = before.length - (before.lastIndexOf('\n') + 1);
      const inlineLine = inlineSource.split('\n')[relativeLine] ?? '';
      const sourceLine = (sourceLines[line] ?? '').replace(/\r$/, '');
      const indent = inlineLine ? Math.max(0, sourceLine.indexOf(inlineLine)) : 0;
      return { line, col: indent + column };
    };
    for (const token of state.tokens) {
      if (token.type !== 'inline' || !token.map) continue;
      for (const child of token.children ?? []) {
        if (child.meta?.chromaOffset !== undefined) {
          const start = lineCol(child.meta.chromaSource, token.map[0], child.meta.chromaOffset);
          child.map = [start.line, start.line + 1]; child.col = [start.col, start.col];
          continue;
        }
        if ((child.type === 'parsed_role_open' || child.type === 'cite') && Array.isArray(child.col) && child.col.length === 2) {
          const [startOffset, endOffset] = child.col as [number, number];
          const start = lineCol(token.content, token.map[0], startOffset);
          const end = lineCol(token.content, token.map[0], endOffset);
          child.map = [start.line, end.line + 1];
          child.col = [start.col, end.col];
        }
      }
    }
  });
}
