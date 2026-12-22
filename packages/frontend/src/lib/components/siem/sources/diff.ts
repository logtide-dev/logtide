/** A readable difference between two versions of a rule. */

export type DiffLine = { kind: 'same' | 'added' | 'removed'; text: string };

/** Beyond this a line by line comparison would freeze the page. */
export const MAX_DIFF_LINES = 2000;

/** Line by line, by longest common subsequence. Null when the texts are too long. */
export function lineDiff(before: string, after: string): DiffLine[] | null {
  const a = lines(before);
  const b = lines(after);
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return null;
  // common[i][j]: longest common subsequence of a from i and b from j.
  const common = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i][j] = a[i] === b[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] });
      i++;
      j++;
    } else if (common[i + 1][j] >= common[i][j + 1]) out.push({ kind: 'removed', text: a[i++] });
    else out.push({ kind: 'added', text: b[j++] });
  }
  while (i < a.length) out.push({ kind: 'removed', text: a[i++] });
  while (j < b.length) out.push({ kind: 'added', text: b[j++] });
  return out;
}

function lines(text: string): string[] {
  const list = text.replace(/\r\n/g, '\n').split('\n');
  if (list.at(-1) === '') list.pop();
  return list;
}

const PARTS: Record<string, string> = {
  title: 'name',
  level: 'severity',
  logsource: 'which logs it reads',
  detection: 'what it looks for',
  description: 'description',
  tags: 'ATT&CK and other labels',
  falsepositives: 'known false positives',
  status: 'maturity',
  author: 'author',
  references: 'references',
  license: 'licence',
};

/** The top level blocks of a rule text, by key. */
function blocks(text: string): Map<string, string> {
  const found = new Map<string, string>();
  let key = '';
  for (const line of lines(text)) {
    const start = /^([A-Za-z_][\w-]*):/.exec(line)?.[1];
    if (start) key = start;
    if (key) found.set(key, `${found.get(key) ?? ''}${line.trimEnd()}\n`);
  }
  return found;
}

const scalar = (block: string | undefined) => block?.slice(block.indexOf(':') + 1).trim().replace(/^(['"])(.*)\1$/, '$2');

/** What changed, in words: "what it looks for", "severity from medium to high". */
export function changedParts(before: string, after: string): string[] {
  const a = blocks(before);
  const b = blocks(after);
  const out: string[] = [];
  for (const key of new Set([...b.keys(), ...a.keys()])) {
    if (a.get(key) === b.get(key)) continue;
    if (key === 'level' && a.has(key) && b.has(key)) {
      out.push(`severity from ${scalar(a.get(key))} to ${scalar(b.get(key))}`);
    } else {
      out.push(PARTS[key] ?? key);
    }
  }
  return out;
}
