/**
 * The environment step of install.sh: a fresh install gets an encryption key,
 * an existing docker/.env never gets one behind the user's back.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const installer = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../install.sh');

let dir: string;
const envFile = () => path.join(dir, 'docker', '.env');

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'logtide-install-'));
  mkdirSync(path.join(dir, 'docker'));
  // The functions only: the script stops being a library at its error trap.
  const script = readFileSync(installer, 'utf8').replace(/\r\n/g, '\n');
  writeFileSync(path.join(dir, 'functions.sh'), script.slice(0, script.indexOf('# Trap errors')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const setupEnv = (answer = '') =>
  execFileSync('bash', ['-c', 'source ./functions.sh && setup_env'], { cwd: dir, input: answer, encoding: 'utf8' });
const keyLine = () => /^LOGTIDE_ENCRYPTION_KEY=(.*)$/m.exec(readFileSync(envFile(), 'utf8'))?.[1];

describe('install.sh encryption key', () => {
  it('generates 32 bytes in base64 on a fresh install', () => {
    setupEnv();
    expect(Buffer.from(keyLine()!, 'base64')).toHaveLength(32);
    expect(keyLine()).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  it('leaves an existing file alone and says the key is missing', () => {
    writeFileSync(envFile(), 'DB_PASSWORD=mine\n');
    const output = setupEnv('n');
    expect(readFileSync(envFile(), 'utf8')).toBe('DB_PASSWORD=mine\n');
    expect(output).toContain('LOGTIDE_ENCRYPTION_KEY');
  });

  it('keeps the key of a file it is asked to overwrite', () => {
    const key = 'k'.repeat(43) + '=';
    writeFileSync(envFile(), `DB_PASSWORD=mine\nLOGTIDE_ENCRYPTION_KEY=${key}\n`);
    setupEnv('y');
    expect(keyLine()).toBe(key);
  });

  it('does not add a key when overwriting a file that had none', () => {
    writeFileSync(envFile(), 'DB_PASSWORD=mine\n');
    const output = setupEnv('y');
    expect(keyLine()).toBe('');
    expect(output).toContain('openssl rand -base64 32');
  });
});
