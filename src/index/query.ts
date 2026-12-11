import * as z from 'zod/v4';
import { Minimatch } from 'minimatch';
import { CHECK_KINDS, type CheckKind } from '../folder-glossary';
import { matchesTermName } from './terms';
import { MarkdownIndex, unresolved } from './project';
import { readBatch } from './batch';
import { expandDirective, type ExpansionOptions } from './expansion';
import { IndexError, errorRecord, SCHEMA_VERSION, normalizeTag, type Diagnostic, type Glossary, type Term } from './types';
export { errorRecord } from './types';

const text = z.string().min(1);
const file = text.describe('Root-relative Markdown file path; use paths returned by list_notes.');
const ids = z.array(text).min(1).describe('Global IDs from list_terms or list_glossaries, in desired output order.');
const scope = { file: file.optional() };
const sectionScope = z.strictObject({ ...scope, section: text.optional() }).refine(value => !value.section || !!value.file, 'section requires file');
const sectionFields = { file, title: text.optional(), headingPath: z.array(text).min(1).optional(), id: text.optional(),
  label: text.optional(), line: z.number().int().min(1).max(1000000).optional(), includeChildren: z.boolean().optional(), sourceHash: text.optional() };
const oneSection = (v: { title?: string; headingPath?: string[]; id?: string; label?: string; line?: number }) =>
  [v.title, v.headingPath, v.id, v.label, v.line].filter(value => value !== undefined).length === 1;
const selection = z.union([
  z.strictObject({ kind: z.literal('section'), ...sectionFields }).refine(oneSection, 'Specify exactly one title, headingPath, id, label or line'),
  z.strictObject({ kind: z.literal('term'), name: text, ...scope, sourceHash: text.optional() }),
]);
export const querySchemas = {
  'expand-directive': z.strictObject({ file, line: z.number().int().min(1).max(1000000), maxChars: z.number().int().min(1).max(200000).optional(), maxDepth: z.number().int().min(1).max(10).optional(), sourceHash: text.optional() }),
  index: z.strictObject({ rebuild: z.boolean().optional() }),
  check: z.strictObject({
    include: z.array(text).min(1).optional(),
    exclude: z.array(text).min(1).optional(),
    excludeOutgoing: z.array(text).min(1).optional(),
    ignoreAnchors: z.array(text).min(1).optional(),
    checks: z.array(z.enum(CHECK_KINDS)).min(1).optional(),
  }),
  diagnostics: z.strictObject({ ...scope, code: text.optional() }),
  notes: z.strictObject({ unresolved: z.boolean().optional() }),
  search: z.strictObject({ tags: z.array(text).min(1).optional(), exactTag: z.boolean().optional(),
    where: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
    hasProperty: z.array(text).min(1).optional(),
  }).refine(value => !!(value.tags?.length || value.hasProperty?.length || value.where !== undefined), 'At least one tag or property filter is required'),
  backlinks: z.strictObject({ file: file.optional(), term: text.optional(), anchor: text.optional() })
    .refine(value => !!value.file || !!value.term, 'Specify a file or --term')
    .refine(value => !value.anchor || !!value.file, 'anchor requires file'),
  sections: z.strictObject({ file }),
  'read-section': z.strictObject(sectionFields).refine(oneSection, 'Specify exactly one title, headingPath, id, label or line'),
  'read-lines': z.strictObject({ file, startLine: z.number().int().min(1).max(1000000), endLine: z.number().int().min(1).max(1000000).optional(), sourceHash: text.optional() })
    .refine(value => value.endLine === undefined || value.endLine >= value.startLine, 'endLine must be at or after startLine'),
  'read-frontmatter': z.strictObject({ file, sourceHash: text.optional() }),
  tables: sectionScope,
  images: sectionScope,
  glossaries: z.strictObject(scope),
  terms: z.strictObject({ ...scope, glossary: text.optional(), name: text.optional(), reviewed: z.boolean().optional() }),
  'read-term': z.strictObject({ ids: ids.optional(), names: z.array(text).min(1).optional(), ...scope, sourceHash: text.optional() })
    .refine(value => !!value.ids !== !!value.names && !(value.ids && value.file), 'Specify names or ids; file only applies to names'),
  'read-glossary': z.strictObject({ ids: ids.optional(), ...scope, title: text.optional(), headingPath: z.array(text).min(1).optional() })
    .refine(value => value.ids ? !value.file && !value.title && !value.headingPath
      : !!value.file && Number(value.title !== undefined) + Number(value.headingPath !== undefined) === 1,
    'Specify ids OR a file with exactly one title or headingPath'),
  read: z.strictObject({ ids: ids.optional(), selections: z.array(selection).min(1).max(100).optional()
    .describe('Ordered section/term selections. Sections return their own body unless includeChildren is true. Overlapping source is returned once.'),
    maxChars: z.number().int().min(1).max(200000).optional()
      .describe('Returned-source Unicode character budget, default 12000. Whole merged groups that do not fit are omitted; later groups may fit. Not a model token count.') })
    .refine(v => v.ids ? !v.selections && v.maxChars === undefined : !!v.selections, 'Specify ids OR selections; maxChars applies to selections'),
};
export type QueryCommand = keyof typeof querySchemas;
export type QueryArguments<C extends QueryCommand> = z.infer<(typeof querySchemas)[C]>;
export type IndexQuery = { [C in QueryCommand]: { command: C; arguments: QueryArguments<C> } }[QueryCommand];
export type ReadItem = ((Term | Glossary) & { kind: 'term' | 'glossary'; status: 'ok'; content: string })
  | { selector: string; status: 'error'; error: ReturnType<typeof errorRecord> };
export type QueryResult = Awaited<ReturnType<typeof executeQuery>> | Awaited<ReturnType<typeof expandDirective>>;

/** A root-bound service. Requests serialize so each reads one coherent, refreshed snapshot. */
export class IndexService {
  private readonly index: MarkdownIndex;
  private pending: Promise<unknown> = Promise.resolve();
  constructor(root?: string, cacheDirectory?: string, private readonly expansionOptions: ExpansionOptions & { noCache?: boolean } = {}) {
    this.index = new MarkdownIndex(root, cacheDirectory, { noCache: expansionOptions.noCache });
  }
  get root() { return this.index.root; }
  get cacheFile() { return this.index.cacheFile; }
  execute(query: IndexQuery, options: { signal?: AbortSignal } = {}): Promise<QueryResult> {
    const schema = querySchemas[query.command];
    if (!schema) return Promise.reject(new IndexError('invalidArguments', 'Unknown query command.'));
    const parsed = schema.safeParse(query.arguments);
    if (!parsed.success) return Promise.reject(new IndexError('invalidArguments', parsed.error.message));
    const validated = { command: query.command, arguments: parsed.data } as IndexQuery;
    const operation = this.pending.then(async () => {
      options.signal?.throwIfAborted();
      if (validated.command !== 'read-lines')
        await this.index.refresh(validated.command === 'index' && !!validated.arguments.rebuild, options.signal);
      options.signal?.throwIfAborted();
      if (validated.command === 'expand-directive') return expandDirective(this.index, validated.arguments, this.expansionOptions, options.signal);
      return executeQuery(this.index, validated);
    });
    this.pending = operation.catch(() => undefined);
    return operation;
  }
}

function executeQuery(index: MarkdownIndex, query: IndexQuery) {
  if (query.command === 'expand-directive') throw new IndexError('internalError', 'Expansion must use the asynchronous service.');
  if (query.command === 'read-lines') return { schemaVersion: SCHEMA_VERSION, complete: true, diagnostics: [] as Diagnostic[], ...index.readLines(query.arguments) };
  const envelope = <T extends object>(result: T, complete = index.complete): T & { schemaVersion: number; complete: boolean; diagnostics?: Diagnostic[] } =>
    ({ schemaVersion: SCHEMA_VERSION, complete, ...result, ...(index.diagnostics.length ? { diagnostics: index.diagnostics } : {}) });
  const documents = index.data.documents;
  if (query.command === 'read' && query.arguments.selections) {
    const batch = readBatch(index, query.arguments.selections, query.arguments.maxChars);
    return envelope(batch, index.complete && batch.items.every(item => item.status === 'ok'));
  }
  switch (query.command) {
    case 'index': return envelope({ root: index.root, cacheFile: index.cacheFile, generation: index.data.generation, documentCount: documents.length, ...index.stats });
    case 'check': {
      const glob = (pattern: string) => new Minimatch(pattern.replace(/^\.\//, ''), { platform: 'linux', dot: true, nonegate: true, nocomment: true, nobrace: true, noext: true });
      const includes = query.arguments.include?.map(glob);
      const excludes = query.arguments.exclude?.map(glob) ?? [];
      const excludeOutgoing = [...index.checkConfig.excludeOutgoing, ...(query.arguments.excludeOutgoing ?? [])].map(glob);
      const ignoreAnchors = [...index.checkConfig.ignoreAnchors, ...(query.arguments.ignoreAnchors ?? [])].map(pattern => {
        try { return new RegExp(pattern); }
        catch { throw new IndexError('invalidArguments', `Invalid --ignore-anchor regular expression: ${pattern}`); }
      });
      const inScope = (file: string) => (!includes || includes.some(m => m.match(file))) && !excludes.some(m => m.match(file));
      const activeChecks = new Set<CheckKind>(query.arguments.checks ?? index.checkConfig.checks ?? CHECK_KINDS);
      const checked = documents.filter(document => inScope(document.file) && !excludeOutgoing.some(m => m.match(document.file)));
      const broken: { file: string; line: number; column: number; target: string; fragment?: string; kind: string; status: string; raw: string; message: string }[] = [];
      for (const document of checked) {
        for (const ref of document.outgoing) {
          if (!unresolved(ref)) continue;
          const status = ref.resolution?.status ?? 'missing';
          const fragmentStatus = ref.resolution?.fragmentStatus;
          if (status === 'found' && ref.fragment !== null && fragmentStatus === 'missing') {
            const decoded = (() => { try { return decodeURIComponent(ref.fragment!); } catch { return ref.fragment!; } })();
            if (ignoreAnchors.some(pattern => pattern.test(decoded))) continue;
          }
          const isAnchor = status === 'found' && !!fragmentStatus;
          const category: CheckKind = isAnchor || ref.kind === 'ref' ? 'anchor'
            : ref.kind === 'term' ? 'term'
            : ref.kind === 'citation' ? 'citation'
            : 'file';
          if (!activeChecks.has(category)) continue;
          const kind = isAnchor ? 'anchor' : ref.kind === 'link' ? 'file' : ref.kind;
          const reason = isAnchor ? `Target anchor #${ref.fragment} is ${fragmentStatus}`
            : `Target ${ref.target || ref.raw} is ${status}`;
          broken.push({
            file: document.file, line: ref.startLine, column: ref.column, target: ref.target,
            ...(ref.fragment !== null ? { fragment: ref.fragment } : {}),
            kind, status: isAnchor ? fragmentStatus! : status, raw: ref.raw, message: reason,
          });
        }
      }
      const checkedFileNames = checked.map(d => d.file);
      const checkedDiagnostics = [...index.data.diagnostics, ...checked.flatMap(d => d.diagnostics)];
      const nonBlockingCheckCodes = new Set([
        'invalidFrontmatter',
        'mystSyntax',
        'pluginContentNotIndexed',
        'pluginDefinitionsUnavailable',
        'folderGlossary',
        'bibliographyUnavailable',
        'invalidBibliography',
      ]);
      const hasBlockingDiagnostics = index.data.diagnostics.length > 0
        || checked.some(d => d.diagnostics.some(diag => !nonBlockingCheckCodes.has(diag.code)));
      return envelope(
        { checkedFiles: checked.length, brokenCount: broken.length, broken, checks: [...activeChecks], hasBlockingDiagnostics, checkedFileNames },
        !broken.length && !checkedDiagnostics.length,
      );
    }
    case 'diagnostics': {
      const fileFilter = query.arguments.file ? index.document(query.arguments.file).file : undefined;
      const entries = index.diagnostics.filter(d => (!fileFilter || d.file === fileFilter) && (!query.arguments.code || d.code === query.arguments.code));
      const counts = new Map<string, { code: string; severity: Diagnostic['severity']; count: number; files: Set<string> }>();
      for (const item of entries) {
        const key = `${item.code}:${item.severity}`;
        const entry = counts.get(key) ?? { code: item.code, severity: item.severity, count: 0, files: new Set<string>() };
        entry.count++;
        if (item.file) entry.files.add(item.file);
        counts.set(key, entry);
      }
      const summary = [...counts.values()].map(entry => ({ code: entry.code, severity: entry.severity, count: entry.count, files: entry.files.size }));
      return envelope({ ...(fileFilter ? { file: fileFilter } : {}), summary, entries }, !entries.length);
    }
    case 'notes':
    case 'search': {
      const args = query.command === 'search' ? query.arguments : {};
      const onlyUnresolved = query.command === 'notes' && query.arguments.unresolved;
      const tags = args.tags?.map(normalizeTag) ?? [];
      const notes = documents.filter(document => {
        if (onlyUnresolved && !document.outgoing.some(unresolved)) return false;
        if (!tags.every(tag => document.tags.some(t => t.normalized === tag || (!args.exactTag && t.normalized.startsWith(tag + '/'))))) return false;
        if (!(args.hasProperty ?? []).every(property => Object.hasOwn(document.properties, property))) return false;
        return Object.entries(args.where ?? {}).every(([property, wanted]) => Object.hasOwn(document.properties, property) && (Array.isArray(document.properties[property]) ? (document.properties[property] as unknown[]).some(v => v === wanted) : document.properties[property] === wanted));
      }).map(document => ({ file: document.file,
        title: typeof document.properties.title === 'string' ? document.properties.title : document.sections.find(section => section.title)?.title ?? document.file.replace(/\.(?:md|markdown)$/i, ''),
        sourceHash: document.sourceHash, properties: document.properties, tags: document.tags, aliases: document.aliases,
        sectionCount: document.sections.length, tableCount: document.tables.length, imageCount: document.images.length, glossaryCount: document.glossaries.length, termCount: document.terms.length,
        outgoing: document.outgoing, diagnostics: document.diagnostics }));
      return envelope({ root: index.root, notes });
    }
    case 'sections': {
      const document = index.document(query.arguments.file);
      return envelope({ file: document.file, sourceHash: document.sourceHash, sections: document.sections });
    }
    case 'read-frontmatter': {
      const document = index.document(query.arguments.file);
      return envelope({ file: document.file, sourceHash: document.sourceHash, ...index.readFrontmatter(document, query.arguments.sourceHash) });
    }
    case 'read-section': {
      const args = query.arguments, document = index.document(args.file), section = args.line === undefined
        ? index.section(document, args.id, args.label, args.title, args.headingPath) : index.sectionAtLine(document, args.line);
      const includeChildren = args.includeChildren !== false;
      const endLine = includeChildren ? section.endLine : section.ownEndLine;
      const content = index.read({ ...section, file: document.file, sourceHash: document.sourceHash }, args.sourceHash, endLine);
      return envelope({ file: document.file, section, sourceHash: document.sourceHash, startLine: section.startLine, endLine, includeChildren, content });
    }
    case 'backlinks': {
      if (!query.arguments.file) {
        const selector = query.arguments.term!;
        const allTerms = documents.flatMap(d => d.terms);
        const exact = allTerms.filter(t => t.id === selector || t.localId === selector || t.identifier === selector);
        const matches = exact.length ? exact : allTerms.filter(t => matchesTermName(t, selector));
        if (!matches.length) throw new IndexError('termNotFound', `Term was not found: ${selector}`);
        if (matches.length > 1) throw new IndexError('ambiguousTerm', `Multiple definitions match: ${selector}`, matches);
        const document = index.document(matches[0].file);
        return envelope({ file: document.file, backlinks: index.backlinks(document, matches[0].id) });
      }
      let targetFile = query.arguments.file;
      let anchor = query.arguments.anchor;
      if (anchor === undefined && targetFile.includes('#') && !documents.some(d => d.file === targetFile)) {
        const hashIndex = targetFile.indexOf('#');
        anchor = targetFile.slice(hashIndex + 1);
        targetFile = targetFile.slice(0, hashIndex);
      }
      const document = index.document(targetFile);
      return envelope({ file: document.file, ...(anchor !== undefined ? { anchor } : {}), backlinks: index.backlinks(document, query.arguments.term, anchor) });
    }
    case 'tables':
    case 'images': {
      const { file, section: sectionId } = query.arguments;
      const scope = file ? [index.document(file)] : documents;
      const section = sectionId ? index.section(scope[0], sectionId) : undefined;
      const inSection = (item: { startLine: number }) => !section || (item.startLine >= section.startLine && item.startLine <= section.endLine);
      return query.command === 'tables' ? envelope({ tables: scope.flatMap(d => d.tables).filter(inSection) }) : envelope({ images: scope.flatMap(d => d.images).filter(inSection) });
    }
    case 'glossaries': return envelope({ glossaries: (query.arguments.file ? [index.document(query.arguments.file)] : documents).flatMap(d => d.glossaries) });
    case 'terms': {
      const args = query.arguments, scope = args.file ? [index.document(args.file)] : documents;
      let glossaryId = args.glossary;
      if (glossaryId) {
        const matches = scope.flatMap(d => d.glossaries).filter(g => g.id === glossaryId || (args.file && g.localId === glossaryId));
        if (matches.length !== 1) throw new IndexError('glossaryNotFound', 'Use a glossary ID from the glossaries list.');
        glossaryId = matches[0].id;
      }
      return envelope({ terms: scope.flatMap(d => d.terms).filter(term => (!glossaryId || term.glossaryId === glossaryId)
        && (!args.name || matchesTermName(term, args.name)) && (args.reviewed === undefined || term.reviewed === args.reviewed)) });
    }
    case 'read-term':
    case 'read-glossary':
    case 'read': {
      const args = query.arguments, termArgs = query.command === 'read-term' ? query.arguments : undefined;
      const terms = documents.flatMap(d => d.terms), glossaries = documents.flatMap(d => d.glossaries);
      const file = termArgs?.file ? index.document(termArgs.file).file : undefined;
      let glossaryIds: string[] | undefined;
      if (query.command === 'read-glossary' && !query.arguments.ids) {
        const { title, headingPath } = query.arguments, document = index.document(query.arguments.file!);
        const matches = document.glossaries.filter(glossary => title !== undefined
          ? glossary.headingPath.at(-1) === title : JSON.stringify(glossary.headingPath) === JSON.stringify(headingPath));
        if (!matches.length) throw new IndexError('glossaryNotFound', 'No glossary belongs to that section. List glossaries again.');
        if (matches.length > 1) {
          const paths = new Map<string, number>();
          for (const glossary of matches) { const key = JSON.stringify(glossary.headingPath); paths.set(key, (paths.get(key) ?? 0) + 1); }
          throw new IndexError('ambiguousGlossary', 'Multiple glossaries match. Select a headingPath, or an id when paths are identical.', matches.map(glossary => ({
            file: glossary.file, title: glossary.headingPath.at(-1), headingPath: glossary.headingPath,
            ...(paths.get(JSON.stringify(glossary.headingPath))! > 1 ? { id: glossary.id } : {}),
          })));
        }
        glossaryIds = [matches[0].id];
      }
      const selectionIds = args.ids ?? glossaryIds;
      const selectors = selectionIds ?? termArgs!.names!;
      const candidates = (selector: string) => terms.filter(t => matchesTermName(t, selector) && (!file || t.file === file));
      const pool = query.command === 'read-term' ? terms : query.command === 'read-glossary' ? glossaries : [...terms, ...glossaries];
      const selected = selectors.map(selector => {
        if (selectionIds) return pool.find(item => item.id === selector);
        const matches = candidates(selector); return matches.length === 1 ? matches[0] : undefined;
      });
      if (termArgs?.sourceHash && new Set(selected.filter(Boolean).map(item => item!.file)).size > 1) throw new IndexError('invalidArguments', '--source-hash requires selections in one document.');
      const seen = new Set<string>(), items: ReadItem[] = [];
      for (let i = 0; i < selectors.length; i++) {
        const selector = selectors[i], item = selected[i], identity = item?.id ?? selector;
        if (seen.has(identity)) continue; seen.add(identity);
        try {
          if (!item) {
            const matches = selectionIds ? [] : candidates(selector);
            throw new IndexError(matches.length ? 'ambiguousTerm' : query.command === 'read-glossary' ? 'glossaryNotFound' : query.command === 'read' ? 'itemNotFound' : 'termNotFound', matches.length ? `Multiple definitions match: ${selector}` : `Item was not found: ${selector}`, matches.length ? matches : undefined);
          }
          items.push({ kind: 'glossaryId' in item ? 'term' : 'glossary', ...item, status: 'ok', content: index.read(item, termArgs?.sourceHash) });
        } catch (error) { items.push({ selector, status: 'error', error: errorRecord(error) }); }
      }
      return envelope({ items }, index.complete && items.every(item => item.status === 'ok'));
    }
  }
}
