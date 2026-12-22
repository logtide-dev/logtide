import { describe, expect, it } from 'vitest';
import { normalizeMessage, renderParts } from './normalize.js';

const template = (message: string) => {
  const line = normalizeMessage(message);
  return line.words.map((w, i) => line.seps[i] + renderParts(w)).join('') + line.seps[line.words.length];
};

describe('normalizeMessage', () => {
  it.each([
    ['GET /api/users/42 200 12ms', 'GET /api/users/<num> <num> <num>ms'],
    ['Connection to 10.0.3.17:5432 timed out after 3000ms', 'Connection to <ip>:<num> timed out after <num>ms'],
    ['peer fe80::1ff:fe23:4567:890a closed', 'peer <ip> closed'],
    ['user mario.rossi+test@example.co.uk logged in', 'user <email> logged in'],
    ['job 550e8400-e29b-41d4-a716-446655440000 done', 'job <uuid> done'],
    ['2026-01-31T10:00:00.123Z started', '<date> started'],
    ['2026-01-31 10:00:00,123 1234 INFO prod odoo.addons.base: ok', '<date> <num> INFO prod odoo.addons.base: ok'],
    ['1.2.3.4 - - [10/Oct/2000:13:55:36 -0700] "GET / HTTP/1.1" 200 2326', '<ip> - - [<date>] "GET / HTTP/<num>" <num> <num>'],
    ['commit 9f86d081884c7d65 at 0xDEADBEEF', 'commit <hex> at <hex>'],
    ['Payment ord_8f3kd92xq rejected', 'Payment <id> rejected'],
    ['pod web-12 on v1 took 1.5s', 'pod web-<num> on v1 took <num>s'],
    ['{"user":"ann","ms":12}', '{"user":"ann","ms":<num>}'],
    ['用户 123 登录失败', '用户 <num> 登录失败'],
    ['Пользователь 7 вошёл', 'Пользователь <num> вошёл'],
    ['a  double   space', 'a  double   space'],
    ['std::vector failed', 'std::vector failed'],
  ])('%s', (message, expected) => {
    expect(template(message)).toBe(expected);
  });

  it('keeps the first line of the first 1,000 characters and says when that is not the whole message', () => {
    expect(normalizeMessage('boom\n\tat a.b(C.java:1)')).toMatchObject({ line: 'boom', complete: false });
    expect(normalizeMessage('boom\r\n')).toMatchObject({ line: 'boom', complete: false });
    expect(normalizeMessage('boom')).toMatchObject({ line: 'boom', complete: true });
    const long = normalizeMessage('x '.repeat(4000));
    expect(long.line).toHaveLength(1000);
    expect(long.complete).toBe(false);
    expect(long.words.length).toBeLessThanOrEqual(100);
  });

  it('stays fast on hostile lines', () => {
    const lines = ['a'.repeat(1000), '1'.repeat(1000), 'a1'.repeat(500), 'a.'.repeat(500), 'a@a.'.repeat(250), ':'.repeat(1000), '1.'.repeat(500)];
    const started = performance.now();
    for (let i = 0; i < 200; i++) for (const line of lines) normalizeMessage(line);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
