/** This engine as a command, so that it is timed like the others: read, match, write. */
import { closeSync, openSync, readFileSync, readdirSync, writeSync } from 'node:fs';
import { loadRules } from '@logtide/sigma-engine';

const [, , folder, events, output] = process.argv;
const files = readdirSync(folder, { recursive: true }).filter((f) => f.endsWith('.yml'));
const rules = loadRules(files.map((f) => readFileSync(`${folder}/${f}`, 'utf8')));
const out = openSync(output, 'w');
for (const line of readFileSync(events, 'utf8').split('\n')) {
  if (line === '') continue;
  const event = JSON.parse(line);
  for (const { rule, matchedFields } of rules.match(event)) {
    writeSync(out, `${JSON.stringify({ rule_title: rule.title, rule_id: rule.id, level: rule.level, tags: rule.tags, matchedFields, event })}\n`);
  }
}
closeSync(out);
process.exit(0);
