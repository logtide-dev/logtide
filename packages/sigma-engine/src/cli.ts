import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkRules, isCasesFile, isRuleFile, type SourceFile } from './check.js';
import { loadYaml } from './document-size.js';
import { asJson, asJunit, asText, summary } from './report.js';

const HELP = `Checks Sigma rules and tries them on sample events.

Usage: npx @logtide/sigma-engine test <file or folder>... [options]

The cases of rule.yml are in rule.test.yml next to it:

  match:
    - CommandLine: powershell -enc AAAA
  no_match:
    - CommandLine: notepad

A correlation is about several events: each of its cases is a list of them.

Options:
  --format <text|json|junit>  text by default
  --output <file>             write the report to a file, and only the totals here
  --fields <file>             YAML or JSON with the names of your fields: { CommandLine: process.command_line }
  --time <field>              where correlations read the time of an event, "timestamp" by default
  --allow-unsupported         do not fail on rules this engine cannot evaluate
  --require-cases             fail on rules without cases
  --help, --version

Exit codes: 0 all good, 1 something failed, 2 wrong use.
`;

export interface Terminal {
  cwd: string;
  out(text: string): void;
  err(text: string): void;
}

/** Wrong use, told in one line. */
class UsageError extends Error {}

export function main(args: string[], io: Terminal): number {
  try {
    return run(args, io);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.err(`${error.message}\nTry: npx @logtide/sigma-engine --help\n`);
    return 2;
  }
}

function run(args: string[], io: Terminal): number {
  const { values, positionals } = options(args);
  if (values.help) {
    io.out(HELP);
    return 0;
  }
  if (values.version) {
    io.out(`${JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}\n`);
    return 0;
  }
  const [command, ...paths] = positionals;
  if (command !== 'test') throw new UsageError(command === undefined ? 'Say what to do' : `Unknown command: ${command}`);
  if (paths.length === 0) throw new UsageError('Give at least one file or folder');
  const format = values.format ?? 'text';
  if (!['text', 'json', 'junit'].includes(format)) throw new UsageError(`Unknown format: ${format}`);

  const files = collect(paths, io.cwd);
  if (!files.some((f) => isRuleFile(f.path))) throw new UsageError(`No rules (.yml or .yaml) in ${paths.join(', ')}`);
  const allowUnsupported = values['allow-unsupported'] === true;
  const report = checkRules(files, {
    fields: values.fields === undefined ? undefined : fieldNames(resolve(io.cwd, values.fields)),
    time: values.time,
    allowUnsupported,
    requireCases: values['require-cases'] === true,
  });
  const text = format === 'json' ? asJson(report) : format === 'junit' ? asJunit(report, allowUnsupported) : asText(report);
  if (values.output === undefined) {
    io.out(text);
  } else {
    attempt(`Cannot write ${values.output}`, () => writeFileSync(resolve(io.cwd, values.output!), text));
    io.out(`${summary(report)}\n`);
  }
  return report.ok ? 0 : 1;
}

function options(args: string[]) {
  return attempt('', () =>
    parseArgs({
      args,
      allowPositionals: true,
      options: {
        format: { type: 'string' },
        output: { type: 'string' },
        fields: { type: 'string' },
        time: { type: 'string' },
        'allow-unsupported': { type: 'boolean' },
        'require-cases': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
      },
    })
  );
}

function attempt<T>(what: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new UsageError(what === '' ? message : `${what}: ${message}`);
  }
}

/** The rules and cases in some files and folders, by path from where the command runs. */
function collect(paths: string[], cwd: string): SourceFile[] {
  const found = new Map<string, SourceFile>();
  const add = (full: string) => {
    const path = relative(cwd, full).replaceAll('\\', '/');
    if (!found.has(path)) found.set(path, { path, text: attempt(`Cannot read ${path}`, () => readFileSync(full, 'utf8')) });
  };
  const walk = (folder: string) => {
    const entries = attempt(`Cannot read ${folder}`, () => readdirSync(folder, { withFileTypes: true }));
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.git') walk(full);
      } else if (isRuleFile(entry.name) || isCasesFile(entry.name)) {
        add(full);
      }
    }
  };
  for (const path of paths) {
    const full = resolve(cwd, path);
    if (attempt(`Cannot read ${path}`, () => statSync(full)).isDirectory()) {
      walk(full);
      continue;
    }
    add(full);
    // One rule on its own comes with its cases.
    if (isRuleFile(path)) {
      for (const end of ['.test.yml', '.test.yaml', '.test.json']) {
        const cases = full.replace(/\.ya?ml$/i, end);
        if (statSync(cases, { throwIfNoEntry: false })?.isFile()) add(cases);
      }
    }
  }
  return [...found.values()];
}

function fieldNames(path: string): Record<string, string> {
  const names = attempt(`Cannot read ${path}`, () => loadYaml(readFileSync(path, 'utf8'), { maxWrittenBytes: 2 ** 20 }));
  if (typeof names !== 'object' || names === null || Array.isArray(names) || !Object.values(names).every((v) => typeof v === 'string')) {
    throw new UsageError(`${path} must map rule fields to your fields, one name each`);
  }
  return names as Record<string, string>;
}
