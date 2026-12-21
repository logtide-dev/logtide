import { describe, expect, it } from 'vitest';
import { parseLogRegex } from './regex.js';

const parse = (source: string, ignoreCase = false) => parseLogRegex(source, ignoreCase);
const literals = (source: string, ignoreCase = false): string[] => {
  const r = parse(source, ignoreCase);
  if (!r.ok) throw new Error(r.message);
  return r.regex.literals;
};

describe('parseLogRegex', () => {
  it.each([
    'abc', 'a.b', '^a$', '\\bword\\b', '\\d+\\w*\\s?', '[a-z0-9_-]', '[^\\d\\s.]', '(a|bc)(?:d)', 'a{3}', 'a{2,}', 'a{0,255}',
    'x+?y*?z??', '\\.\\*\\(\\)\\[\\]\\{\\}\\|\\\\\\/\\^\\$', '\\n\\t\\r', 'é東😀', 'a}b]c', '[]-]'.slice(0, 0) + '[\\]-]', 'a|', '()',
  ])('accepts %j', (source) => {
    expect(parse(source)).toMatchObject({ ok: true });
  });

  it.each([
    ['', 'Empty regex', 0],
    ['(a)\\1', 'Backreferences are not supported', 3],
    ['\\k<x>', 'Backreferences are not supported', 0],
    ['a(?=b)', 'Lookahead and lookbehind are not supported', 1],
    ['(?<!a)b', 'Lookahead and lookbehind are not supported', 0],
    ['(?i)a', 'Only (...) and (?:...) groups are supported, use ~i("...") to ignore case', 0],
    ['(?<name>a)', 'Only (...) and (?:...) groups are supported, use ~i("...") to ignore case', 0],
    ['a\\D', '\\D is not supported', 1],
    ['a\\B', '\\B is not supported', 1],
    ['\\p{L}', '\\p is not supported', 0],
    ['a{256}', 'A repeat can be at most 255', 1],
    ['a{1,999}', 'A repeat can be at most 255', 1],
    ['a{3,1}', 'Repeat bounds are in the wrong order', 1],
    ['a{,3}', 'Write a literal { as \\{', 1],
    ['{a}', 'Write a literal { as \\{', 0],
    ['*a', 'Nothing to repeat', 0],
    ['a|+', 'Nothing to repeat', 2],
    ['a++', 'Two repeats in a row are not supported', 2],
    ['^*', 'An anchor cannot be repeated', 1],
    ['(a', 'Unclosed group', 0],
    ['a)', 'Unmatched ) in regex', 1],
    ['[a', 'Unclosed class', 0],
    ['[]', 'Empty class', 0],
    ['[[:alpha:]]', 'POSIX classes are not supported, use a range like [a-z] or \\d', 1],
    ['[a-\\d]', 'Invalid range in class', 2],
    ['a\\', 'A regex cannot end with a single \\', 1],
    ['(?:a{255}){255}', 'This regex repeats too much, use smaller bounds', 0],
    [`(?:${'abcdefghij'}){255}`, 'This regex is too complex, use smaller bounds', 0],
    ['a'.repeat(501), 'Regex is too long (max 500 characters)', 500],
  ])('rejects %j', (source, message, offset) => {
    expect(parse(source)).toEqual({ ok: false, message, offset });
  });

  it('keeps the fixed strings every match contains', () => {
    expect(literals('user [0-9]+ failed')).toEqual(['user ', ' failed']);
    expect(literals('^/api/v[0-9]+/')).toEqual(['/api/v']);
    expect(literals('abc(def)ghi')).toEqual(['abcdefghi']);
    expect(literals('abc?def')).toEqual(['def']);
    expect(literals('abc+def')).toEqual(['abc', 'cdef']);
    expect(literals('(abc){2,}x')).toEqual(['abc', 'abcx']);
    expect(literals('(abc)?xy')).toEqual([]);
    expect(literals('abc|def')).toEqual([]);
    expect(literals('x(abc|def)y')).toEqual([]);
    expect(literals('ab')).toEqual([]);
    expect(literals('foo\\bbar')).toEqual(['foobar']);
    expect(literals('erreur échec', true)).toEqual(['erreur ', 'chec']);
    expect(literals('erreur échec')).toEqual(['erreur échec']);
  });
});
