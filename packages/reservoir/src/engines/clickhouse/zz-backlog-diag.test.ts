// Temporary probe, not to be kept: what a burst of new connections meets.
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { createClient } from '@clickhouse/client';
import { describe, it } from 'vitest';

const counters = (): Record<string, number> => {
  const lines = readFileSync('/proc/net/netstat', 'utf8').split('\n').filter((l) => l.startsWith('TcpExt:'));
  const [names, values] = lines.map((l) => l.split(' ').slice(1));
  const all = Object.fromEntries(names.map((n, i) => [n, Number(values[i])]));
  return { overflows: all.ListenOverflows, drops: all.ListenDrops };
};

const one = () =>
  new Promise<number>((resolve) => {
    const started = Date.now();
    const req = http.get({ host: 'localhost', port: 18123, path: '/?query=SELECT%201', agent: false, timeout: 40_000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(Date.now() - started));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(-1));
  });

describe('PR01 diag', () => {
  it('PR01 bursts of new connections', { timeout: 500_000 }, async () => {
    const client = createClient({ url: 'http://localhost:18123', username: 'default', password: '' });
    const setting = await client.query({ query: "SELECT name, value FROM system.server_settings WHERE name LIKE '%backlog%' OR name = 'max_connections'", format: 'JSONEachRow' });
    const out: string[] = [`settings ${JSON.stringify(await setting.json())}`];
    out.push(`somaxconn ${readFileSync('/proc/sys/net/core/somaxconn', 'utf8').trim()}`);
    for (const size of [50, 100, 500, 1000]) {
      for (let round = 0; round < 3; round++) {
        const before = counters();
        const times = await Promise.all(Array.from({ length: size }, one));
        const after = counters();
        const over = (ms: number) => times.filter((t) => t > ms).length;
        out.push(
          `burst ${size} round ${round}: max ${Math.max(...times)} ms, >1s ${over(900)}, >7s ${over(6900)}, >25s ${over(25_000)}, failed ${times.filter((t) => t < 0).length}, listen overflows +${after.overflows - before.overflows}, drops +${after.drops - before.drops}`
        );
      }
    }
    await client.close();
    // The run prints failures only.
    throw new Error(`PROBE ${out.join(' | ')}`);
  });
});
