import { describe, it, expect } from 'vitest';
import { buildIssueDraft, redact, MAX_BODY, MAX_TITLE } from '../../../modules/integrations/issue-text.js';

const base = {
  type: 'TypeError',
  message: 'cannot read x of undefined',
  firstSeen: new Date('2026-12-01T10:00:00Z'),
  lastSeen: new Date('2026-12-20T10:00:00Z'),
  occurrences: 42,
  services: ['api', 'worker'],
  stack: ['at handler (src/a.ts:1:2)'],
  url: 'https://logs.example.test/dashboard/errors/1',
};

/** The body without what sits inside its fenced blocks. */
const outsideCode = (body: string) => body.replace(/^```\n[\s\S]*?\n```$/gm, '');

describe('issue draft', () => {
  it('has type, message, stack, dates, occurrences, services and link', () => {
    const { title, body } = buildIssueDraft(base);
    expect(title).toBe('TypeError: cannot read x of undefined');
    for (const part of ['TypeError', 'cannot read x', 'at handler (src/a.ts:1:2)', '2026-12-01T10:00:00.000Z', '2026-12-20T10:00:00.000Z', '42', 'api, worker', base.url]) {
      expect(body).toContain(part);
    }
  });

  it('keeps everything that comes from the error inside code blocks', () => {
    const hostile = '@everyone [click](http://evil.test) <img src=x> # title {code} fixes #1';
    const { body } = buildIssueDraft({ ...base, type: hostile, message: hostile, stack: [hostile], services: [hostile] });
    expect(body).toContain('everyone');
    const outside = outsideCode(body);
    for (const piece of ['everyone', 'evil.test', '<img', '{code}', 'fixes']) expect(outside).not.toContain(piece);
  });

  it.each([
    '```\n@everyone\n```',
    'a ```` b\r```\r@everyone',
    '~~~\n``````\n@everyone',
  ])('cannot be broken out of with backticks: %j', (message) => {
    const { body } = buildIssueDraft({ ...base, message, stack: message.split('\n') });
    expect(body.split('\n').filter((l) => l.includes('```'))).toEqual(['```', '```', '```', '```', '```', '```']);
    expect(body).not.toContain('\r');
    expect(outsideCode(body)).not.toContain('everyone');
  });

  it('makes a title that cannot mention anyone and stays readable', () => {
    const { title } = buildIssueDraft({ ...base, type: 'Error', message: `@everyone @org/team \`x\`\nsecond line ${'é😀'.repeat(400)}` });
    expect(title).not.toContain('@');
    expect(title).not.toContain('`');
    expect(title).not.toContain('\n');
    expect(title).not.toContain('second line');
    expect(title.startsWith('Error: ＠everyone ＠org/team')).toBe(true);
    const long = buildIssueDraft({ ...base, message: '😀'.repeat(500) }).title;
    expect(long.length).toBeLessThanOrEqual(MAX_TITLE);
    expect(long.endsWith('...')).toBe(true);
    expect(long.isWellFormed()).toBe(true);
  });

  it('takes at most 30 lines of stack and stays within the body limit', () => {
    const stack = Array.from({ length: 100 }, (_, i) => `frame-${i}`);
    const { body } = buildIssueDraft({ ...base, stack });
    expect(body).toContain('frame-29');
    expect(body).not.toContain('frame-30');
    const huge = buildIssueDraft({ ...base, message: 'm'.repeat(1e6), stack: stack.map(() => 's'.repeat(1e5)), services: Array(1000).fill('s'.repeat(100)) });
    expect(huge.body.length).toBeLessThanOrEqual(MAX_BODY);
  });

  it('takes out addresses, people and credentials', () => {
    const text = [
      'from 203.0.113.7:5432 and 10.0.0.1.',
      'peer [2001:db8::42]:80 ::1 ::ffff:192.0.2.1 fe80::1%eth0',
      'user jane.doe+x@example.com',
      'db postgres://admin:s3cret@db.internal/x',
      'C:\\Users\\jane\\app.js /home/john/app.py /Users/ann/x',
    ].join('\n');
    const out = redact(text);
    for (const gone of ['203.0.113.7', '10.0.0.1', '2001:db8', '::1', '192.0.2.1', 'fe80', 'jane', 's3cret', 'admin', 'john', 'ann/']) {
      expect(out, gone).not.toContain(gone);
    }
    expect(out).toContain('[ip]:5432');
    expect(out).toContain('[email]');
  });

  it('leaves alone what only looks like an address', () => {
    const text = 'at 12:34:56 in Foo::bar, ABC::add, file.js:12:5, version 1.2.3, pkg@1.2.3, @scope/pkg';
    expect(redact(text)).toBe(text);
  });
});

describe('secrets in the proposed text', () => {
  const cases: [string, string, string][] = [
    ['bearer', '401 for Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SECRETSIG', 'SECRETSIG'],
    ['bare bearer', 'sent Bearer abcdefgh12345SECRET', 'SECRET'],
    ['basic', 'Authorization: Basic YWRtaW46c2VjcmV0', 'YWRtaW46c2VjcmV0'],
    ['cookie', 'Cookie: a=b; session=SECRETCOOKIE', 'SECRETCOOKIE'],
    ['query key', 'GET https://api.example.com/v1?api_key=SECRETKEY123 failed', 'SECRETKEY123'],
    ['any query', 'GET https://api.example.com/v1?q=SECRETQUERY#x failed', 'SECRETQUERY'],
    ['relative query', 'GET /users?name=SECRETNAME 500', 'SECRETNAME'],
    ['password=', 'connect failed host=db user=app password=SECRETPW', 'SECRETPW'],
    ['env name', 'DB_PASSWORD: SECRETPW', 'SECRETPW'],
    ['json', 'bad body {"password":"SECRETPW"}', 'SECRETPW'],
    ['json with spaces', 'bad body {"client_secret": "two SECRETPW words"}', 'SECRETPW'],
    ['aws', 'key AKIAIOSFODNN7EXAMPLE denied', 'AKIAIOSFODNN7EXAMPLE'],
    ['encoded email', 'no user alice%40example.com', 'alice'],
    ['idn email', 'no user alice@müller.de', 'alice'],
    ['slash in password', 'postgres://app:pa/SECRETPW@db/x', 'SECRETPW'],
    ['at in password', 'postgres://app:p@SECRETPW@db/x', 'SECRETPW'],
    ['home with a space', 'C:\\Users\\Mario Rossi\\app\\a.js', 'Rossi'],
    ['dashed ip', 'host ip-10-1-2-3.ec2.internal', '10-1-2-3'],
    ['ipv6 without digits', 'from fe80::abcd:cafe and dead::beef', 'dead::beef'],
    ['card', 'card 4111 1111 1111 1111 declined', '4111 1111'],
  ];

  it.each(cases)('%s', (_name, text, secret) => {
    const draft = buildIssueDraft({ ...base, message: text, stack: [text] });
    expect(draft.title).not.toContain(secret);
    expect(draft.body).not.toContain(secret);
  });

  it.each([460, 478, 487, 495, 3970, 3990])('a secret across the cut at %i does not survive', (at) => {
    const pad = 'q '.repeat(at / 2);
    for (const [text, secret] of [
      [`${pad} postgres://admin:SuperSecretPassword1@db.internal/x`, 'SuperSec'],
      [`${pad} alice.rossi@example.com`, 'alice'],
      [`${pad} 203.0.113.77 x`, '203.0'],
      [`${'q'.repeat(at)} password=SuperSecretPassword1`, 'SuperSec'],
    ]) {
      const draft = buildIssueDraft({ ...base, type: text.slice(0, 200), message: text, stack: [text], services: [text] });
      expect(draft.title + draft.body).not.toContain(secret);
    }
  });

  it('shows nothing of a token it had to cut', () => {
    // Redacting shortens the text and could pull its far end into view.
    const long = `${'password=' + 'x'.repeat(5000)} ${'y'.repeat(3000)} alice@exam` + 'z'.repeat(9000);
    expect(buildIssueDraft({ ...base, message: long }).body).not.toContain('alice');
  });

  it('keeps ordinary text readable and is quick on hostile input', () => {
    const plain = "Basic authentication failed: Cannot read property 'token' of undefined at /users/42 (app.js:12:5)";
    expect(redact(plain)).toBe(plain);
    const start = Date.now();
    for (const unit of ['a', 'a@', 'a.', ':', '://', 'password=', 'Bearer ', '?=', '/Users/', '1.', '-']) {
      buildIssueDraft({ ...base, message: unit.repeat(20_000), stack: Array(30).fill(unit.repeat(5_000)) });
    }
    expect(Date.now() - start).toBeLessThan(20_000);
  });
});
