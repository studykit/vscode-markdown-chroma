import * as path from 'node:path';
import { normalizeLabel } from 'myst-common';
import { termIdentifier } from './parser';
import { matchesTermIdentifier } from './terms';
import type { DocumentIndex, Reference, Resolution } from './types';

const key = (value: string) => value.normalize('NFC').toLowerCase();

function decodeFragment(value: string): string {
  try { return decodeURIComponent(value); }
  catch { return value; }
}

export interface ValidatorResolvedLink {
  status: Resolution['status'];
  path?: string;
  candidates?: string[];
  targetKind?: string;
  targetId?: string;
  fragmentStatus?: Resolution['fragmentStatus'];
  anchor?: string;
  startLine?: number;
  endLine?: number;
  ownEndLine?: number;
  headingPath?: string[];
}

export type ValidatorResolveLinkKind = 'link' | 'ref' | 'doc' | 'wiki' | 'embed' | 'term';

export function parseLinkInput(
  input: string,
  kind: ValidatorResolveLinkKind = 'link',
): Pick<Reference, 'kind' | 'syntax' | 'target' | 'fragment'> {
  if (kind === 'ref') {
    const cleaned = input.trim().replace(/^#/, '');
    const identifier = normalizeLabel(cleaned)?.identifier ?? cleaned;
    return { kind: 'ref', syntax: 'myst', target: identifier, fragment: null };
  }
  if (kind === 'term') {
    return { kind: 'term', syntax: 'myst', target: termIdentifier(input.trim()), fragment: null };
  }
  const hashIndex = input.indexOf('#');
  const head = hashIndex >= 0 ? input.slice(0, hashIndex) : input;
  const fragment = hashIndex >= 0 ? input.slice(hashIndex + 1) : null;
  if (kind === 'wiki') return { kind: 'wiki', syntax: 'obsidian', target: head.trim(), fragment };
  if (kind === 'embed') return { kind: 'embed', syntax: 'myst', target: head.trim(), fragment };
  if (kind === 'doc') return { kind: 'doc', syntax: 'myst', target: head.trim(), fragment };
  return { kind: 'link', syntax: 'markdown', target: head, fragment };
}

export function enrichResolution(
  resolution: Resolution,
  documentsByPath: ReadonlyMap<string, DocumentIndex>,
  requestedFragment?: string | null,
  requestedTarget?: string,
): ValidatorResolvedLink {
  const result: ValidatorResolvedLink = {
    status: resolution.status,
    ...(resolution.file !== undefined ? { path: resolution.file } : {}),
    ...(resolution.candidates ? { candidates: [...resolution.candidates] } : {}),
    ...(resolution.targetKind !== undefined ? { targetKind: resolution.targetKind } : {}),
    ...(resolution.targetId !== undefined ? { targetId: resolution.targetId } : {}),
    ...(resolution.fragmentStatus !== undefined ? { fragmentStatus: resolution.fragmentStatus } : {}),
  };
  if (resolution.status !== 'found' || !resolution.file) return result;
  const document = documentsByPath.get(resolution.file);
  if (!document) return result;

  const decodedFragment = requestedFragment !== undefined && requestedFragment !== null ? decodeFragment(requestedFragment) : undefined;
  const normalizedTarget = requestedTarget ? (normalizeLabel(requestedTarget)?.identifier ?? requestedTarget) : undefined;

  if (resolution.targetKind === 'section' && resolution.targetId) {
    const section = document.sections.find(item => item.id === resolution.targetId);
    if (section) {
      const matchedLabel = normalizedTarget
        ? section.labels.find(label => (normalizeLabel(label)?.identifier ?? label) === normalizedTarget || label === requestedTarget)
        : undefined;
      result.startLine = section.startLine;
      result.endLine = section.endLine;
      result.ownEndLine = section.ownEndLine;
      result.headingPath = [...section.headingPath];
      result.anchor = decodedFragment || matchedLabel || section.labels[0] || section.id;
    }
    return result;
  }

  if (resolution.targetKind === 'term' && resolution.targetId) {
    const term = document.terms.find(item => item.id === resolution.targetId);
    if (term) {
      result.startLine = term.startLine;
      result.endLine = term.endLine;
      result.headingPath = [...term.headingPath];
      result.anchor = term.localId;
    }
    return result;
  }

  if (resolution.fragmentStatus === 'found') {
    const wantedIds = [decodedFragment, requestedTarget]
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
      .flatMap(value => {
        const normalized = normalizeLabel(value)?.identifier;
        return normalized ? [value, normalized] : [value];
      });
    const targetMatch = document.targets.find(item =>
      (resolution.targetId ? item.id === resolution.targetId : false)
      && (!wantedIds.length || wantedIds.includes(item.identifier) || wantedIds.includes(item.label)),
    ) ?? document.targets.find(item =>
      (resolution.targetId && item.id === resolution.targetId)
      || wantedIds.includes(item.identifier)
      || wantedIds.includes(item.label),
    );
    if (targetMatch) {
      result.startLine = targetMatch.startLine;
      result.endLine = targetMatch.endLine;
      result.anchor = targetMatch.label;
    }
  }
  return result;
}

/** Shared reference resolution matching MarkdownIndex across indexing and validators. */
export class ReferenceResolver {
  private readonly normalizedFiles = new Map<string, string[]>();
  private readonly normalizedDirectories = new Map<string, string[]>();
  private readonly names = new Map<string, string[]>();

  constructor(
    private readonly documents: readonly DocumentIndex[],
    private readonly files: ReadonlySet<string>,
    directories: ReadonlySet<string>,
  ) {
    const add = (map: Map<string, string[]>, name: string, file: string) =>
      map.set(key(name), [...new Set([...(map.get(key(name)) ?? []), file])]);
    for (const file of files) {
      add(this.normalizedFiles, file, file);
      add(this.names, path.posix.basename(file), file);
      if (/\.(md|markdown)$/i.test(file)) {
        add(this.names, path.posix.basename(file).replace(/\.(md|markdown)$/i, ''), file);
      }
    }
    for (const dir of directories) add(this.normalizedDirectories, dir, dir);
    for (const document of documents) {
      for (const alias of document.aliases) add(this.names, alias, document.file);
    }
  }

  resolveFile(target: string, source: string, wiki = false): Resolution {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) return { status: 'external' };
    try { target = decodeURIComponent(target); } catch { /* Literal malformed escapes can still match filenames. */ }
    target = target.split('?')[0];
    if (/[\0\\]/.test(target) || path.posix.isAbsolute(target)) return { status: 'outside' };
    if (!target) return this.files.has(source) ? { status: 'found', file: source } : { status: 'missing' };
    const trimmed = target.replace(/\/+$/, '');
    const trailingSlash = trimmed !== target;
    const candidates = trailingSlash ? []
      : path.posix.extname(target)
        ? wiki && !/\.(?:md|markdown)$/i.test(target) ? [target, target + '.md', target + '.markdown'] : [target]
        : [target + '.md', target + '.markdown', target];
    const choose = (files: string[], targetKind?: string): Resolution | undefined => files.length === 1
      ? { status: 'found', file: files[0], ...(targetKind ? { targetKind } : {}) }
      : files.length > 1 ? { status: 'ambiguous', candidates: files.sort() } : undefined;
    const lookupDir = (base: string): Resolution | undefined => {
      const relative = path.posix.normalize(path.posix.join(base, trimmed || '.'));
      if (relative === '..' || relative.startsWith('../')) return { status: 'outside' };
      if (relative === '.') return { status: 'found', file: '.', targetKind: 'directory' };
      return choose(this.normalizedDirectories.get(key(relative)) ?? [], 'directory');
    };
    const lookup = (base: string) => {
      for (const candidate of candidates) {
        const relative = path.posix.normalize(path.posix.join(base, candidate));
        if (relative === '..' || relative.startsWith('../')) return { status: 'outside' } as Resolution;
        const result = choose(this.normalizedFiles.get(key(relative)) ?? []); if (result) return result;
      }
      if (!wiki) return lookupDir(base);
    };
    if (!wiki || target.startsWith('./') || target.startsWith('../')) return lookup(path.posix.dirname(source)) ?? { status: 'missing' };
    if (!target.includes('/')) { const local = lookup(path.posix.dirname(source)); if (local) return local; }
    const root = lookup('.'); if (root) return root;
    if (target.includes('/')) return { status: 'missing' };
    return choose(this.names.get(key(target)) ?? []) ?? { status: 'missing' };
  }

  labelResolution(identifier: string, source?: string): Resolution {
    let matches = this.documents.flatMap(document =>
      document.targets
        .filter(target => target.kind !== 'obsidian-block' && target.identifier === identifier)
        .map(target => ({ file: document.file, target })),
    );
    const explicit = matches.filter(match => !match.target.implicit);
    const local = matches.filter(match => match.file === source);
    matches = explicit.length ? explicit : local.length ? local : matches;
    if (matches.length === 1) {
      return {
        status: 'found',
        file: matches[0].file,
        targetKind: matches[0].target.kind,
        targetId: matches[0].target.id ?? undefined,
        fragmentStatus: 'found',
      };
    }
    if (matches.length > 1) return { status: 'ambiguous', candidates: matches.map(m => `${m.file}#${m.target.label}`) };
    return { status: 'missing' };
  }

  resolveReference(
    reference: Pick<Reference, 'kind' | 'syntax' | 'target' | 'fragment'>,
    sourceFile: string,
    bibliographyKeys: readonly string[] = [],
  ): Resolution {
    let result: Resolution;
    if (reference.kind === 'term') {
      const terms = this.documents.flatMap(d => d.terms).filter(term => matchesTermIdentifier(term, reference.target));
      result = terms.length === 1 ? { status: 'found', file: terms[0].file, targetKind: 'term', targetId: terms[0].id, fragmentStatus: 'found' }
        : terms.length ? { status: 'ambiguous', candidates: terms.map(t => t.id) } : { status: 'missing' };
    } else if (reference.kind === 'ref') result = this.labelResolution(reference.target, sourceFile);
    else if (reference.kind === 'link' && !reference.target && reference.fragment !== null) {
      const fragment = decodeFragment(reference.fragment);
      const identifier = normalizeLabel(fragment)?.identifier;
      const explicit = !fragment.startsWith('^') && identifier && this.documents.some(d =>
        d.targets.some(t => !t.implicit && t.kind !== 'obsidian-block' && t.identifier === identifier));
      // Text-bearing MyST links can select project labels. Ordinary heading fragments stay local.
      result = explicit ? this.labelResolution(identifier, sourceFile) : this.resolveFile('', sourceFile);
    } else if (reference.kind === 'citation') {
      result = bibliographyKeys.includes(key(reference.target)) ? { status: 'citation' } : this.labelResolution(reference.target, sourceFile);
    } else if (reference.kind === 'embed' && reference.syntax === 'myst' && (!reference.target || (!reference.target.includes('/') && !reference.target.includes('.') && !reference.target.includes(':') && !reference.fragment))) {
      result = this.labelResolution(normalizeLabel(reference.fragment ?? reference.target)?.identifier ?? '', sourceFile);
      if (result.status === 'missing') result = this.resolveFile(reference.target, sourceFile);
    } else result = this.resolveFile(reference.target, sourceFile, reference.syntax === 'obsidian');

    if (result.status === 'found' && reference.fragment !== null && result.file) {
      if (result.targetKind === 'directory') { result.fragmentStatus = 'missing'; }
      else {
        const target = this.documents.find(d => d.file === result.file);
        const fragment = decodeFragment(reference.fragment);
        if (!target) result.fragmentStatus = 'notIndexed';
        else if (fragment.startsWith('^')) {
          const blocks = target.targets.filter(item => item.kind === 'obsidian-block' && item.label === fragment);
          result.fragmentStatus = blocks.length === 1 ? 'found' : blocks.length ? 'ambiguous' : 'missing';
          if (blocks.length === 1) { result.targetKind = 'obsidian-block'; result.targetId = blocks[0].id ?? undefined; }
        } else {
          const headingParts = fragment.split('#');
          const exact = target.sections.filter(section => section.id === fragment);
          const sections = exact.length ? exact : target.sections.filter(section =>
            key(section.headingPath.slice(-headingParts.length).join('#')) === key(fragment)
            || section.labels.some(label => normalizeLabel(label)?.identifier === normalizeLabel(fragment)?.identifier));
          const labels = target.targets.filter(t => t.identifier === normalizeLabel(fragment)?.identifier && t.kind !== 'section');
          const terms = sections.length + labels.length === 0 ? target.terms.filter(term => matchesTermIdentifier(term, fragment)) : [];
          if (sections.length + labels.length + terms.length === 1) {
            result.fragmentStatus = 'found';
            result.targetKind = sections.length ? 'section' : labels.length ? labels[0].kind : 'term';
            result.targetId = sections[0]?.id ?? labels[0]?.id ?? terms[0]?.id ?? undefined;
          } else result.fragmentStatus = sections.length + labels.length + terms.length > 1 ? 'ambiguous' : 'missing';
        }
      }
    }
    return result;
  }

  resolveAll(): void {
    for (const document of this.documents) {
      for (const reference of document.outgoing) {
        reference.resolution = this.resolveReference(reference, document.file, document.bibliographyKeys);
      }
      for (const image of document.images) {
        image.resolution = this.resolveFile(image.source.split('#')[0], document.file, image.syntax === 'obsidian-embed');
      }
    }
  }
}
