/**
 * Events that the rules of a folder should match, made from the rules alone:
 * nothing here uses one of the engines that are compared.
 * node events.mjs <rules folder> <output.ndjson>
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { load } from 'js-yaml';

const [, , folder, output] = process.argv;

/** A text that the value of a rule asks for, wildcards filled in. */
const filled = (value) =>
  value.replace(/\\([\\*?])|\*|\?/g, (found, escaped) => escaped ?? (found === '*' ? 'Zz' : 'q'));

function encoded(text, modifiers) {
  const wide = modifiers.some((m) => ['wide', 'utf16le', 'utf16'].includes(m));
  // Preceded by whole groups of three bytes, so that both base64 modifiers find it.
  return Buffer.from(text, wide ? 'utf16le' : 'utf8').toString('base64').replace(/=+$/, '');
}

function sample(value, modifiers, turn) {
  if (typeof value !== 'string') return value;
  if (modifiers.includes('re')) return null;
  if (modifiers.includes('cidr')) {
    const [network] = value.split('/');
    return network.includes(':') ? network.replace(/::$/, '::5') : network.replace(/\.0$/, '.7');
  }
  let text = filled(value);
  if (modifiers.includes('windash')) text = text.replace(/[-/]/g, () => '-/–'[turn % 3]);
  if (modifiers.some((m) => m.startsWith('base64'))) return `x ${encoded(text, modifiers)}`.slice(modifiers.includes('contains') ? 0 : 2);
  // Case does not count, unless the rule says so.
  if (!modifiers.includes('cased') && turn % 2) text = text.toUpperCase();
  if (modifiers.includes('contains')) return `ab ${text} cd`;
  if (modifiers.includes('startswith')) return `${text} cd`;
  if (modifiers.includes('endswith')) return `ab${text}`;
  return text;
}

function eventFor(detection, turn, withFilters) {
  const event = {};
  const words = [];
  const put = (field, value) => {
    // Two conditions on one field: both texts in it, endings last.
    if (typeof event[field] === 'string' && typeof value === 'string') event[field] = `${event[field]} ${value}`;
    else event[field] = value;
  };
  for (const [name, selection] of Object.entries(detection)) {
    if (name === 'condition' || name === 'timeframe') continue;
    if (!withFilters && /^(filter|not)/i.test(name)) continue;
    const list = Array.isArray(selection) ? selection : [selection];
    const chosen = list[turn % list.length];
    if (chosen === null || typeof chosen !== 'object') {
      words.push(filled(String(chosen)));
      continue;
    }
    for (const [key, wanted] of Object.entries(chosen)) {
      const [field, ...modifiers] = key.split('|');
      if (modifiers.includes('exists') || wanted === null) continue;
      const values = Array.isArray(wanted) ? wanted : [wanted];
      const taken = modifiers.includes('all') ? values : [values[turn % values.length]];
      for (const value of taken) {
        const text = sample(value, modifiers, turn);
        if (text === null) continue;
        if (field === '') words.push(String(text));
        else put(field, text);
      }
    }
  }
  if (words.length > 0) event.message = words.join(' ');
  return event;
}

const events = [];
const files = readdirSync(folder, { recursive: true }).filter((f) => f.endsWith('.yml')).sort();
files.forEach((file, i) => {
  const { detection } = load(readFileSync(`${folder}/${file}`, 'utf8'));
  for (const [turn, withFilters] of [[i, false], [i + 1, true]]) {
    const event = eventFor(detection, turn, withFilters);
    if (Object.keys(event).length > 0) events.push(event);
  }
});
writeFileSync(output, events.map((event, i) => JSON.stringify({ ...event, _row: `#${i}` })).join('\n') + '\n');
console.log(`${events.length} events from ${files.length} rules`);
