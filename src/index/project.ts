import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { Cite } from '@citation-js/core';
import '@citation-js/plugin-bibtex';
import { parseDocument } from 'yaml';
import { parseFrontmatter } from '../frontmatter';
import { normalizeLabel } from 'myst-common';
import { mystConfiguration, mergeSettings } from '../myst-config';
import { isWithin } from '../vault';
import { extract, hash, parseIndex } from './parser';
import { isExcludedIndexPath } from './paths';
import { loadPathRules, PathRules, IGNORE_FILE } from '../ignore-rules';
import { inspectPlugin, type PluginNames } from './plugins';
import { FOLDER_GLOSSARY_CONFIG, matchFolderGlossary, parseFolderGlossaryConfig } from '../folder-glossary';
import { IndexError, PARSER_VERSION, SCHEMA_VERSION, isPartialDiagnostic, type ContentItem, type Diagnostic, type DocumentIndex, type ProjectIndex, type Reference, type Resolution, type Section, type Term } from './types';
import { matchesTermIdentifier, matchesTermName } from './terms';

export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const key = (value: string) => value.normalize('NFC').toLowerCase();
const portable = (value: string) => value.split(path.sep).join('/');
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
export function defaultCacheDirectory(): string {
  const envCache = process.env.MARKDOWN_CHROMA_CACHE_DIR?.trim();
  if (envCache) return envCache;
  const base = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Caches') : process.platform === 'win32'
    ? process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local') : process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache');
  return path.join(base, 'markdown-chroma');
}

/** A query uses one saved-file snapshot. No editor, .obsidian config, rendering, execution or downloads. */
export class MarkdownIndex {
  readonly root: string;
  readonly cacheFile: string;
  data!: ProjectIndex;
  private files = new Set<string>();
  private directories = new Set<string>();
  private pathRules = PathRules.none();
  private scanDiagnostics: Diagnostic[] = [];
  private normalizedFiles = new Map<string, string[]>();
  private normalizedDirectories = new Map<string, string[]>();
  private readonly cacheDirectory: string;
  private readonly noCache: boolean;
  private indexConfig = parseFolderGlossaryConfig(undefined);
  private names = new Map<string, string[]>();
  private dirSignatures = new Map<string, string>();
  private auxSignatures = new Map<string, string>();
  stats = { parsed: 0, reused: 0, removed: 0 };

  constructor(root = process.cwd(), cacheDirectory = defaultCacheDirectory(), options: { noCache?: boolean } = {}) {
    this.noCache = !!options.noCache;
    try {
      this.root = fs.realpathSync(path.resolve(root));
      if (!fs.statSync(this.root).isDirectory()) throw new Error('Not a directory.');
    } catch (error) { throw new IndexError('invalidRoot', `Cannot open root: ${errorMessage(error)}`); }
    this.cacheFile = path.join(path.resolve(cacheDirectory), hash(this.root).slice(7), 'index.json');
    let ancestor = path.resolve(cacheDirectory); const missing: string[] = [];
    for (;;) {
      try { this.cacheDirectory = path.join(fs.realpathSync(ancestor), ...missing.reverse()); break; }
      catch {
        const parent = path.dirname(ancestor);
        if (parent === ancestor) { this.cacheDirectory = path.resolve(cacheDirectory); break; }
        missing.push(path.basename(ancestor)); ancestor = parent;
      }
    }
  }
  get complete() { return !this.diagnostics.some(isPartialDiagnostic); }
  get diagnostics() { return [...this.data.diagnostics, ...this.data.documents.flatMap(d => d.diagnostics)]; }
  get checkConfig() { return this.indexConfig.check; }
  hasSnapshot() { return !!this.data; }
  get scanErrors() { return this.scanDiagnostics; }

  private pathSignature(absolute: string): string | undefined {
    try {
      const stat = fs.statSync(absolute, { bigint: true });
      return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch { return undefined; }
  }

  hasFreshInMemorySnapshot(): boolean {
    if (!this.data) return false;
    for (const [dir, expected] of this.dirSignatures) {
      const sig = this.pathSignature(dir ? path.join(this.root, dir) : this.root);
      if (sig !== expected) return false;
    }
    for (const [file, expected] of this.auxSignatures) {
      if (this.pathSignature(path.join(this.root, file)) !== expected) return false;
    }
    for (const doc of this.data.documents) {
      if (!doc.signature || this.pathSignature(path.join(this.root, doc.file)) !== doc.signature) return false;
    }
    return true;
  }

  private scan(directory: string, cacheDirectory = this.cacheDirectory): void {
    const dirRel = portable(path.relative(this.root, directory));
    const dirSig = this.pathSignature(directory);
    if (dirSig) this.dirSignatures.set(dirRel, dirSig);
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch (error) { this.scanDiagnostics.push({ code: 'directoryReadFailed', file: portable(path.relative(this.root, directory)), message: errorMessage(error), severity: 'error' }); return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const absolute = path.join(directory, entry.name);
      // Custom caches inside the root are never indexed as source files.
      if (entry.isSymbolicLink() || isExcludedIndexPath(this.root, absolute, cacheDirectory, this.pathRules, entry.isDirectory())) continue;
      const relative = portable(path.relative(this.root, absolute));
      if (entry.isDirectory()) { this.directories.add(relative); this.scan(absolute, cacheDirectory); }
      else if (entry.isFile()) this.files.add(relative);
    }
  }

  private readFile(file: string): string {
    if (!this.files.has(file)) throw new IndexError('fileNotFound', `File is not in the indexed root: ${file}`);
    return this.readSourceFile(file);
  }

  private readSourceFile(file: string): string {
    const absolute = path.resolve(this.root, file);
    if (!isWithin(this.root, absolute)) throw new IndexError('outsideRoot', `File is outside the root: ${file}`);
    let handle: number | undefined;
    try {
      if (fs.realpathSync(absolute) !== absolute) throw new IndexError('outsideRoot', `Symlink paths are excluded: ${file}`);
      handle = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const before = fs.fstatSync(handle);
      if (!before.isFile()) throw new IndexError('fileReadFailed', `Not a regular file: ${file}`);
      if (before.size > MAX_DOCUMENT_BYTES) throw new IndexError('fileTooLarge', `File exceeds the 2 MiB limit: ${file}`);
      const buffer = Buffer.alloc(before.size + 1);
      let size = 0, bytes = 0;
      while (size < buffer.length && (bytes = fs.readSync(handle, buffer, size, buffer.length - size, null)) > 0) size += bytes;
      const after = fs.fstatSync(handle);
      if (size > MAX_DOCUMENT_BYTES) throw new IndexError('fileTooLarge', `File exceeds the 2 MiB limit: ${file}`);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || size !== after.size) throw new IndexError('documentChanged', `File changed while reading: ${file}`);
      const content = buffer.subarray(0, size);
      if (!isUtf8(content)) throw new IndexError('invalidEncoding', `File is not valid UTF-8: ${file}`);
      return content.toString('utf8');
    } catch (error) {
      if (error instanceof IndexError) throw error;
      throw new IndexError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'fileNotFound' : 'fileReadFailed', `Cannot read saved file: ${file}`);
    } finally { if (handle !== undefined) fs.closeSync(handle); }
  }

  private config(file: string, trackedReads?: Set<string>) {
    const config = mystConfiguration({
      resolve: (target, source) => {
        if (!source || /[\0\\]/.test(target) || /^[a-z][a-z\d+.-]*:/i.test(target) || path.isAbsolute(target)) return { status: 'outside' };
        const absolute = path.resolve(path.dirname(source), target);
        if (!isWithin(this.root, absolute)) return { status: 'outside' };
        const relative = portable(path.relative(this.root, absolute));
        return this.files.has(relative) ? { status: 'found', path: absolute } : { status: 'missing' };
      },
      read: absolute => {
        const relative = portable(path.relative(this.root, absolute));
        trackedReads?.add(relative);
        try { return this.readFile(relative); } catch { return undefined; }
      },
    }, { currentDocument: { fsPath: path.join(this.root, file) } });
    return config;
  }

  private fsHasFile(relative: string, rules = this.pathRules): boolean {
    const absolute = path.resolve(this.root, relative);
    if (!isWithin(this.root, absolute)) return false;
    if (isExcludedIndexPath(this.root, absolute, this.cacheDirectory, rules)) return false;
    try {
      const stat = fs.lstatSync(absolute);
      return !stat.isSymbolicLink() && stat.isFile() && fs.realpathSync(absolute) === absolute;
    } catch { return false; }
  }

  private configFromFs(file: string, rules: PathRules) {
    return mystConfiguration({
      resolve: (target, source) => {
        if (!source || /[\0\\]/.test(target) || /^[a-z][a-z\d+.-]*:/i.test(target) || path.isAbsolute(target)) return { status: 'outside' };
        const absolute = path.resolve(path.dirname(source), target);
        if (!isWithin(this.root, absolute)) return { status: 'outside' };
        const relative = portable(path.relative(this.root, absolute));
        return this.fsHasFile(relative, rules) ? { status: 'found', path: absolute } : { status: 'missing' };
      },
      read: absolute => { try { return this.readSourceFile(portable(path.relative(this.root, absolute))); } catch { return undefined; } },
    }, { currentDocument: { fsPath: path.join(this.root, file) } });
  }

  private bibliography(
    settings: Record<string, any>,
    file: string,
    io: { has: (rel: string) => boolean; read: (rel: string) => string } = { has: rel => this.files.has(rel), read: rel => this.readFile(rel) },
  ): { keys: string[]; fingerprint: string; diagnostics: Diagnostic[] } {
    const entries = Array.isArray(settings.bibliography) ? settings.bibliography : settings.bibliography ? [settings.bibliography] : [];
    const keys: string[] = [], fingerprints: string[] = [], diagnostics: Diagnostic[] = [];
    for (const entry of entries) {
      if (typeof entry !== 'string') continue;
      const relative = portable(path.relative(this.root, path.resolve(this.root, path.dirname(file), entry)));
      if (!isWithin(this.root, path.resolve(this.root, relative)) || !io.has(relative)) {
        diagnostics.push({ code: 'bibliographyUnavailable', file, message: `Cannot read local bibliography: ${entry}`, severity: 'warning' }); continue;
      }
      try {
        const source = io.read(relative); fingerprints.push(hash(source));
        let records: any[];
        if (/\.bib$/i.test(entry)) records = new Cite(source).data;
        else { const data = /\.json$/i.test(entry) ? JSON.parse(source) : parseDocument(source).toJS({ maxAliasCount: 50 }); records = Array.isArray(data) ? data : []; }
        keys.push(...records.map(record => record['citation-key'] ?? record.id).filter((v): v is string => typeof v === 'string').map(key));
      } catch (error) { diagnostics.push({ code: 'invalidBibliography', file, message: errorMessage(error), severity: 'warning' }); }
    }
    return { keys: [...new Set(keys)], fingerprint: hash(JSON.stringify(fingerprints)), diagnostics };
  }

  private plugins(
    settings: Record<string, any>,
    file: string,
    cache: Map<string, { names: PluginNames; hash: string }>,
    io: { has: (rel: string) => boolean; read: (rel: string) => string } = { has: rel => this.files.has(rel), read: rel => this.readFile(rel) },
  ) {
    const names: PluginNames = { directives: [], roles: [], transforms: false, unavailable: false };
    const diagnostics: Diagnostic[] = [], fingerprints: string[] = [];
    const unavailable = (message: string) => {
      names.unavailable = true;
      if (!diagnostics.some(issue => issue.message === message)) diagnostics.push({ code: 'pluginDefinitionsUnavailable', file, severity: 'warning', message });
    };
    if (settings.plugins === undefined) return { names, diagnostics, fingerprints };
    if (!Array.isArray(settings.plugins)) { unavailable('MyST project.plugins must be a list of local plugin entries.'); return { names, diagnostics, fingerprints }; }
    for (const entry of settings.plugins) {
      const target = typeof entry === 'string' ? entry : entry?.path;
      const type = typeof entry === 'string' ? 'javascript' : entry?.type;
      if (typeof target !== 'string' || !target || /[\0\\]/.test(target) || path.isAbsolute(target) || /^[a-z][a-z\d+.-]*:/i.test(target)) {
        unavailable('A registered plugin has an invalid, absolute, or remote path. Only local relative paths inside the root can be inspected.'); continue;
      }
      const relative = portable(path.relative(this.root, path.resolve(this.root, path.dirname(file), target)));
      const kind = type === 'javascript' && /\.m?js$/i.test(target) ? 'javascript'
        : type === 'executable' && /\.py$/i.test(target) ? 'python' : undefined;
      if (!kind) { unavailable(`Unsupported plugin format: ${target}. Only JavaScript modules and literal Python plugin dictionaries can be inspected.`); continue; }
      if (!io.has(relative)) { unavailable(`Registered plugin is missing or excluded from the root: ${target}`); continue; }
      try {
        let inspected = cache.get(relative + ':' + kind);
        if (!inspected) {
          const source = io.read(relative);
          inspected = { names: inspectPlugin(source, kind), hash: hash(source) }; cache.set(relative + ':' + kind, inspected);
        }
        fingerprints.push(inspected.hash);
        names.directives.push(...inspected.names.directives); names.roles.push(...inspected.names.roles);
        names.transforms ||= inspected.names.transforms;
        if (inspected.names.unavailable) unavailable(`Cannot confirm all static plugin definitions: ${target}. Dynamic, imported, mutated, or invalid specifications are not evaluated.`);
      } catch { unavailable(`Cannot read registered plugin as stable UTF-8 within the 2 MiB limit: ${target}`); }
    }
    return { names, diagnostics, fingerprints };
  }

  private loadCache(): ProjectIndex | undefined {
    try {
      const data = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (data.schemaVersion !== SCHEMA_VERSION || data.parserVersion !== PARSER_VERSION || data.root !== this.root || !Number.isSafeInteger(data.generation) || (data.assetHash !== undefined && typeof data.assetHash !== 'string') || !Array.isArray(data.documents) || !Array.isArray(data.diagnostics)) return;
      for (const doc of data.documents) {
        if (typeof doc.file !== 'string' || typeof doc.sourceHash !== 'string' || typeof doc.configHash !== 'string' || !doc.properties || typeof doc.properties !== 'object') return;
        for (const field of ['sections', 'tables', 'images', 'glossaries', 'terms', 'targets', 'outgoing', 'aliases', 'tags', 'diagnostics', 'bibliographyKeys']) if (!Array.isArray(doc[field])) return;
        for (const field of ['sections', 'tables', 'images', 'glossaries', 'terms', 'targets', 'outgoing']) for (const item of doc[field]) if (!Number.isSafeInteger(item.startLine) || !Number.isSafeInteger(item.endLine) || item.startLine < 1 || item.endLine < item.startLine) return;
        for (const term of doc.terms) {
          if (!Array.isArray(term.aliases) || term.aliases.some((alias: unknown) => typeof alias !== 'string')) return;
          if (term.ko !== undefined && typeof term.ko !== 'string') return;
          if (term.reviewed !== undefined && typeof term.reviewed !== 'boolean') return;
          if (term.formerly !== undefined && (!Array.isArray(term.formerly) || term.formerly.some((name: unknown) => typeof name !== 'string'))) return;
          if (term.meta !== undefined && (!term.meta || typeof term.meta !== 'object' || Array.isArray(term.meta) || Object.values(term.meta).some((value: unknown) => typeof value !== 'string'))) return;
        }
      }
      return data;
    } catch { return; }
  }

  private async lock(signal?: AbortSignal): Promise<() => void> {
    const directory = path.dirname(this.cacheFile);
    try { fs.mkdirSync(directory, { recursive: true }); }
    catch (error) { throw new IndexError('cacheWriteFailed', errorMessage(error)); }
    const lock = path.join(directory, 'lock'); const owner = randomUUID();
    const deadline = Date.now() + 15_000;
    while (true) {
      signal?.throwIfAborted();
      try {
        fs.mkdirSync(lock);
        fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, owner }));
        return () => {
          try { if (JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).owner === owner) fs.rmSync(lock, { recursive: true }); } catch { /* Another process may have cleaned a stale lock. */ }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new IndexError('cacheWriteFailed', errorMessage(error));
        // Serialize stale-lock recovery and re-read the owner under that guard. A second recovery
        // process must not remove the live lock acquired after the first recovery completed.
        const reclaim = path.join(directory, 'reclaim');
        let claiming = false;
        try {
          fs.mkdirSync(reclaim); claiming = true;
          try {
            const state = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'));
            try { process.kill(state.pid, 0); }
            catch (processError) { if ((processError as NodeJS.ErrnoException).code === 'ESRCH') fs.rmSync(lock, { recursive: true, force: true }); }
          } catch { if (fs.existsSync(lock) && Date.now() - fs.statSync(lock).mtimeMs > 30_000) fs.rmSync(lock, { recursive: true, force: true }); }
        } catch {
          try { if (Date.now() - fs.statSync(reclaim).mtimeMs > 30_000) fs.rmSync(reclaim, { recursive: true, force: true }); } catch { /* Retry. */ }
        } finally { if (claiming) fs.rmSync(reclaim, { recursive: true, force: true }); }
        if (Date.now() > deadline) throw new IndexError('cacheLocked', 'Another CLI process is still updating this root.');
        await delay(50, undefined, { signal });
      }
    }
  }

  async refresh(rebuild = false, signal?: AbortSignal): Promise<void> {
    const release = this.noCache ? () => {} : await this.lock(signal);
    try {
      this.files.clear(); this.directories.clear(); this.dirSignatures.clear(); this.auxSignatures.clear(); this.scanDiagnostics = []; this.stats = { parsed: 0, reused: 0, removed: 0 };
      this.pathRules = loadPathRules(this.root);
      if (this.pathRules.error) this.scanDiagnostics.push({ code: 'invalidIgnoreFile', severity: 'error', message: this.pathRules.error });
      this.scan(this.root);
      const trackedAux = new Set<string>();
      if (this.files.has(IGNORE_FILE)) trackedAux.add(IGNORE_FILE);
      let folderGlossary = parseFolderGlossaryConfig(undefined);
      if (this.files.has(FOLDER_GLOSSARY_CONFIG)) {
        trackedAux.add(FOLDER_GLOSSARY_CONFIG);
        try { folderGlossary = parseFolderGlossaryConfig(this.readFile(FOLDER_GLOSSARY_CONFIG)); }
        catch (error) { folderGlossary.error = errorMessage(error); }
      }
      this.indexConfig = folderGlossary;
      if (folderGlossary.error) this.scanDiagnostics.push({ code: 'invalidGlossaryConfig', severity: 'error', message: folderGlossary.error });
      const frontmatterLenient = folderGlossary.frontmatter.lenient ?? true;
      const previous = rebuild || this.noCache ? undefined : this.loadCache();
      const old = new Map(previous?.documents.map(document => [document.file, document]) ?? []);
      const documents: DocumentIndex[] = [];
      const reusedByRef: DocumentIndex[] = [];
      const plugins = new Map<string, { names: PluginNames; hash: string }>();
      const configByDir = new Map<string, ReturnType<MarkdownIndex['config']>>();
      const auxIo = {
        has: (rel: string) => this.files.has(rel),
        read: (rel: string) => { trackedAux.add(rel); return this.readFile(rel); },
      };
      for (const file of [...this.files].sort()) {
        if (!/\.(?:md|markdown)$/i.test(file)) continue;
        const cached = old.get(file); old.delete(file);
        try {
          const dir = path.posix.dirname(file);
          let config = configByDir.get(dir);
          if (!config) { config = this.config(file, trackedAux); configByDir.set(dir, config); }
          const sig = this.pathSignature(path.join(this.root, file)) ?? '';
          const glossary = matchFolderGlossary(folderGlossary, file);
          if (!rebuild && cached && cached.signature === sig && cached.sourceHash && !cached.diagnostics.some(d => d.code === 'invalidFrontmatter')) {
            const settings = mergeSettings(config.project, cached.properties);
            settings.settings = { ...settings.settings, markdown_chroma: config.project.settings?.markdown_chroma };
            const bib = this.bibliography(settings, file, auxIo);
            const plugin = this.plugins(settings, file, plugins, auxIo);
            const configHash = hash(JSON.stringify([settings, config.error, bib.fingerprint, bib.diagnostics, plugin.fingerprints, plugin.diagnostics, glossary, folderGlossary.plugins, folderGlossary.frontmatter]));
            if (cached.configHash === configHash) {
              this.stats.reused++;
              reusedByRef.push(cached);
              documents.push(cached);
              continue;
            }
          }
          const source = this.readFile(file);
          const frontmatter = parseDocumentForConfig(source, frontmatterLenient);
          const settings = mergeSettings(config.project, frontmatter);
          settings.settings = { ...settings.settings, markdown_chroma: config.project.settings?.markdown_chroma };
          const bib = this.bibliography(settings, file, auxIo);
          const plugin = this.plugins(settings, file, plugins, auxIo);
          const configHash = hash(JSON.stringify([settings, config.error, bib.fingerprint, bib.diagnostics, plugin.fingerprints, plugin.diagnostics, glossary, folderGlossary.plugins, folderGlossary.frontmatter]));
          let document: DocumentIndex;
          if (cached?.sourceHash === hash(source) && cached.configHash === configHash) { document = structuredClone(cached); this.stats.reused++; }
          else {
            document = parseIndex(file, source, settings, plugin.names, glossary, folderGlossary.plugins, frontmatterLenient); this.stats.parsed++;
            if (config.error) document.diagnostics.push({ code: 'invalidConfig', message: config.error, file, severity: 'error' });
            document.diagnostics.push(...bib.diagnostics); document.bibliographyKeys = bib.keys;
            document.diagnostics.push(...plugin.diagnostics);
          }
          document.configHash = configHash; document.signature = sig;
          documents.push(document);
        } catch (error) {
          const document: DocumentIndex = { file, sourceHash: '', signature: '', configHash: '', properties: {}, aliases: [], tags: [], sections: [], tables: [], images: [], glossaries: [], terms: [], targets: [], outgoing: [], bibliographyKeys: [],
            diagnostics: [{ code: error instanceof IndexError ? error.code : 'fileReadFailed', message: errorMessage(error), file, severity: 'error' }] };
          documents.push(document);
        }
      }
      for (const rel of trackedAux) {
        const sig = this.pathSignature(path.join(this.root, rel));
        if (sig) this.auxSignatures.set(rel, sig);
      }
      this.stats.removed = old.size;
      const currentAssetHash = hash(JSON.stringify([[...this.files].sort(), [...this.directories].sort()]));
      const sameAssetsAndScan = !!previous && this.stats.parsed === 0 && this.stats.removed === 0
        && previous.documents.length === documents.length
        && previous.assetHash === currentAssetHash
        && JSON.stringify(previous.diagnostics) === JSON.stringify(this.scanDiagnostics);
      if (sameAssetsAndScan && reusedByRef.length === documents.length) {
        this.data = { schemaVersion: SCHEMA_VERSION, parserVersion: PARSER_VERSION, root: this.root, generation: previous.generation, assetHash: currentAssetHash, documents, diagnostics: this.scanDiagnostics };
        this.buildLookups();
        this.resolveReferences();
        return;
      }
      // Avoid mutating cached objects loaded from `previous` if resolveReferences runs.
      const reusedSet = new Set(reusedByRef);
      const finalizedDocs = documents.map(doc => reusedSet.has(doc) ? structuredClone(doc) : doc);
      this.data = { schemaVersion: SCHEMA_VERSION, parserVersion: PARSER_VERSION, root: this.root, generation: previous?.generation ?? 0, assetHash: currentAssetHash, documents: finalizedDocs, diagnostics: this.scanDiagnostics };
      this.buildLookups(); this.resolveReferences();
      if (!this.noCache) {
        const unchanged = previous && JSON.stringify({ ...previous, generation: 0 }) === JSON.stringify({ ...this.data, generation: 0 });
        if (!unchanged) {
          this.data.generation = (previous?.generation ?? this.loadCache()?.generation ?? 0) + 1;
          const temporary = `${this.cacheFile}.${process.pid}.${randomUUID()}.tmp`;
          try {
            fs.writeFileSync(temporary, JSON.stringify(this.data), { flag: 'wx', mode: 0o600 }); fs.renameSync(temporary, this.cacheFile);
          } catch (error) { throw new IndexError('cacheWriteFailed', `Cannot save index: ${errorMessage(error)}`); }
          finally { fs.rmSync(temporary, { force: true }); }
        }
      }
    } finally { release(); }
  }

  private buildLookups() {
    this.normalizedFiles.clear(); this.normalizedDirectories.clear(); this.names.clear();
    const add = (map: Map<string, string[]>, name: string, file: string) => map.set(key(name), [...new Set([...(map.get(key(name)) ?? []), file])]);
    for (const file of this.files) {
      add(this.normalizedFiles, file, file); add(this.names, path.posix.basename(file), file);
      if (/\.(md|markdown)$/i.test(file)) add(this.names, path.posix.basename(file).replace(/\.(md|markdown)$/i, ''), file);
    }
    for (const dir of this.directories) add(this.normalizedDirectories, dir, dir);
    for (const document of this.data.documents) for (const alias of document.aliases) add(this.names, alias, document.file);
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

  private labelResolution(identifier: string, source?: string): Resolution {
    let matches = this.data.documents.flatMap(document => document.targets.filter(target => target.kind !== 'obsidian-block' && target.identifier === identifier).map(target => ({ file: document.file, target })));
    const explicit = matches.filter(match => !match.target.implicit);
    const local = matches.filter(match => match.file === source);
    matches = explicit.length ? explicit : local.length ? local : matches;
    if (matches.length === 1) return { status: 'found', file: matches[0].file, targetKind: matches[0].target.kind, targetId: matches[0].target.id ?? undefined, fragmentStatus: 'found' };
    if (matches.length > 1) return { status: 'ambiguous', candidates: matches.map(m => `${m.file}#${m.target.label}`) };
    return { status: 'missing' };
  }
  private resolveReferences() {
    for (const document of this.data.documents) {
      for (const reference of document.outgoing) {
        let result: Resolution;
        if (reference.kind === 'term') {
          const terms = this.data.documents.flatMap(d => d.terms).filter(term => matchesTermIdentifier(term, reference.target));
          result = terms.length === 1 ? { status: 'found', file: terms[0].file, targetKind: 'term', targetId: terms[0].id, fragmentStatus: 'found' }
            : terms.length ? { status: 'ambiguous', candidates: terms.map(t => t.id) } : { status: 'missing' };
        } else if (reference.kind === 'ref') result = this.labelResolution(reference.target, document.file);
        else if (reference.kind === 'link' && !reference.target && reference.fragment !== null) {
          let fragment = reference.fragment;
          try { fragment = decodeURIComponent(fragment); } catch { /* Preserve literal malformed escapes. */ }
          const identifier = normalizeLabel(fragment)?.identifier;
          const explicit = !fragment.startsWith('^') && identifier && this.data.documents.some(d => d.targets.some(t => !t.implicit && t.kind !== 'obsidian-block' && t.identifier === identifier));
          // Text-bearing MyST links can select project labels. Ordinary heading fragments stay local.
          result = explicit ? this.labelResolution(identifier, document.file) : this.resolveFile('', document.file);
        }
        else if (reference.kind === 'citation') {
          result = document.bibliographyKeys.includes(key(reference.target)) ? { status: 'citation' } : this.labelResolution(reference.target, document.file);
        } else if (reference.kind === 'embed' && reference.syntax === 'myst' && (!reference.target || (!reference.target.includes('/') && !reference.target.includes('.') && !reference.target.includes(':') && !reference.fragment))) {
          result = this.labelResolution(normalizeLabel(reference.fragment ?? reference.target)?.identifier ?? '', document.file);
          if (result.status === 'missing') result = this.resolveFile(reference.target, document.file);
        } else result = this.resolveFile(reference.target, document.file, reference.syntax === 'obsidian');
        if (result.status === 'found' && reference.fragment !== null && result.file) {
          if (result.targetKind === 'directory') { result.fragmentStatus = 'missing'; }
          else {
            const target = this.data.documents.find(d => d.file === result.file);
            const fragment = (() => { try { return decodeURIComponent(reference.fragment!); } catch { return reference.fragment!; } })();
            if (!target) result.fragmentStatus = 'notIndexed';
            else if (fragment.startsWith('^')) {
              const blocks = target.targets.filter(item => item.kind === 'obsidian-block' && item.label === fragment);
              result.fragmentStatus = blocks.length === 1 ? 'found' : blocks.length ? 'ambiguous' : 'missing';
              if (blocks.length === 1) { result.targetKind = 'obsidian-block'; result.targetId = blocks[0].id ?? undefined; }
            }
            else {
              const headingParts = fragment.split('#');
              const exact = target?.sections.filter(section => section.id === fragment) ?? [];
              const sections = exact.length ? exact : target?.sections.filter(section => key(section.headingPath.slice(-headingParts.length).join('#')) === key(fragment) || section.labels.some(label => normalizeLabel(label)?.identifier === normalizeLabel(fragment)?.identifier)) ?? [];
              const labels = target?.targets.filter(t => t.identifier === normalizeLabel(fragment)?.identifier && t.kind !== 'section') ?? [];
              const terms = sections.length + labels.length === 0 ? target.terms.filter(term => matchesTermIdentifier(term, fragment)) : [];
              if (sections.length + labels.length + terms.length === 1) {
                result.fragmentStatus = 'found';
                result.targetKind = sections.length ? 'section' : labels.length ? labels[0].kind : 'term';
                result.targetId = sections[0]?.id ?? labels[0]?.id ?? terms[0]?.id ?? undefined;
              } else result.fragmentStatus = sections.length + labels.length + terms.length > 1 ? 'ambiguous' : 'missing';
            }
          }
        }
        reference.resolution = result;
      }
      for (const image of document.images) image.resolution = this.resolveFile(image.source.split('#')[0], document.file, image.syntax === 'obsidian-embed');
    }
  }

  document(file: string): DocumentIndex {
    if (path.isAbsolute(file) || /[\0\\]/.test(file)) throw new IndexError('invalidFile', 'File arguments must be root-relative paths.');
    file = path.posix.normalize(file);
    if (file === '..' || file.startsWith('../')) throw new IndexError('outsideRoot', 'File is outside the root.');
    const document = this.data.documents.find(d => d.file === file);
    if (!document) throw new IndexError('fileNotFound', `Markdown file is not indexed: ${file}`);
    return document;
  }
  section(document: DocumentIndex, id?: string, label?: string, title?: string, headingPath?: string[]): Section {
    if (title !== undefined || headingPath !== undefined) {
      const pathKey = (section: Section) => JSON.stringify(section.headingPath);
      const matches = document.sections.filter(section => title !== undefined ? section.title === title : pathKey(section) === JSON.stringify(headingPath));
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) {
        const paths = new Map<string, number>();
        for (const section of matches) paths.set(pathKey(section), (paths.get(pathKey(section)) ?? 0) + 1);
        const candidates = matches.map(section => ({ title: section.title, headingPath: section.headingPath,
          ...(paths.get(pathKey(section))! > 1 ? { id: section.id } : {}) }));
        throw new IndexError('ambiguousSection', 'Multiple sections match. Select a headingPath, or an id when paths are identical.', candidates);
      }
      throw new IndexError('sectionNotFound', 'Section was not found. List its titles again.');
    }
    const matches = document.sections.filter(section => id ? section.id === id : section.labels.some(value => normalizeLabel(value)?.identifier === normalizeLabel(label)?.identifier));
    if (matches.length > 1) throw new IndexError('ambiguousSection', 'Multiple sections have this label.', matches);
    if (matches.length === 1) return matches[0];
    const targets = document.targets.filter(target => target.identifier === normalizeLabel(label)?.identifier);
    const implicit = targets.filter(target => target.implicit && target.kind === 'section');
    if (implicit.length === 1) return document.sections.find(section => section.id === implicit[0].id)!;
    if (implicit.length > 1) throw new IndexError('ambiguousSection', 'Multiple sections have this implicit label.', implicit);
    throw new IndexError(targets.length ? 'notASection' : 'sectionNotFound', targets.length ? 'This label selects a content block.' : 'Section was not found.', targets.length ? targets : undefined);
  }
  sectionAtLine(document: DocumentIndex, line: number): Section {
    const section = document.sections.find(section => section.startLine <= line && section.ownEndLine >= line);
    if (!section) throw new IndexError('notASection', 'This line has no indexed section. Use read-lines for source or read-frontmatter for YAML.');
    return section;
  }
  read(item: Pick<ContentItem, 'file' | 'sourceHash' | 'startLine' | 'endLine'>, sourceHash?: string, endLine = item.endLine, singleFile = false): string {
    const source = this.savedSource(item, sourceHash, singleFile);
    return extract(source, item.startLine, endLine);
  }
  private savedSource(item: { file: string; sourceHash: string }, sourceHash?: string, singleFile = false): string {
    const source = singleFile ? this.readSourceFile(item.file) : this.readFile(item.file);
    if (hash(source) !== item.sourceHash || (sourceHash && sourceHash !== item.sourceHash)) throw new IndexError('documentChanged', `Document changed; list its items again: ${item.file}`);
    return source;
  }
  readFrontmatter(document: DocumentIndex, sourceHash?: string, singleFile = false) {
    const source = this.savedSource(document, sourceHash, singleFile), endLine = parseFrontmatter(source)?.endLine ?? 0;
    return { startLine: 1, endLine, content: endLine ? extract(source, 1, endLine) : '' };
  }
  sourcePath(file: string, rules = loadPathRules(this.root)): string {
    if (path.isAbsolute(file) || /[\0\\]/.test(file)) throw new IndexError('invalidFile', 'File arguments must be root-relative paths.');
    file = path.posix.normalize(file);
    if (file === '..' || file.startsWith('../')) throw new IndexError('outsideRoot', 'File is outside the root.');
    if (!/\.(?:md|markdown)$/i.test(file) || isExcludedIndexPath(this.root, path.resolve(this.root, file), this.cacheDirectory, rules))
      throw new IndexError('fileNotFound', `Markdown file is excluded from the root: ${file}`);
    return file;
  }
  canReuseInMemorySingleFile(rawFile: string): DocumentIndex | undefined {
    if (!this.data) return undefined;
    if (path.isAbsolute(rawFile) || /[\0\\]/.test(rawFile)) return undefined;
    const file = path.posix.normalize(rawFile);
    if (file === '..' || file.startsWith('../')) return undefined;
    const document = this.data.documents.find(d => d.file === file);
    if (!document || !document.signature) return undefined;
    try {
      const signature = fs.statSync(path.join(this.root, file), { bigint: true });
      const sig = `${signature.ino}:${signature.size}:${signature.mtimeNs}:${signature.ctimeNs}`;
      return sig === document.signature ? document : undefined;
    } catch { return undefined; }
  }
  loadSingleDocument(rawFile: string): { document: DocumentIndex; scanDiagnostics: Diagnostic[] } {
    const rules = loadPathRules(this.root);
    const scanDiagnostics: Diagnostic[] = [];
    if (rules.error) scanDiagnostics.push({ code: 'invalidIgnoreFile', severity: 'error', message: rules.error });
    const file = this.sourcePath(rawFile, rules);
    try {
      if (fs.lstatSync(path.join(this.root, file)).isSymbolicLink()) throw new IndexError('fileNotFound', `Markdown file is not indexed: ${file}`);
    } catch (error) {
      if (error instanceof IndexError) throw error;
    }
    let folderGlossary = parseFolderGlossaryConfig(undefined);
    if (this.fsHasFile(FOLDER_GLOSSARY_CONFIG, rules)) {
      try { folderGlossary = parseFolderGlossaryConfig(this.readSourceFile(FOLDER_GLOSSARY_CONFIG)); }
      catch (error) { folderGlossary.error = errorMessage(error); }
    }
    if (folderGlossary.error) scanDiagnostics.push({ code: 'invalidGlossaryConfig', severity: 'error', message: folderGlossary.error });
    const frontmatterLenient = folderGlossary.frontmatter.lenient ?? true;
    const source = this.readSourceFile(file);
    const signature = fs.statSync(path.join(this.root, file), { bigint: true });
    const config = this.configFromFs(file, rules);
    const frontmatter = parseDocumentForConfig(source, frontmatterLenient);
    const settings = mergeSettings(config.project, frontmatter);
    settings.settings = { ...settings.settings, markdown_chroma: config.project.settings?.markdown_chroma };
    const io = { has: (rel: string) => this.fsHasFile(rel, rules), read: (rel: string) => this.readSourceFile(rel) };
    const bib = this.bibliography(settings, file, io);
    const plugin = this.plugins(settings, file, new Map(), io);
    const glossary = matchFolderGlossary(folderGlossary, file);
    const document = parseIndex(file, source, settings, plugin.names, glossary, folderGlossary.plugins, frontmatterLenient);
    if (config.error) document.diagnostics.push({ code: 'invalidConfig', message: config.error, file, severity: 'error' });
    document.diagnostics.push(...bib.diagnostics); document.bibliographyKeys = bib.keys;
    document.diagnostics.push(...plugin.diagnostics);
    document.signature = `${signature.ino}:${signature.size}:${signature.mtimeNs}:${signature.ctimeNs}`;
    return { document, scanDiagnostics };
  }
  resolveImagesLocally(document: DocumentIndex): boolean {
    const rules = loadPathRules(this.root);
    for (const image of document.images) {
      let target = image.source.split('#')[0];
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) { image.resolution = { status: 'external' }; continue; }
      try { target = decodeURIComponent(target); } catch { /* Literal malformed escapes. */ }
      target = target.split('?')[0];
      if (/[\0\\]/.test(target) || path.posix.isAbsolute(target)) { image.resolution = { status: 'outside' }; continue; }
      const wiki = image.syntax === 'obsidian-embed';
      if (wiki && !target.includes('/') && !target.startsWith('./') && !target.startsWith('../')) {
        const localDir = path.posix.dirname(document.file);
        const localRel = path.posix.normalize(path.posix.join(localDir, target));
        const rootRel = path.posix.normalize(target);
        if (this.fsHasFile(localRel, rules)) { image.resolution = { status: 'found', file: localRel }; continue; }
        if (localRel !== rootRel && this.fsHasFile(rootRel, rules)) { image.resolution = { status: 'found', file: rootRel }; continue; }
        // Obsidian vault-wide basename/alias resolution needs the full index.
        return false;
      }
      const relative = path.posix.normalize(path.posix.join(path.posix.dirname(document.file), target));
      if (relative === '..' || relative.startsWith('../')) { image.resolution = { status: 'outside' }; continue; }
      image.resolution = this.fsHasFile(relative, rules) ? { status: 'found', file: relative } : { status: 'missing' };
    }
    return true;
  }
  readSourceText(file: string, singleFile = false): string {
    return singleFile ? this.readSourceFile(file) : this.readFile(file);
  }
  /** Explicit expansion uses the same saved-source checks, including local code files. */
  readExpansionSource(file: string): string {
    if (path.isAbsolute(file) || /[\0\\]/.test(file)) throw new IndexError('invalidFile', 'File arguments must be root-relative paths.');
    file = path.posix.normalize(file);
    if (isExcludedIndexPath(this.root, path.resolve(this.root, file), this.cacheDirectory, this.pathRules)) throw new IndexError('outsideRoot', 'Expansion source is outside the root or excluded.');
    const source = this.readFile(file);
    const document = this.data?.documents.find(item => item.file === file);
    if (document?.sourceHash && hash(source) !== document.sourceHash) throw new IndexError('documentChanged', `Document changed; observe its source again: ${file}`);
    return source;
  }
  expansionConfiguration(file: string) { return this.config(file); }
  readLines(args: { file: string; startLine: number; endLine?: number; sourceHash?: string }) {
    const file = this.sourcePath(args.file), source = this.readSourceFile(file);
    const sourceHash = hash(source);
    if (args.sourceHash && args.sourceHash !== sourceHash) throw new IndexError('documentChanged', `Document changed; search again: ${file}`);
    const lines = source.split('\n').length - Number(source.endsWith('\n'));
    if (args.startLine > lines) throw new IndexError('lineNotFound', `Start line is past the end of the file: ${file}`);
    const endLine = Math.min(args.endLine ?? args.startLine + 19, lines);
    return { file, startLine: args.startLine, endLine, sourceHash, content: extract(source, args.startLine, endLine) };
  }
  backlinks(document: DocumentIndex, termId?: string, anchor?: string) {
    let term: Term | undefined;
    if (termId) {
      term = document.terms.find(t => t.localId === termId || t.id === termId || t.identifier === termId);
      if (!term) {
        const byName = document.terms.filter(t => matchesTermName(t, termId));
        if (byName.length > 1) throw new IndexError('ambiguousTerm', `Multiple definitions match in ${document.file}: ${termId}`, byName);
        term = byName[0];
      }
      if (!term) throw new IndexError('termNotFound', `Term is not defined in ${document.file}: ${termId}`);
    }
    let anchorTargetIds: Set<string> | undefined;
    let anchorDecoded: string | undefined;
    let anchorNormalized: string | undefined;
    if (anchor !== undefined) {
      anchorDecoded = (() => { try { return decodeURIComponent(anchor); } catch { return anchor; } })();
      anchorNormalized = normalizeLabel(anchorDecoded)?.identifier ?? anchorDecoded;
      anchorTargetIds = new Set<string>();
      for (const section of document.sections) {
        if (section.id === anchorDecoded || key(section.title) === key(anchorDecoded) || section.labels.some(l => (normalizeLabel(l)?.identifier ?? l) === anchorNormalized))
          anchorTargetIds.add(section.id);
      }
      for (const target of document.targets) {
        if (target.label === anchorDecoded || target.identifier === anchorNormalized) {
          if (target.id) anchorTargetIds.add(target.id);
        }
      }
      for (const item of document.terms) {
        if (matchesTermIdentifier(item, anchorDecoded)) anchorTargetIds.add(item.id);
      }
    }
    return this.data.documents.flatMap(source => source.outgoing.filter(ref => {
      if (ref.resolution?.status !== 'found' || ref.resolution.file !== document.file) return false;
      if (term && ref.resolution.targetId !== term.id) return false;
      if (anchor !== undefined) {
        if (ref.resolution.targetId && anchorTargetIds?.has(ref.resolution.targetId)) return true;
        if (ref.fragment !== null) {
          const refFrag = (() => { try { return decodeURIComponent(ref.fragment!); } catch { return ref.fragment!; } })();
          if (key(refFrag) === key(anchorDecoded!) || (normalizeLabel(refFrag)?.identifier ?? refFrag) === anchorNormalized) return true;
        }
        return false;
      }
      return true;
    }).map(reference => ({ file: source.file, ...reference })));
  }
}

function parseDocumentForConfig(source: string, lenient = true): Record<string, unknown> { return parseFrontmatter(source, { lenient })?.values ?? {}; }
export function unresolved(reference: Reference): boolean {
  return ['missing', 'ambiguous', 'outside'].includes(reference.resolution?.status ?? 'missing') || ['missing', 'ambiguous', 'notIndexed'].includes(reference.resolution?.fragmentStatus ?? '');
}
