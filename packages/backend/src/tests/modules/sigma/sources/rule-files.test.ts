import { describe, it, expect } from 'vitest';
import { SigmaParser } from '../../../../modules/sigma/parser.js';
import { decodeText, readRuleFiles, splitDocuments, textHash } from '../../../../modules/sigma/sources/rule-files.js';

const rule = (title: string, extra = '') =>
  `title: ${title}\n${extra}logsource:\n  product: linux\ndetection:\n  selection:\n    a: 1\n  condition: selection\n`;
const file = (path: string, content: string | Buffer) => ({ path, content: Buffer.from(content as string) });
const read = (...files: { path: string; content: Buffer }[]) => readRuleFiles(files);

describe('rule files', () => {
  it('reads a rule with its exact text, id and the blob id of git', () => {
    const text = `---\n# note\n${rule('One', 'id: abc\ntags: [attack.t1059]\nlevel: high\n')}`;
    const { rules, invalid } = read(file('a.yml', text));
    expect(invalid).toEqual([]);
    expect(rules).toEqual([{ path: 'a.yml', position: 0, sigmaId: 'abc', title: 'One', hash: textHash(text), yaml: text, level: 'high', tags: ['attack.t1059'], description: null, bytes: expect.any(Number) }]);
    // git hash-object of "title: a\n"
    expect(textHash('title: a\n')).toBe(textHash(Buffer.from('title: a\n').toString()));
    expect(textHash('')).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  });

  it('tells apart the rules of one file, and goes on after a broken one', () => {
    const { rules, invalid } = read(file('a.yml', `${rule('One')}---\ntitle: [\n--- # third\n${rule('Three')}`));
    expect(rules.map((r) => [r.position, r.title, r.sigmaId])).toEqual([[0, 'One', null], [2, 'Three', null]]);
    expect(invalid).toHaveLength(1);
    expect(invalid[0]).toMatchObject({ path: 'a.yml', position: 1 });
    expect(invalid[0].message).toMatch(/^It is not valid YAML at line/);
  });

  it('takes the ids of repositories that number their rules', () => {
    const { rules, invalid } = read(file('a.yml', rule('N', 'id: 200113\n')));
    expect(invalid).toEqual([]);
    expect(rules[0].sigmaId).toBe('200113');
  });

  it('is not misled by separators inside a value, at the end, or by directives', () => {
    const text = `${rule('One')}description: |\n  before\n  ---\n  after\n`;
    expect(splitDocuments(text)).toEqual([text]);
    expect(splitDocuments(`${rule('One')}---\n`)).toEqual([rule('One')]);
    expect(splitDocuments(`${rule('One')}...\n`)).toEqual([rule('One')]);
    const directive = `%YAML 1.2\n---\n${rule('One')}`;
    expect(read(file('a.yml', directive)).rules).toHaveLength(1);
    expect(splitDocuments('# only a comment\n---\n')).toEqual([]);
  });

  it('reads UTF-16 and a byte order mark, and refuses what is not text', () => {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(rule('Uno'), 'utf16le')]);
    expect(read(file('a.yml', utf16)).rules[0].title).toBe('Uno');
    expect(decodeText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a: 1')]))).toBe('a: 1');
    expect(decodeText(Buffer.from([0x61, 0x00]))).toBeNull();
    expect(read(file('a.yml', Buffer.from([0xc3, 0x28]))).invalid[0].message).toBe('It is not UTF-8 or UTF-16 text');
  });

  it('leaves other YAML alone and reports what claims to be a rule', () => {
    const { rules, invalid, otherFiles } = read(
      file('compose.yml', 'services: {}\n'), file('list.yml', '- a\n'), file('empty.yml', ''),
      file('correlation.yml', 'title: c\ncorrelation: {}\n'), file('nodetection.yml', 'title: x\nlogsource: {}\n'),
      file('pack.yml', rule('P', 'id: pack-auth-security-x\n')), file('number.yml', rule('N', 'id: [12]\n')), file('tags.yml', rule('T', 'tags: {a: 1}\n')),
      file('global.yml', `action: global\n${rule('G')}`)
    );
    expect(rules).toEqual([]);
    expect(otherFiles).toEqual(['compose.yml', 'list.yml', 'empty.yml']);
    expect(invalid.map((i) => i.path)).toEqual(['correlation.yml', 'nodetection.yml', 'pack.yml', 'number.yml', 'tags.yml', 'global.yml']);
  });

  it('refuses text the database cannot store and aliases that explode', () => {
    expect(read(file('nul.yml', rule('"a\\0b"'))).invalid[0].message).toMatch(/cannot be stored/);
    expect(read(file('surrogate.yml', rule('"a\\uD800b"'))).invalid[0].message).toMatch(/cannot be stored/);
    let bomb = 'a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n';
    for (let i = 1; i < 12; i++) bomb += `a${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(', ')}]\n`;
    const started = Date.now();
    expect(read(file('bomb.yml', bomb + rule('B'))).invalid[0].message).toMatch(/too large/);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(read(file('loop.yml', `${rule('L')}self: &s\n  again: *s\n`)).invalid[0].message).toMatch(/too large|not valid YAML/);
  });

  it('refuses a rule with more regular expressions than anyone writes', () => {
    const withRegexes = (n: number) => rule('R').replace('    a: 1\n', `    a|re:\n${Array.from({ length: n }, (_, i) => `      - x${i}\n`).join('')}`);
    expect(read(file('ok.yml', withRegexes(500))).rules).toHaveLength(1);
    expect(read(file('many.yml', withRegexes(501))).invalid[0].message).toMatch(/too many selections, values or regular expressions/);
  });

  it('lists the first broken files, counts the others and remembers all of them', () => {
    const files = Array.from({ length: 500 }, (_, i) => file(`f${i}.yml`, 'title: ['));
    const found = readRuleFiles([...files, file('many.yml', `${'detection:\n---\n'.repeat(900)}${rule('Good')}`)]);
    expect(found.invalid).toHaveLength(300);
    expect(found.invalidMore).toBe(500 + 900 - 300);
    expect(found.unreadable).toHaveLength(501);
    expect(found.rules.map((r) => r.title)).toEqual(['Good']);
  });

  it('measures a rule written out, one by one and all together', () => {
    const aliased = (n: number) => `title: T\nx: &a "${'q'.repeat(800)}"\nlogsource:\n  product: linux\ndetection:\n  s:\n    f|contains: [${Array(n).fill('*a').join(',')}]\n  condition: s\n`;
    expect(read(file('big.yml', aliased(4900))).invalid[0].message).toMatch(/too large once its YAML aliases are written out/);
    expect(read(file('ok.yml', aliased(300))).rules[0].bytes).toBeGreaterThan(240_000);
    const many = Array.from({ length: 80 }, (_, i) => file(`r${i}.yml`, aliased(300)));
    expect(readRuleFiles(many).tooMuch).toBe('bytes');
    // Wherever the aliases are.
    const elsewhere = (field: string) => `title: T\nx: &a "${'q'.repeat(800)}"\n${field === 'tags' ? '' : `${field}\n`}logsource:\n  product: linux\n${field === 'logsource' ? `  definition: [${Array(300).fill('*a').join(',')}]\n` : ''}detection:\n  s:\n    f: z\n  condition: s\n`;
    expect(read(file('ls.yml', elsewhere('logsource').replace('logsource\n', ''))).rules[0].bytes).toBeGreaterThan(240_000);
    // The editor and the API give the same answer.
    expect(SigmaParser.parse(aliased(4900)).errors.join()).toMatch(/too large once its YAML aliases are written out/);
    expect(SigmaParser.parse(aliased(300)).errors).toEqual([]);
  });

  it('refuses names an index cannot hold, and passes on the problems found before', () => {
    expect(read(file(`${'x'.repeat(1100)}.yml`, rule('A'))).invalid[0].message).toMatch(/name of the file/);
    expect(readRuleFiles([{ path: 'l.yml', problem: 'a link' }]).invalid).toEqual([{ path: 'l.yml', position: null, sigmaId: null, title: null, message: 'a link' }]);
    expect(readRuleFiles([file('a.yml', rule('A')), file('b.yml', rule('B'))], 1).tooMuch).toBe('rules');
  });
});
