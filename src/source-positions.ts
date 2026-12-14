import type MarkdownIt from 'markdown-it';

interface TableCellOffsetMap {
  mapOffset(offset: number): number;
}

/** Map cell-local UTF-16 offsets from markdown-it's escapedSplit/trimmed cell content onto rawLine. */
function buildTableRowCellMaps(rawLine: string, rowText?: string): TableCellOffsetMap[] {
  let rowStart: number;
  let effectiveRowText: string;
  if (rowText !== undefined) {
    const idx = rawLine.lastIndexOf(rowText);
    if (idx >= 0) {
      rowStart = idx;
      effectiveRowText = rowText;
    } else {
      rowStart = rawLine.length - rawLine.trimStart().length;
      effectiveRowText = rawLine.slice(rowStart).trimEnd();
    }
  } else {
    rowStart = rawLine.length - rawLine.trimStart().length;
    effectiveRowText = rawLine.slice(rowStart).trimEnd();
  }

  const cells: { chars: string[]; positions: number[]; endPos: number }[] = [];
  let chars: string[] = [];
  let positions: number[] = [];
  let isEscaped = false;

  for (let pos = 0; pos < effectiveRowText.length; pos++) {
    const ch = effectiveRowText.charCodeAt(pos);
    if (ch === 0x7c /* | */) {
      if (!isEscaped) {
        cells.push({ chars, positions, endPos: rowStart + pos });
        chars = [];
        positions = [];
      } else {
        // Mirror markdown-it's escapedSplit: drop the escaping '\' and retain '|'.
        chars.pop();
        positions.pop();
        chars.push('|');
        positions.push(rowStart + pos);
      }
    } else {
      chars.push(effectiveRowText[pos]);
      positions.push(rowStart + pos);
    }
    isEscaped = ch === 0x5c /* \ */;
  }
  cells.push({ chars, positions, endPos: rowStart + effectiveRowText.length });

  if (cells.length && cells[0].chars.length === 0) cells.shift();
  if (cells.length && cells[cells.length - 1].chars.length === 0) cells.pop();

  return cells.map(cell => {
    const rawStr = cell.chars.join('');
    const trimmedStart = rawStr.trimStart();
    const leadingWs = rawStr.length - trimmedStart.length;
    const trimmed = trimmedStart.trimEnd();
    const trimmedPositions = cell.positions.slice(leadingWs, leadingWs + trimmed.length);
    const fallbackPos = trimmedPositions[0] ?? cell.positions[0] ?? cell.endPos;
    const endRawPos = trimmedPositions.length > 0 ? trimmedPositions[trimmedPositions.length - 1] + 1 : fallbackPos;
    return {
      mapOffset(offset: number): number {
        if (offset <= 0) return trimmedPositions[0] ?? fallbackPos;
        if (offset < trimmedPositions.length) return trimmedPositions[offset];
        return endRawPos + (offset - trimmedPositions.length);
      },
    };
  });
}

/** Preserve occurrence locations before inline syntax loses its source spelling. */
export function trackSourcePositions(md: MarkdownIt, source: string): void {
  const sourceLines = source.split('\n');
  const positioned = new Set(['image', 'link_open', 'obsidian_wiki', 'obsidian_embed', 'obsidian_tag']);
  const tableRule = (md.block.ruler as unknown as { __rules__?: { name: string; fn: (...args: any[]) => boolean; alt: string[] }[] })
    .__rules__?.find(rule => rule.name === 'table');
  if (tableRule) {
    const origTable = tableRule.fn;
    md.block.ruler.at('table', (state: any, startLine: number, endLine: number, silent: boolean) => {
      const before = state.tokens.length;
      const matched = origTable(state, startLine, endLine, silent);
      if (matched && !silent) {
        for (let i = before; i < state.tokens.length; i++) {
          const token = state.tokens[i];
          if (token.type === 'tr_open' && token.map) {
            const line = token.map[0];
            const rowText = state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]).trim();
            token.meta = { ...token.meta, chromaTableRowText: rowText };
          }
        }
      }
      return matched;
    }, { alt: [...tableRule.alt] });
  }
  md.core.ruler.before('inline', 'chroma_table_rows', (state: any) => {
    const trStack: { token: any; cellIndex: number }[] = [];
    for (const token of state.tokens) {
      if (token.type === 'tr_open') {
        trStack.push({ token, cellIndex: 0 });
        continue;
      }
      if (token.type === 'tr_close') {
        trStack.pop();
        continue;
      }
      const frame = trStack.at(-1);
      if (!frame?.token.map) continue;
      if (token.type === 'th_open' || token.type === 'td_open') {
        if (!token.map) token.map = [frame.token.map[0], frame.token.map[1]];
      } else if (token.type === 'inline') {
        if (!token.map) token.map = [frame.token.map[0], frame.token.map[1]];
        token.meta = {
          ...token.meta,
          chromaTableCell: { rowText: frame.token.meta?.chromaTableRowText, cellIndex: frame.cellIndex },
        };
        frame.cellIndex++;
      }
    }
  });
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
    const rowCellMaps = new Map<number, TableCellOffsetMap[]>();
    for (const token of state.tokens) {
      if (token.type !== 'inline' || !token.map) continue;
      const tableCell = token.meta?.chromaTableCell as { rowText?: string; cellIndex: number } | undefined;
      if (tableCell) {
        const rowLine = token.map[0];
        const rawLine = (sourceLines[rowLine] ?? '').replace(/\r$/, '');
        let cellMaps = rowCellMaps.get(rowLine);
        if (!cellMaps) {
          cellMaps = buildTableRowCellMaps(rawLine, tableCell.rowText);
          rowCellMaps.set(rowLine, cellMaps);
        }
        const cellMap = cellMaps[tableCell.cellIndex];
        for (const child of token.children ?? []) {
          if (child.meta?.chromaOffset !== undefined) {
            const col = cellMap ? cellMap.mapOffset(child.meta.chromaOffset) : child.meta.chromaOffset;
            child.map = [rowLine, rowLine + 1];
            child.col = [col, col];
            if (cellMap) {
              child.meta.chromaOffset = col;
              child.meta.chromaSource = rawLine;
            }
            continue;
          }
          if ((child.type === 'parsed_role_open' || child.type === 'cite') && Array.isArray(child.col) && child.col.length === 2) {
            const [startOffset, endOffset] = child.col as [number, number];
            const startCol = cellMap ? cellMap.mapOffset(startOffset) : startOffset;
            const endCol = cellMap ? cellMap.mapOffset(endOffset) : endOffset;
            child.map = [rowLine, rowLine + 1];
            child.col = [startCol, endCol];
            continue;
          }
          if (!child.map) {
            child.map = [rowLine, rowLine + 1];
          }
        }
        continue;
      }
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
