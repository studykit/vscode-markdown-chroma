import { posix } from 'node:path';
import { Minimatch } from 'minimatch';
import { toText } from 'myst-common';
import type { GenericNode } from 'myst-common' with { 'resolution-mode': 'import' };
import { parseDocument } from 'yaml';
import { z } from 'zod';
import type { Frontmatter } from './frontmatter';
import { glossaryIdentifier } from './glossary';

export const FOLDER_GLOSSARY_CONFIG = 'chroma.index.yml';

export const CHECK_KINDS = ['file', 'anchor', 'term', 'citation'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

const globSchema = z.string().min(1).max(512).refine(value => !/^[\/!]|[\u0000-\u001f\\:]|(?:^|\/)\.\.(?:\/|$)/.test(value), 'Expected a root-relative glob.');
const ruleSchema = z.strictObject({
  include: globSchema,
  definitionHeading: z.string().trim().min(1).max(256),
});
const pluginActionSchema = z.literal('ignore');
const pluginNameSchema = z.string().trim().min(1).max(128);
const optionNameSchema = z.string().trim().min(1).max(128);
const directiveOptionConfigSchema = z.strictObject({
  allowOptions: z.array(optionNameSchema).max(64).optional(),
  allowUnknownOptions: z.boolean().optional(),
});
const directivePluginEntrySchema = z.union([pluginActionSchema, directiveOptionConfigSchema]);
const pluginConfigSchema = z.strictObject({
  roles: z.record(pluginNameSchema, pluginActionSchema).optional(),
  directives: z.record(pluginNameSchema, directivePluginEntrySchema).optional(),
});
const regexPatternSchema = z.string().min(1).max(256).refine(value => {
  try { new RegExp(value); return true; } catch { return false; }
}, 'Expected a valid regular expression.');
const validatorIdSchema = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Expected a validator ID starting with an ASCII letter or digit and containing only letters, digits, dots, underscores, or hyphens.');
const validatorPathSchema = z.string().trim().min(1).max(512).refine(value => {
  if (/^[\/]|[\u0000-\u001f\\]/.test(value) || /^[a-z][a-z\d+.-]*:/i.test(value)) return false;
  if (!/\.(?:mjs|js)$/i.test(value)) return false;
  const normalized = posix.normalize(value);
  return normalized !== '.' && normalized !== '..' && !normalized.startsWith('../');
}, 'Expected a root-relative .mjs or .js validator module path.');
const validatorEntrySchema = z.strictObject({
  id: validatorIdSchema,
  path: validatorPathSchema,
  include: z.array(globSchema).min(1).max(64).optional(),
  exclude: z.array(globSchema).min(1).max(64).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});
const checkConfigSchema = z.strictObject({
  ignoreAnchors: z.array(regexPatternSchema).max(64).optional(),
  excludeOutgoing: z.array(globSchema).max(64).optional(),
  checks: z.array(z.enum(CHECK_KINDS)).min(1).max(4).optional(),
  validators: z.array(validatorEntrySchema).max(32).refine(items => new Set(items.map(item => item.id)).size === items.length, 'Validator IDs must be unique.').optional(),
});
const frontmatterConfigSchema = z.strictObject({
  lenient: z.boolean().optional(),
});
const configSchema = z.strictObject({
  version: z.literal(1),
  glossaries: z.array(ruleSchema).max(64).optional(),
  plugins: pluginConfigSchema.optional(),
  check: checkConfigSchema.optional(),
  frontmatter: frontmatterConfigSchema.optional(),
});
type Rule = { matcher: Minimatch; definitionHeading: string };
export type PluginIndexAction = z.infer<typeof pluginActionSchema>;
export type DirectivePluginConfig = z.infer<typeof directivePluginEntrySchema>;
export type PluginIndexConfig = { roles: Record<string, PluginIndexAction>; directives: Record<string, DirectivePluginConfig> };
export interface CheckValidatorConfig { id: string; path: string; include?: string[]; exclude?: string[]; options?: Record<string, unknown> }
export type CheckIndexConfig = { ignoreAnchors: string[]; excludeOutgoing: string[]; checks?: CheckKind[]; validators: CheckValidatorConfig[] };
export type FrontmatterIndexConfig = { lenient?: boolean };
export type FolderGlossaryConfig = { rules: Rule[]; plugins: PluginIndexConfig; check: CheckIndexConfig; frontmatter: FrontmatterIndexConfig; error?: string };
export type FolderGlossaryMatch = { heading?: string; error?: string };
const emptyPlugins = (): PluginIndexConfig => ({ roles: {}, directives: {} });
const emptyCheck = (): CheckIndexConfig => ({ ignoreAnchors: [], excludeOutgoing: [], validators: [] });
const emptyFrontmatter = (): FrontmatterIndexConfig => ({});

export function parseFolderGlossaryConfig(source: string | undefined): FolderGlossaryConfig {
  if (source === undefined) return { rules: [], plugins: emptyPlugins(), check: emptyCheck(), frontmatter: emptyFrontmatter() };
  try {
    const yaml = parseDocument(source, { uniqueKeys: true });
    if (yaml.errors.length) throw new Error(yaml.errors[0].message);
    const config = configSchema.parse(yaml.toJS({ maxAliasCount: 50 }));
    const directives: Record<string, DirectivePluginConfig> = {};
    for (const [name, entry] of Object.entries(config.plugins?.directives ?? {})) {
      directives[name] = typeof entry === 'string'
        ? entry
        : {
            ...(entry.allowOptions ? { allowOptions: [...entry.allowOptions] } : {}),
            ...(entry.allowUnknownOptions !== undefined ? { allowUnknownOptions: entry.allowUnknownOptions } : {}),
          };
    }
    const validators: CheckValidatorConfig[] = (config.check?.validators ?? []).map(entry => ({
      id: entry.id,
      path: posix.normalize(entry.path),
      ...(entry.include ? { include: [...entry.include] } : {}),
      ...(entry.exclude ? { exclude: [...entry.exclude] } : {}),
      ...(entry.options ? { options: JSON.parse(JSON.stringify(entry.options)) as Record<string, unknown> } : {}),
    }));
    return {
      rules: (config.glossaries ?? []).map(({ include, definitionHeading }) => ({
        matcher: new Minimatch(include.replace(/^\.\//, ''), { platform: 'linux', nonegate: true, nocomment: true, nobrace: true, noext: true }),
        definitionHeading,
      })),
      plugins: {
        roles: { ...(config.plugins?.roles ?? {}) },
        directives,
      },
      check: {
        ignoreAnchors: [...(config.check?.ignoreAnchors ?? [])],
        excludeOutgoing: [...(config.check?.excludeOutgoing ?? [])],
        ...(config.check?.checks ? { checks: [...config.check.checks] } : {}),
        validators,
      },
      frontmatter: {
        ...(config.frontmatter?.lenient !== undefined ? { lenient: config.frontmatter.lenient } : {}),
      },
    };
  } catch (error) {
    const reason = error instanceof z.ZodError ? error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join(', ')
      : error instanceof Error ? error.message : String(error);
    return { rules: [], plugins: emptyPlugins(), check: emptyCheck(), frontmatter: emptyFrontmatter(), error: `${FOLDER_GLOSSARY_CONFIG} — ${reason}` };
  }
}

export function matchFolderGlossary(config: FolderGlossaryConfig, file: string): FolderGlossaryMatch {
  const titles = new Set(config.rules.filter(rule => rule.matcher.match(file)).map(rule => rule.definitionHeading));
  if (titles.size > 1) return { error: 'Matching glossary rules name different definition headings.' };
  return { heading: titles.values().next().value };
}

/** MyST document blocks can contain section headings. Quotes and directives have their own scope. */
export function* documentNodes<T extends GenericNode>(tree: T): Generator<T> {
  for (const child of tree.children ?? []) {
    yield child as T;
    if (child.type === 'block') yield* documentNodes(child as T);
  }
}

export interface FolderTerm {
  name: string;
  identifier: string;
  aliases: string[];
  reviewed?: boolean;
  headingLine: number;
}

export function findFolderTerm(tree: GenericNode, file: string, heading: string, frontmatter?: Frontmatter): { term?: FolderTerm; error?: string } {
  const matches = [...documentNodes(tree)].filter(node => node.type === 'heading' && node.depth === 2 && toText(node).trim() === heading);
  const line = matches[0]?.position?.start.line;
  if (matches.length !== 1 || !line) return { error: `Expected exactly one level-two “${heading}” definition heading.` };
  const name = posix.basename(file, posix.extname(file));
  const identifier = glossaryIdentifier(name);
  const values = frontmatter?.values;
  const rawAliases = typeof values?.aliases === 'string' ? [values.aliases] : Array.isArray(values?.aliases) ? values.aliases : [];
  const seen = new Set([identifier, 'term-']);
  const aliases: string[] = [];
  for (const value of rawAliases) {
    if (typeof value !== 'string') continue;
    const alias = value.trim(), id = glossaryIdentifier(alias);
    if (!seen.has(id)) { seen.add(id); aliases.push(alias); }
  }
  const reviewed = values?.reviewed;
  const invalidReview = reviewed !== undefined && typeof reviewed !== 'boolean';
  return {
    term: { name, identifier, aliases, headingLine: line, reviewed: frontmatter?.error || invalidReview ? undefined : reviewed !== false },
    ...(invalidReview ? { error: 'Glossary frontmatter reviewed must be a boolean.' } : {}),
  };
}

export function attachFolderTerm(tree: GenericNode, term: FolderTerm): void {
  const heading = [...documentNodes(tree)].find(node => node.type === 'heading' && node.position?.start.line === term.headingLine);
  if (!heading?.identifier) return;
  heading.folderTerm = term;
  const shadow = (node: GenericNode) => {
    if (node.type === 'definitionTerm' && node.identifier === term.identifier) node.shadowedFolderTerm = true;
    node.children?.forEach(shadow);
  };
  shadow(tree);
}
