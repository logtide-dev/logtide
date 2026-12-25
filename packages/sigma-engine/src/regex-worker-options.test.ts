import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { expect, it } from 'vitest';

it('runs expressions in a process started with options a worker cannot take', () => {
  const entry = fileURLToPath(new URL('./regex-guard.ts', import.meta.url));
  const { outputFiles } = buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', write: false });
  const code = `${outputFiles[0].text}\nconsole.log(boundedRegexTest('^a+$', '', 'aaa', 1000));`;
  const said = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 15_000 });
  expect(said.trim()).toBe('true');
}, 20_000);
