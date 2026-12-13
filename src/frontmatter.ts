import { isMap, isScalar, parseDocument } from 'yaml';

export interface Frontmatter {
  endLine: number;
  values?: Record<string, unknown>;
  keyLines?: Record<string, number>;
  error?: string;
  warning?: string;
}

export interface FrontmatterParseOptions {
  lenient?: boolean;
}

function repairUnquotedColons(yamlLines: string[]): { lines: string[]; repaired: boolean } {
  let repaired = false;
  const output = yamlLines.map((rawLine, index) => {
    const line = rawLine.replace(/\r$/, '');
    const match = /^([A-Za-z0-9_.-]+):([ \t]+)(.+)$/.exec(line);
    if (!match) return rawLine;
    const [, key, space, value] = match;
    if (/^["'\[{|>&*!#]/.test(value) || !/:(?:\s|$)/.test(value)) return rawLine;
    for (let next = index + 1; next < yamlLines.length; next++) {
      const candidate = yamlLines[next].replace(/\r$/, '');
      if (!candidate.trim()) continue;
      if (/^(?:[ \t]|-\s|-$)/.test(candidate)) return rawLine;
      break;
    }
    repaired = true;
    return `${key}:${space}${JSON.stringify(value.trimEnd())}`;
  });
  return { lines: output, repaired };
}

export function parseFrontmatter(source: string, options: FrontmatterParseOptions = {}): Frontmatter | undefined {
  const lines = source.split('\n');
  if (lines[0]?.replace(/^\uFEFF/, '').trimEnd() !== '---') return;
  const end = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\s*$/.test(line));
  if (end < 0) return;
  const yamlLines = lines.slice(1, end);
  try {
    let activeSource = yamlLines.join('\n');
    const document = parseDocument(activeSource, { uniqueKeys: true });
    let warning: string | undefined;
    let active = document;
    if (document.errors.length) {
      const firstError = document.errors[0].message;
      const duplicateKey = document.errors.some(error => /Map keys must be unique/i.test(error.message));
      if (options.lenient !== false && !duplicateKey) {
        const candidate = repairUnquotedColons(yamlLines);
        if (candidate.repaired) {
          const retriedSource = candidate.lines.join('\n');
          const retried = parseDocument(retriedSource, { uniqueKeys: true });
          if (!retried.errors.length) {
            active = retried;
            activeSource = retriedSource;
            warning = firstError;
          }
        }
      }
      if (active === document) return { endLine: end + 1, error: firstError };
    }
    const values: unknown = active.toJS({ maxAliasCount: 50 });
    if (values !== null && (typeof values !== 'object' || Array.isArray(values))) {
      return { endLine: end + 1, error: 'Properties must be a YAML mapping.' };
    }
    const keyLines: Record<string, number> = {};
    if (isMap(active.contents)) {
      for (const pair of active.contents.items) {
        if (isScalar(pair.key) && Array.isArray(pair.key.range) && typeof pair.key.range[0] === 'number') {
          const line = activeSource.slice(0, pair.key.range[0]).split('\n').length + 1;
          keyLines[String(pair.key.value)] = line;
        }
      }
    }
    return { endLine: end + 1, values: (values ?? {}) as Record<string, unknown>, keyLines, ...(warning ? { warning } : {}) };
  } catch (error) {
    return { endLine: end + 1, error: error instanceof Error ? error.message : 'Invalid YAML.' };
  }
}

export function aliasesFrom(source: string): string[] {
  const value = parseFrontmatter(source)?.values?.aliases;
  return (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
    .filter((alias): alias is string => typeof alias === 'string' && alias.trim().length > 0);
}
