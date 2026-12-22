import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readFileSync, utimesSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startSignOfLife } from '../../queue/sign-of-life.js';

let dir: string;
let file: string;
let timer: NodeJS.Timeout;
const written = () => readFile(file, 'utf8').catch(() => null);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'alive-'));
  file = path.join(dir, 'logtide-worker-alive');
});
afterEach(async () => {
  clearInterval(timer);
  await rm(dir, { recursive: true, force: true });
});

it('touches the file at the start, then only while the queue works', async () => {
  let works = false;
  timer = startSignOfLife(async () => works, file, 20);
  await vi.waitFor(async () => expect(await written()).toBeTruthy());
  const first = await written();
  await wait(100);
  expect(await written()).toBe(first);
  works = true;
  await vi.waitFor(async () => expect(await written()).not.toBe(first));
});

it('a queue that does not answer is asked once, not again and again', async () => {
  const works = vi.fn(() => new Promise<boolean>(() => {}));
  timer = startSignOfLife(works, file, 20);
  await wait(150);
  expect(works).toHaveBeenCalledTimes(1);
});

it.each(['docker-compose.yml', 'docker-compose.simple.yml', 'docker-compose.build.yml'])('the check of %s: fresh is well, old is not, none cannot tell', async (name) => {
  const compose = readFileSync(path.resolve(import.meta.dirname, '../../../../../docker', name), 'utf8');
  const script = compose.match(/test: \["CMD", "node", "-e", "([^"]*logtide-worker-alive[^"]*)"\]/)![1];
  const healthy = () => {
    try {
      execFileSync(process.execPath, ['-e', script], { env: { ...process.env, NODE_OPTIONS: '', TMPDIR: dir, TEMP: dir, TMP: dir }, stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  expect(healthy()).toBe(true);
  timer = startSignOfLife(async () => false, file, 10_000);
  await vi.waitFor(async () => expect(await written()).toBeTruthy());
  expect(healthy()).toBe(true);
  utimesSync(file, new Date(Date.now() - 300_000), new Date(Date.now() - 300_000));
  expect(healthy()).toBe(false);
});
