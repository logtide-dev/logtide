/**
 * A |re value as JavaScript can run it. PCRE's leading "(?i)" group, common in
 * SigmaHQ rules, becomes flags.
 */
export function splitInlineFlags(source: string): { pattern: string; flags: string } {
  const match = /^\(\?([ims]+)\)/.exec(source);
  if (!match) return { pattern: source, flags: '' };
  return { pattern: source.slice(match[0].length), flags: [...new Set(match[1])].join('') };
}

/** Longest |re pattern that is compiled; longer ones never match. */
export const MAX_REGEX_PATTERN_LENGTH = 512;

/**
 * The first construct JavaScript would accept but read differently from PCRE,
 * or null. (What it cannot read at all fails to compile.)
 */
export function pcreOnlyConstruct(pattern: string): string | null {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\') {
      const next = pattern[++i] ?? '';
      if (/[a-zA-Z]/.test(next) && !/[bBdDsSwWnrtfvcxu0k]/.test(next)) return `\\${next}`;
      if (next === 'x' && !/^[0-9a-fA-F]{2}/.test(pattern.slice(i + 1))) return '\\x';
      if (next === 'u' && !/^[0-9a-fA-F]{4}/.test(pattern.slice(i + 1))) return '\\u';
    } else if (pattern.startsWith('[:', i + 1) && pattern[i] === '[') {
      return '[[:class:]]';
    } else if (pattern[i] === '{' && /^\{,\d+\}/.test(pattern.slice(i))) {
      return '{,n}';
    }
  }
  return null;
}
