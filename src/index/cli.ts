import { CHECK_KINDS } from '../folder-glossary';
import { IndexService, errorRecord, type IndexQuery, type QueryCommand } from './query';
import { IndexError, SCHEMA_VERSION } from './types';
import { formatCliResult, formatCliError, presentResult, presentError, retrievalStatus } from './presentation';
import { formatHelp, pluginTutorialText, tutorialText } from './cli-help';

const commands: Record<string, string[]> = {
  'expand-directive': ['line', 'max-depth', 'max-chars', 'source-hash', 'allow-project-plugins'],
  index: ['rebuild'], check: ['include', 'exclude', 'exclude-outgoing', 'ignore-anchor', 'checks'], diagnostics: ['code'], notes: ['unresolved'], search: ['tag', 'where', 'has-property', 'exact-tag'],
  'read-frontmatter': ['source-hash'],
  'read-lines': ['start', 'end', 'source-hash'],
  backlinks: ['term', 'anchor'], sections: [], 'read-section': ['id', 'label', 'title', 'heading-path', 'line', 'no-children', 'source-hash'],
  tables: ['section'], images: ['section'], glossaries: [], terms: ['glossary', 'name', 'reviewed'],
  'read-term': ['id', 'file', 'source-hash'], 'read-glossary': ['id', 'title', 'heading-path'], read: ['id', 'select', 'max-chars'],
};
const flags = new Set(['help', 'json', 'debug', 'rebuild', 'no-cache', 'strict', 'unresolved', 'exact-tag', 'no-children', 'allow-project-plugins']);
const repeated = new Set(['id', 'tag', 'has-property', 'include', 'exclude', 'exclude-outgoing', 'ignore-anchor', 'checks']);
interface Arguments { command: string; positional: string[]; values: Map<string, string[]> }
function parseArguments(argv: string[]): Arguments {
  const end = argv.indexOf('--'), options = end < 0 ? argv : argv.slice(0, end);
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') return { command: 'help', positional: [], values: new Map() };
  if (argv[0] === '--tutorial' || argv[0] === 'tutorial') return { command: 'tutorial', positional: [], values: new Map() };
  if (argv[0] === '--plugin-tutorial' || argv[0] === 'plugin-tutorial') return { command: 'plugin-tutorial', positional: [], values: new Map() };
  if (argv[0] === 'help') return { command: 'help', positional: argv[1] && commands[argv[1]] ? [argv[1]] : [], values: new Map() };
  if (options.includes('--help') || options.includes('-h'))
    return { command: 'help', positional: commands[argv[0]] ? [argv[0]] : [], values: new Map() };
  const command = argv[0]; if (!commands[command]) throw new IndexError('invalidArguments', `Unknown command: ${command}. Use --help.`);
  const allowed = new Set(['root', 'cache-dir', 'no-cache', 'json', 'debug', 'strict', ...commands[command]]);
  const values = new Map<string, string[]>(); const positional: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const argument = argv[i];
    if (argument === '--') { positional.push(...argv.slice(i + 1)); break; }
    if (!argument.startsWith('-')) { positional.push(argument); continue; }
    const option = /^--([\w-]+)(?:=(.*))?$/.exec(argument);
    if (!option || !allowed.has(option[1])) throw new IndexError('invalidArguments', `Unknown option for ${command}: ${argument}`);
    const name = option[1];
    if (values.has(name) && !repeated.has(name)) throw new IndexError('invalidArguments', `Option may only be supplied once: --${name}`);
    let value = option[2];
    if (flags.has(name)) { if (value !== undefined) throw new IndexError('invalidArguments', `--${name} does not take a value.`); value = 'true'; }
    else {
      if (value === undefined) { value = argv[++i]; if (!value || value.startsWith('--')) throw new IndexError('invalidArguments', `Missing value for --${name}.`); }
      if (!value) throw new IndexError('invalidArguments', `Empty value for --${name}.`);
    }
    values.set(name, [...(values.get(name) ?? []), value]);
  }
  const has = (name: string) => values.has(name);
  const oneFile = ['sections', 'read-section', 'read-frontmatter', 'read-lines', 'expand-directive'].includes(command);
  const optionalFile = ['backlinks', 'diagnostics', 'tables', 'images', 'glossaries', 'terms', 'read-glossary'].includes(command);
  if ((oneFile && positional.length !== 1) || (optionalFile && positional.length > 1) || (!oneFile && !optionalFile && command !== 'read-term' && positional.length)) throw new IndexError('invalidArguments', `Invalid positional arguments for ${command}. Use --help.`);
  if (command === 'backlinks') {
    if (!positional.length && !has('term')) throw new IndexError('invalidArguments', 'backlinks requires a <file> or --term <id-or-name>.');
    if (has('anchor') && !positional.length) throw new IndexError('invalidArguments', '--anchor requires a <file>.');
  }
  if (command === 'read-section' && (['id', 'label', 'title', 'heading-path', 'line'].filter(has).length !== 1 || (values.get('id')?.length ?? 0) > 1)) throw new IndexError('invalidArguments', 'read-section requires exactly one --title, --heading-path, --id, --label or --line.');
  if (['tables', 'images'].includes(command) && has('section') && !positional.length) throw new IndexError('invalidArguments', '--section requires a file.');
  if (command === 'read-term' && (has('id') === (positional.length > 0) || (has('id') && has('file')))) throw new IndexError('invalidArguments', 'read-term requires names OR global --id values; --file only applies to names.');
  if (command === 'read-glossary' && (has('id')
    ? positional.length > 0 || has('title') || has('heading-path')
    : positional.length !== 1 || ['title', 'heading-path'].filter(has).length !== 1))
    throw new IndexError('invalidArguments', 'read-glossary requires a file with --title or --heading-path, OR global --id values.');
  if (command === 'read' && (has('id') === has('select') || (has('max-chars') && !has('select'))))
    throw new IndexError('invalidArguments', 'read requires --select JSON OR --id values; --max-chars applies to --select.');
  if (command === 'search' && !['tag', 'where', 'has-property'].some(has)) throw new IndexError('invalidArguments', 'search requires a tag or property filter.');
  return { command, positional, values };
}
export interface CliIO { stdout(value: string): void; stderr(value: string): void }
const defaultIO: CliIO = { stdout: value => process.stdout.write(value), stderr: value => process.stderr.write(value) };
export async function runCli(argv: string[], io: CliIO = defaultIO): Promise<number> {
  let parsed: Arguments | undefined;
  try {
    parsed = parseArguments(argv);
    if (parsed.command === 'help') { io.stdout(formatHelp(parsed.positional[0])); return 0; }
    if (parsed.command === 'tutorial') { io.stdout(tutorialText); return 0; }
    if (parsed.command === 'plugin-tutorial') { io.stdout(pluginTutorialText); return 0; }
    const { command, positional, values } = parsed;
    const get = (name: string) => values.get(name)?.[0]; const has = (name: string) => values.has(name);
    let where: Record<string, string | number | boolean | null> = {};
    if (has('where')) {
      try { where = JSON.parse(get('where')!); }
      catch { throw new IndexError('invalidArguments', '--where must be a JSON object.'); }
      if (!where || Array.isArray(where) || typeof where !== 'object' || Object.values(where).some(v => v !== null && !['string', 'number', 'boolean'].includes(typeof v))) throw new IndexError('invalidArguments', '--where values must be strings, numbers, booleans or null.');
    }
    const queryArguments: Record<string, unknown> = {};
    const mapping: Record<string, string> = { tag: 'tags', 'has-property': 'hasProperty', 'exact-tag': 'exactTag', 'source-hash': 'sourceHash', 'heading-path': 'headingPath', start: 'startLine', end: 'endLine', select: 'selections', 'max-chars': 'maxChars', 'max-depth': 'maxDepth', 'exclude-outgoing': 'excludeOutgoing', 'ignore-anchor': 'ignoreAnchors' };
    for (const [name, list] of values) {
      if (['root', 'cache-dir', 'no-cache', 'json', 'debug', 'strict', 'where', 'no-children', 'allow-project-plugins'].includes(name)) continue;
      const key = name === 'id' ? (command === 'read-section' ? 'id' : 'ids') : mapping[name] ?? name;
      if (name === 'checks') {
        const items = list.flatMap(entry => entry.split(',').map(part => part.trim()).filter(Boolean));
        const invalid = items.filter(item => !(CHECK_KINDS as readonly string[]).includes(item));
        if (!items.length || invalid.length) throw new IndexError('invalidArguments', `Invalid --checks value: ${invalid.join(', ') || '(empty)'}. Expected: ${CHECK_KINDS.join(', ')}.`);
        queryArguments[key] = [...new Set(items)];
      } else if (name === 'heading-path' || name === 'select') {
        try { queryArguments[key] = JSON.parse(list[0]); }
        catch { throw new IndexError('invalidArguments', `--${name} must be a JSON array.`); }
      } else if (['line', 'start', 'end', 'max-chars', 'max-depth'].includes(name)) {
        if (!/^\d+$/.test(list[0])) throw new IndexError('invalidArguments', `--${name} requires an integer.`);
        queryArguments[key] = Number(list[0]);
      } else if (name === 'reviewed') {
        if (list[0] !== 'true' && list[0] !== 'false') throw new IndexError('invalidArguments', '--reviewed requires true or false.');
        queryArguments[key] = list[0] === 'true';
      } else queryArguments[key] = repeated.has(name) && key !== 'id' ? list : flags.has(name) ? true : list[0];
    }
    if (has('where')) queryArguments.where = where;
    if (has('no-children')) queryArguments.includeChildren = false;
    if (positional.length) queryArguments[command === 'read-term' ? 'names' : 'file'] = command === 'read-term' ? positional : positional[0];
    const service = new IndexService(get('root'), get('cache-dir'), { allowProjectPlugins: has('allow-project-plugins'), noCache: has('no-cache') });
    const query = { command: command as QueryCommand, arguments: queryArguments } as IndexQuery;
    const result = await service.execute(query), status = retrievalStatus(result, query);
    if (has('debug')) for (const diagnostic of result.diagnostics ?? []) io.stderr(`${diagnostic.file ?? '.'}${diagnostic.line ? ':' + diagnostic.line : ''}: ${diagnostic.code}: ${diagnostic.message}\n`);
    else for (const issue of status.issues) io.stderr(`${issue.file ? issue.file + ': ' : ''}${issue.message}\n`);
    if (has('debug')) io.stdout(JSON.stringify(result, null, 2) + '\n');
    else if (has('json')) io.stdout(JSON.stringify(presentResult(result, query)) + '\n');
    else {
      if ('items' in result) for (const item of result.items) if (item.status === 'error') io.stderr(formatCliError(item.error));
      if ('items' in result) for (const item of result.items) if (item.status === 'ok' && 'reviewed' in item && item.reviewed === false)
        io.stderr(`${item.file}: Term definition is unreviewed.\n`);
      if ('budget' in result) for (const item of result.items) if (item.status === 'omitted')
        io.stderr(`${item.file}: ${'title' in item ? item.title : item.name}: Omitted within the read budget; needs ${item.requiredChars} characters. Request it separately or increase --max-chars.\n`);
      io.stdout(formatCliResult(result));
    }
    const queryCommands = new Set(['notes', 'search', 'backlinks', 'sections', 'read-section', 'read-lines', 'read-frontmatter', 'tables', 'images', 'glossaries', 'terms', 'read-term', 'read-glossary', 'read']);
    const hasItemFailure = 'items' in result && result.items.some(item => item.status !== 'ok');
    if (has('debug')) return result.complete ? 0 : 1;
    if (command === 'check') {
      return has('strict')
        ? (status.complete ? 0 : 1)
        : ('brokenCount' in result && result.brokenCount === 0 && !('hasBlockingDiagnostics' in result && result.hasBlockingDiagnostics) ? 0 : 1);
    }
    if (queryCommands.has(command)) return hasItemFailure ? 1 : has('strict') ? (status.complete ? 0 : 1) : 0;
    return status.complete ? 0 : 1;
  } catch (error) {
    const detailed = errorRecord(error);
    const debug = argv.includes('--debug') || argv.includes('--debug=true');
    const json = debug || argv.includes('--json') || argv.includes('--json=true');
    if (json) io.stdout(JSON.stringify({ ...(debug ? { schemaVersion: SCHEMA_VERSION } : {}), complete: false, error: debug ? detailed : presentError(detailed) }) + '\n');
    io.stderr(debug ? `${detailed.code}: ${detailed.message}\n` : formatCliError(detailed));
    return detailed.code === 'invalidArguments' ? 2 : 1;
  }
}
