import { describe, it, expect } from 'vitest';
import { maskFormTextFields, maskJsonTextFields, type JsonTextValue } from '../../../modules/pii-masking/json-text-fields.js';

const SENSITIVE = new Set(['password', 'token', 'card']);
const redact = (value: JsonTextValue) =>
  value.kind === 'string' ? JSON.stringify(`<${value.text.length}>`) : '"[REDACTED]"';
const redactSensitive = (keyLower: string) => (SENSITIVE.has(keyLower) ? redact : null);

/** The first version of the function: slower, and what the result is held to. */
function reference(text: string): string {
  const re = /"((?:[^"\\]|\\.)*)"\s*:\s*/g;
  const decode = (body: string): string => {
    try {
      return JSON.parse(`"${body}"`);
    } catch {
      return body;
    }
  };
  /** Index past the string that opens at `i`, and whether it closes. */
  const string = (i: number): [number, boolean] => {
    for (let j = i + 1; j < text.length; j++) {
      if (text[j] === '\\') j++;
      else if (text[j] === '"') return [j + 1, true];
    }
    return [text.length, false];
  };
  let out = '';
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = re.lastIndex;
    if (start >= text.length) break;
    if (!SENSITIVE.has(decode(m[1]).toLowerCase())) continue;
    let end = start;
    let value: JsonTextValue;
    if (text[start] === '"') {
      const [past, closed] = string(start);
      end = past;
      value = { kind: 'string', text: decode(text.slice(start + 1, closed ? past - 1 : past)) };
    } else {
      if ('{['.includes(text[start])) {
        let depth = 0;
        while (end < text.length) {
          if (text[end] === '"') {
            end = string(end)[0];
            continue;
          }
          if ('{['.includes(text[end])) depth++;
          else if ('}]'.includes(text[end])) depth--;
          end++;
          if (depth === 0) break;
        }
      } else while (end < text.length && !',}]\r\n\t '.includes(text[end])) end++;
      value = { kind: 'other', text: text.slice(start, end) };
    }
    out += text.slice(last, start) + redact(value);
    last = end;
    re.lastIndex = end;
  }
  return last === 0 ? text : out + text.slice(last);
}

describe('maskJsonTextFields', () => {
  it('masks string values of sensitive fields and keeps the rest of the text', () => {
    const text = '{"user":"ann","password":"hunter2","n":1';
    expect(maskJsonTextFields(text, redactSensitive)).toBe('{"user":"ann","password":"<7>","n":1');
  });

  it('masks a value cut by truncation, up to the end of the text', () => {
    expect(maskJsonTextFields('{"a":1,"token":"eyJhbGciOiJIUz', redactSensitive)).toBe('{"a":1,"token":"<14>"');
  });

  it('masks numbers, literals, objects and arrays whole, also when cut', () => {
    expect(maskJsonTextFields('{"card": 4111111111111111, "x":2}', redactSensitive)).toBe('{"card": "[REDACTED]", "x":2}');
    expect(maskJsonTextFields('{"token":{"a":"}","b":[1,2]},"ok":true}', redactSensitive)).toBe('{"token":"[REDACTED]","ok":true}');
    expect(maskJsonTextFields('{"password":["p1","p2', redactSensitive)).toBe('{"password":"[REDACTED]"');
  });

  it('finds fields at any depth and decodes escaped names', () => {
    const text = '{"data":{"items":[{"pass\\u0077ord":"x","name":"y"}]},"more":"';
    expect(maskJsonTextFields(text, redactSensitive)).toBe('{"data":{"items":[{"pass\\u0077ord":"<1>","name":"y"}]},"more":"');
  });

  it('reads escaped quotes inside values and passes the decoded text', () => {
    const seen: string[] = [];
    const out = maskJsonTextFields('{"password":"a\\"b","x":"c"}', (k) => {
      if (k !== 'password') return null;
      return (v) => {
        seen.push(v.text);
        return '"***"';
      };
    });
    expect(seen).toEqual(['a"b']);
    expect(out).toBe('{"password":"***","x":"c"}');
  });

  it('leaves text without sensitive fields untouched', () => {
    const text = 'plain text "not": a key, {"user": "ann"';
    expect(maskJsonTextFields(text, redactSensitive)).toBe(text);
  });

  it('takes time in proportion to the text', () => {
    const texts = {
      nested: '{"a":'.repeat(200_000),
      lists: '{"a":['.repeat(150_000),
      quotes: '"'.repeat(500_000) + ':' + '\\'.repeat(500_000),
      escapes: '"' + '\\"'.repeat(500_000),
      spaces: '"' + '\\"'.repeat(300_000) + '"' + ' '.repeat(300_000),
      ruled: '"token":{'.repeat(100_000),
    };
    for (const [name, text] of Object.entries(texts)) {
      const started = performance.now();
      maskJsonTextFields(text, redactSensitive);
      expect(performance.now() - started, name).toBeLessThan(1_500);
    }
  });

  it('gives what the first version gave on many texts', () => {
    const pieces = [
      '"', '"', '\\', '\\"', ':', ' ', '\n', ',', '{', '}', '[', ']', '1', 'null', 'x', '\u2028',
      '"password":', '"token" : ', '"user":', '"a\\"b"', '"pass\\u0077ord":', '"card"\n:\t', '{"a":{"token":"b"}}',
    ];
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let changed = 0;
    for (let round = 0; round < 40_000; round++) {
      const text = Array.from({ length: 1 + next(14) }, () => pieces[next(pieces.length)]).join('');
      const expected = reference(text);
      if (expected !== text) changed++;
      expect(maskJsonTextFields(text, redactSensitive), JSON.stringify(text)).toBe(expected);
    }
    expect(changed).toBeGreaterThan(5_000);
  });
});

describe('maskFormTextFields', () => {
  const mask = (keyLower: string) => (SENSITIVE.has(keyLower) ? '[REDACTED]' : null);

  it('masks the values of sensitive pairs in a form-encoded body', () => {
    expect(maskFormTextFields('user=ann&password=hunter2&next=%2F', mask)).toBe('user=ann&password=[REDACTED]&next=%2F');
  });

  it('decodes the names and finds pairs after a question mark or a space', () => {
    expect(maskFormTextFields('GET /cb?TOKEN=abc&x=1 body pass%77ord=z', mask)).toBe('GET /cb?TOKEN=[REDACTED]&x=1 body pass%77ord=[REDACTED]');
  });
});
