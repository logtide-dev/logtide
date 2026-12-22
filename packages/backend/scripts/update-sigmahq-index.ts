/**
 * Regenerates src/modules/sigma/sources/sigmahq-index.json from a SigmaHQ
 * release package (sigma_all_rules.zip).
 *
 *   pnpm --filter @logtide/backend exec tsx scripts/update-sigmahq-index.ts <package.zip> <release tag>
 */
import { readFileSync, writeFileSync } from 'fs';
import { readSource } from '../src/modules/sigma/sources/run-worker.js';
import { packIndex } from '../src/modules/sigma/sources/sigmahq-index.js';

const [file, release] = process.argv.slice(2);
if (!file || !release) throw new Error('Give the package and its release tag');

const NOTICE =
  'The Sigma rules listed here belong to their authors and are released under the Detection Rule License (DRL) 1.1: ' +
  'https://github.com/SigmaHQ/Detection-Rule-License. This file holds only their id, title, level and ATT&CK techniques.';

const { rules } = await readSource({ type: 'package', archive: readFileSync(file) });
if (!rules || rules.rules.length < 1000) throw new Error('This is not the package with all the rules');
const index = packIndex(rules.rules, { source: 'https://github.com/SigmaHQ/sigma', notice: NOTICE, release });
// One folder a line, so that a new release gives a readable difference.
const folders = Object.entries(index.folders).map(([folder, list]) => `${JSON.stringify(folder)}:${JSON.stringify(list)}`);
const head = JSON.stringify({ source: index.source, notice: index.notice, release: index.release });
const out = new URL('../src/modules/sigma/sources/sigmahq-index.json', import.meta.url);
writeFileSync(out, `${head.slice(0, -1)},"folders":{\n${folders.join(',\n')}\n}}\n`);
console.log(`${rules.rules.length} rules written`);
