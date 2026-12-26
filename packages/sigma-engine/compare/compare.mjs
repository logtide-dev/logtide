/**
 * Runs the same rules on the same events with sigma-cli (pySigma), RSigma and
 * this engine, and tells where they disagree. See the Dockerfile for how to run it.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRules } from '@logtide/sigma-engine';

const [, , mode = 'agree', folder = '/rules', eventsFile = '/events.ndjson'] = process.argv;
const jobs = Math.max(1, Number(process.env.JOBS ?? cpus().length - 1));
const work = mkdtempSync(join(tmpdir(), 'compare-'));
const lines = readFileSync(eventsFile, 'utf8').trim().split('\n');
const texts = readdirSync(folder, { recursive: true })
  .filter((f) => f.endsWith('.yml'))
  .sort()
  .map((f) => readFileSync(join(folder, f), 'utf8'));

const run = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 1 << 30 }, (error, stdout, stderr) =>
      error ? reject(new Error(`${command}: ${stderr.slice(-2000) || error.message}`)) : resolve({ stdout, stderr })
    );
  });
const file = (name, content) => {
  const path = join(work, name);
  writeFileSync(path, content);
  return path;
};
const found = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

const sigmaCli = (events, output) =>
  run('sigma', ['match', '--ignore-logsource', '--skip-unsupported', '-F', 'jsonl', '-o', output, '-e', events, folder]);
const rsigma = (events, output) =>
  run('rsigma', ['engine', 'eval', '-r', folder, '--include-event', '--no-stats', '-e', `@${events}`, '-o', output]);

async function agree() {
  // Python is slow to start and to run: its events are split among processes.
  const size = Math.ceil(lines.length / jobs);
  const parts = Array.from({ length: jobs }, (_, i) => lines.slice(i * size, (i + 1) * size)).filter((p) => p.length > 0);
  const python = Promise.all(
    parts.map(async (part, i) => {
      const output = join(work, `python-${i}`);
      const { stderr } = await sigmaCli(file(`part-${i}.jsonl`, part.join('\n') + '\n'), output);
      return { stderr, pairs: found(output).map((m) => `${m.rule.id} ${m.events[0].data._row}`) };
    })
  );
  const rust = rsigma(eventsFile, join(work, 'rust')).then(({ stderr }) => ({
    stderr,
    pairs: found(join(work, 'rust')).map((m) => `${m.rule_id} ${m.event._row}`),
  }));
  const set = loadRules(texts);
  const mine = lines.flatMap((line) => {
    const event = JSON.parse(line);
    return set.match(event).map((m) => `${m.rule.id} ${event._row}`);
  });
  const others = { 'sigma-cli': (await python).flatMap((p) => p.pairs), rsigma: (await rust).pairs };
  const said = new Set([...(await python).map((p) => p.stderr), (await rust).stderr].join('\n').split('\n'));
  /** Rules another engine says it leaves out. */
  const skipped = new Set();
  for (const line of said) {
    const title = /Skipped rule '(.*?)':/.exec(line)?.[1];
    if (title) skipped.add(title);
    if (title) console.log(line);
  }

  /** sigma-cli searches keywords in the text of the whole line, names of the fields and escapes included. */
  const isKeywords = (part) => Array.isArray(part) ? part.some((v) => v === null || typeof v !== 'object') : Object.keys(part ?? {}).some((k) => k.startsWith('|'));
  const keywordRules = new Set(set.rules.filter((r) => Object.entries(r.detection).some(([n, p]) => n !== 'condition' && isKeywords(p))).map((r) => r.id));
  const titles = new Map(set.rules.map((r) => [r.id, r.title]));
  const missing = new Map(set.problems.map((p) => [p.ruleId, p.message]));
  console.log(`rules ${texts.length}, evaluated here ${set.rules.length}, events ${lines.length}`);
  const why = Map.groupBy(set.problems, (p) => p.code);
  for (const [code, list] of why) console.log(`  not evaluated here, ${code}: ${list.length}, such as "${list[0].ruleTitle}"`);
  const own = new Set(mine);
  for (const [name, pairs] of Object.entries(others)) {
    const theirs = new Set(pairs);
    const differences = [
      ...[...own].filter((p) => !theirs.has(p)).map((p) => ['only here', p]),
      ...[...theirs].filter((p) => !own.has(p)).map((p) => [`only ${name}`, p]),
    ];
    const left = differences.filter(([, p]) => missing.has(p.split(' ')[0]));
    const compared = differences.filter(([side, p]) => !missing.has(p.split(' ')[0]) && !(side === 'only here' && skipped.has(titles.get(p.split(' ')[0]))));
    const words = name === 'sigma-cli' ? compared.filter(([, p]) => keywordRules.has(p.split(' ')[0])) : [];
    const real = compared.filter((d) => !words.includes(d));
    console.log(
      `${name}: ${theirs.size} matches, here ${own.size}, different ${real.length}` +
        `, in keyword rules ${words.length}, of rules not evaluated here ${left.length}`
    );
    const byRule = Map.groupBy(real, ([side, p]) => `${side}: ${titles.get(p.split(' ')[0]) ?? p}`);
    for (const [what, list] of [...byRule].slice(0, 40)) {
      const row = list[0][1].split(' ')[1];
      console.log(`  ${what} (${list.length}) ${lines[Number(row.slice(1))].slice(0, 260)}`);
    }
  }
}

/** Microseconds for one event on one core, loading left out. Run it with one processor. */
async function speed() {
  const empty = file('empty.jsonl', '{"_row":"#0"}\n');
  const timed = async (engine, count, rounds) => {
    const many = Array.from({ length: count }, (_, i) => lines[(i * 7) % lines.length]);
    const events = file(`many-${count}.jsonl`, many.join('\n') + '\n');
    const clock = async (path) => {
      const started = performance.now();
      await engine(path, join(work, 'out'));
      return performance.now() - started;
    };
    const costs = [];
    const loads = [];
    for (let i = 0; i < rounds; i++) {
      const load = await clock(empty);
      loads.push(load);
      costs.push(((await clock(events)) - load) / count);
    }
    const middle = (list) => list.sort((a, b) => a - b)[Math.floor(list.length / 2)];
    return { 'start ms': Math.round(middle(loads)), 'events/s': Math.round(1000 / middle(costs)) };
  };
  const here = (path, output) => run('node', [new URL('./here.mjs', import.meta.url).pathname, folder, path, output]);
  console.log('here', await timed(here, 60_000, 3));
  console.log('rsigma', await timed(rsigma, 60_000, 3));
  console.log('sigma-cli', await timed(sigmaCli, Number(process.env.PYTHON_EVENTS ?? 300), 1));
}

await (mode === 'speed' ? speed() : agree());
