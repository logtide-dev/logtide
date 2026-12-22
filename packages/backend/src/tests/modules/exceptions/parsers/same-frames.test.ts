import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FingerprintService, withoutTail } from '../../../../modules/exceptions/fingerprint-service.js';
import { ParserFactory } from '../../../../modules/exceptions/parsers/parser-factory.js';
import { ParserFactory as OldFactory } from '../../../fixtures/exception-parsers-old/parser-factory.js';
import type { ExceptionLanguage } from '../../../../modules/exceptions/types.js';

// Error groups are made from the frames: a trace that gives another frame than
// before would start its group anew. The parsers of 1.9 are kept as a fixture.

const LANGUAGES = OldFactory.getSupportedLanguages() as ExceptionLanguage[];

function expectSame(message: string): number {
  const label = JSON.stringify(message.slice(0, 600));
  for (const language of LANGUAGES) {
    const [old, now] = [OldFactory.getParser(language)!, ParserFactory.getParser(language)!];
    expect(now.canParse(message), `${language} ${label}`).toBe(old.canParse(message));
    expect(now.parse(message), `${language} ${label}`).toEqual(old.parse(message));
  }
  const [old, now] = [OldFactory.parse(message), ParserFactory.parse(message)];
  if (old && now) expect(FingerprintService.generate(now), label).toBe(FingerprintService.generate(old));
  return now?.frames.length ?? 0;
}

let seed = 3;
const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
const pick = <T>(items: readonly T[]): T => items[next(items.length)];
const some = <T>(max: number, make: () => T): T[] => Array.from({ length: 1 + next(max) }, make);

const PATHS = [
  '/app/src/index', '/home/ann/my project (copy)/src/a b', 'C:\\Users\\Ann Lee\\app\\index', 'C:/Program Files (x86)/App/main', 'node:internal/process/task_queues',
  'https://shop.example.com/_next/static/chunks/main-3f9a1c2b4d5e', 'webpack://shop/./src/pages/cart.tsx?a1b2', 'webpack-internal:///(rsc)/./app/page',
  'file:///srv/app/server.mjs', '../lib/util', '/app/node_modules/express/lib/router', '/srv/è/ünï', 'app:///bundle', '/vendor/laravel/framework/src', '(unknown)', '/a:12:3/b',
];
const MESSAGES = ['boom', "Cannot read properties of undefined (reading 'id')", 'a: b in /x/y.php:12', 'line one\nline two in three', '', ' ', 'x  in  y', 'at the end (1:2)'];
const n = () => 1 + next(2_000);
const minified = () => `${pick(PATHS)}.min.js?v=${'abc123/'.repeat(next(400))}`;

const JS_NAMES = [
  'handle', 'Object.<anonymous>', 'async Promise.all (index 0)', 'async handle', 'new Foo', 'Array.map (<anonymous>)', 'Foo.bar [as baz]', 'Module../src/a.js', 'e.<computed> [as t]',
  'eval (eval at run (/app/x.js:1:2), <anonymous>)', '  spaced  name ', 'r', '',
];
const jsFrame = () =>
  pick([
    () => `    at ${pick(JS_NAMES)} (${pick([...PATHS, minified()])}${pick(['.js', '.ts', ''])}:${n()}:${n()})`,
    () => `    at ${pick(PATHS)}.js:${n()}:${n()}`,
    () => `    at async ${pick(PATHS)}.js:${n()}:${n()}`,
    () => `    at eval (eval at ${pick(JS_NAMES)} (${pick(PATHS)}:${n()}:${n()}), <anonymous>:${n()}:${n()})`,
    () => `    at <anonymous>`,
    () => `    at ${pick(JS_NAMES)} (<anonymous>)`,
    () => `    at ${pick(JS_NAMES)} (native)`,
    () => `\tat  ${pick(JS_NAMES)}   (${pick(PATHS)}:${n()}:${n()})${pick(['', ' ', '\r', ' {'])}`,
    () => `at (${pick(PATHS)}:${n()}:${n()})`,
    () => `at   (${pick(PATHS)}:${n()}:${n()})`,
    () => `${pick(['  ', ''])}at   :${n()}:${n()}`,
    () => `  [cause]: Error: inner`,
    () => `handle@${pick(PATHS)}.js:${n()}:${n()}`,
  ])();
const GENERATED: Record<string, () => string> = {
  nodejs: () => `${pick(['TypeError', 'Error', 'MyCustomException', 'AxiosError'])}: ${pick(MESSAGES)}\n${some(8, jsFrame).join('\n')}`,
  python: () =>
    `Traceback (most recent call last):\n${some(6, () =>
      pick([
        () => `  File "${pick(PATHS)}.py", line ${n()}, in ${pick(['handle', '<module>', '<lambda>', '<listcomp>', 'a", line 3, in b'])}\n    do(x, "y")`,
        () => `  File "${pick(PATHS)}.py", line ${n()}`,
        () => `  File "<string>", line 1, in <module>${pick(['', '\r'])}`,
        () => '    ^^^^^^',
        () => '\nDuring handling of the above exception, another exception occurred:\n\nTraceback (most recent call last):',
      ])()
    ).join('\n')}\n${pick(['ValueError', 'KeyError', 'DeprecationWarning', 'app.Custom'])}: ${pick(MESSAGES)}`,
  java: () =>
    `${pick(['java.lang.IllegalStateException', 'com.example.shop.OrderError', 'org.x.Throwable'])}${pick([': ', ':', ''])}${pick(MESSAGES)}\n${some(8, () =>
      pick([
        () => `\tat com.example.shop.${pick(['Order', 'Order$Inner', 'Order$$Lambda$14'])}.${pick(['run', '<init>', 'lambda$run$0', 'access$000'])}(${pick(['Order.java', 'Order.kt', 'My File (1).java'])}:${n()})`,
        () => `\tat com.example.Native.call(${pick(['Native Method', 'Unknown Source', '<generated>'])})`,
        () => `\tat java.base/java.lang.Thread.run(Thread.java:${n()})`,
        () => `\tat com.example.A.b(A.java:${n()}) ~[app.jar:1.0]`,
        () => `\t... ${n()} more`,
        () => 'Caused by: java.io.IOException: inner',
        () => '\tSuppressed: java.io.IOException: inner',
      ])()
    ).join('\n')}`,
  go: () =>
    `${pick(['panic: ', 'runtime error: ', 'panic:'])}${pick(MESSAGES)}\n\ngoroutine ${n()} [${pick(['running', 'chan receive, 2 minutes'])}]:\n${some(8, () =>
      pick([
        () => `main.handle(${pick(['0x1, 0x2', '...', ''])})\n\t${pick(PATHS)}.go:${n()} +0x${n().toString(16)}`,
        () => `github.com/x/y/pkg.Run.func1()\n\t${pick(PATHS)}.go:${n()}${pick(['', ' ', '\r', ' +0x1b'])}`,
        () => `main.(*Server).Run(0xc000)\n\t/srv/my app/a.go/b.go:${n()} +0x1`,
        () => `created by main.main\n\t  .go:${n()} +0x1`,
        () => 'exit status 2',
      ])()
    ).join('\n')}`,
  php: () =>
    `${pick(['Fatal error:', 'Uncaught ', ''])}${pick(['RuntimeException', 'App\\Errors\\OrderException', 'TypeError'])}: ${pick(MESSAGES)}${pick([' in /app/a.php:12', '   in   /app/a b.php', ''])}\nStack trace:\n${some(8, () =>
      pick([
        () => `#${n()} ${pick(PATHS)}.php(${n()}): ${pick(['App\\Order->run()', 'Order::make(1, \'a(b)\', Array)', '{closure}(Object(App\\A))', 'include()', 'require_once(\'/app/a (1).php\')', 'f', '(x)', '((', 'a(b) c', 'A->b(C->d())'])}`,
        () => `#${n()} [internal function]: App\\Order->run()`,
        () => `#${n()} /app/a (1)(2).php(${n()}): f(3): g()`,
        () => `#${n()}   (12): f()`,
        () => `#${n()} /app/a.php(1):  ${pick(['', ' ', 'x\r'])}`,
        () => `#${n()} {main}`,
      ])()
    ).join('\n')}`,
};

describe('the frames of a trace', () => {
  it('are the same for every text in the tests', () => {
    const folder = join(__dirname, '..');
    const files = readdirSync(folder, { recursive: true }).map(String).filter((file) => file.endsWith('.test.ts'));
    let withFrames = 0;
    for (const file of files) {
      const source = readFileSync(join(folder, file), 'utf8').replace(/\r\n/g, '\n');
      for (const [, text] of source.matchAll(/`((?:[^`\\]|\\[^])*)`/g)) {
        const written = text.replace(/\\([\\`$])/g, '$1').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
        if (expectSame(written) > 0) withFrames++;
        expectSame(written.replace(/\n/g, '\r\n'));
      }
    }
    expect(withFrames).toBeGreaterThan(40);
  });

  it.each(Object.keys(GENERATED))('are the same for generated traces: %s', (language) => {
    let withFrames = 0;
    for (let round = 0; round < 1_500; round++) if (expectSame(GENERATED[language]()) > 0) withFrames++;
    expect(withFrames).toBeGreaterThan(400);
  });

  it('are the same for lines put together at random', () => {
    const pieces = [
      ' ', ' ', '  ', '\t', '(', ')', ')', ':', ':1', ':2:3', ':4:5)', ' (', '(6): ', '(7):', 'at ', 'at', '#1 ', '#', 'File "', '", line 8', ', in ', 'x', '.go', '.', '\r', '\u2028',
      ' in ', 'a.b', '->', '::', 'Error: ', '+0x1f', '<', '"', '\u00a0',
    ];
    const heads = [
      'Error: x\nat a\n', 'Traceback (most recent call last):\nXError: x\n', 'java.x.Error: x\n at a\n', 'panic: x\ngoroutine 1 [running]:\nmain.f()\n',
      'AppError: x\nStack trace:\n', '', 'Traceback (most recent call last):', 'AppError: ',
    ];
    for (let round = 0; round < 60_000; round++) {
      const line = Array.from({ length: 1 + next(9) }, () => pick(pieces)).join('');
      expectSame(pick(heads) + pick(['', '  at ', '\t', '#2 ', '  File "']) + line + pick(['', '', '\n', '\nStack trace:\n', ' in y']));
    }
  }, 60_000);

  it('are read from a long minified frame too', () => {
    const file = `https://cdn.example.com/app.js?${'k=v&'.repeat(5_000)}`;
    const frames = ParserFactory.parse(`Error: x\n    at t (${file}:1:234567)\n    at ${file}:1:99`)!.frames;
    expect(frames.map((f) => [f.functionName, f.filePath, f.lineNumber, f.columnNumber])).toEqual([['t', file, 1, 234567], [undefined, file, 1, 99]]);
  });
});

describe('time', () => {
  it('is in proportion to the text', () => {
    const size = 200_000;
    const fill = (piece: string) => piece.repeat(Math.ceil(size / piece.length)).slice(0, size);
    const pieces = [' ', '\n', '\r', '(', ')', ' (', ' (a:1', ':1', ':1:1)', '(1): ', '(1): (', 'a.', '.go:1 ', '.go', '", line 1, in ', ' in ', '#1 ', ' at ', 'at\n', 'Error', 'Error: ', '1', '\u2028', '  x', '?', '[', '{'];
    const heads = [
      'Error: x\n  at a', 'Error: x\n  at ', 'AbError: x\nStack trace:\n#1 ', 'AbError: x\nStack trace:\n#1 a(1): ', 'AbError: x', 'AbError:', 'java.a.Error: x\n at a.b(', 'java.a.Error: x\n at ', 'java.',
      'panic: x\ngoroutine 1 [running]:\n', 'panic: x\ngoroutine 1 [running]:\nf()\n ', 'goroutine 1 [', 'Traceback (most recent call last):\nXError: x\n  File "a', 'Traceback (most recent call last):\nXError: x\n  File "a", line 1, in ', '',
    ];
    for (const head of heads) {
      for (const piece of pieces) {
        for (const tail of ['', 'x', '\r', '!\u2028)']) {
          const text = head + fill(piece) + tail;
          const started = performance.now();
          ParserFactory.parse(text);
          expect(performance.now() - started, JSON.stringify([head, piece, tail])).toBeLessThan(400);
        }
      }
    }
  }, 60_000);

  it('is also for what is made of the frames', () => {
    for (const piece of ['?', '#', '[', '{', "'", '"', '\n', '/', 'a-', 'a.', '\\', ' ']) {
      const text = `${piece.repeat(200_000)}\n`;
      const frame = { frameIndex: 0, filePath: text, functionName: 'f', isAppCode: true };
      const started = performance.now();
      FingerprintService.generateFromFrames('E', [frame], 'nodejs');
      FingerprintService.normalizeMessage(text);
      withoutTail(text, /\?/);
      expect(performance.now() - started, JSON.stringify(piece)).toBeLessThan(400);
    }
  });
});

describe('what is made of the frames', () => {
  it('is what the plain expressions gave', () => {
    const pieces = ['?', '#', '[', ']', '{', '}', "'", '"', 'a', '1', '\n', '\r', '/', '.js', ' '];
    for (let round = 0; round < 30_000; round++) {
      const text = Array.from({ length: next(12) }, () => pick(pieces)).join('');
      expect(withoutTail(text, /[?#]/), JSON.stringify(text)).toBe(text.replace(/[?#].*$/, ''));
      expect(withoutTail(text, /\?/), JSON.stringify(text)).toBe(text.replace(/\?.*$/, ''));
      expect(FingerprintService.normalizeMessage(text), JSON.stringify(text)).toBe(
        text
          .replace(/\d+/g, 'N')
          .replace(/0x[0-9a-f]+/gi, '0xHEX')
          .replace(/'[^']*'/g, "'STRING'")
          .replace(/"[^"]*"/g, '"STRING"')
          .replace(/\[[^\]]*\]/g, '[ARRAY]')
          .replace(/\{[^}]*\}/g, '{OBJECT}')
          .trim()
      );
    }
  });
});
