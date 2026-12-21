import { describe, it, expect } from 'vitest';
import { maskFormTextFields, maskJsonTextFields, type JsonTextValue } from '../../../modules/pii-masking/json-text-fields.js';

const SENSITIVE = new Set(['password', 'token', 'card']);
const redactSensitive = (keyLower: string, value: JsonTextValue) => {
  if (!SENSITIVE.has(keyLower)) return null;
  return value.kind === 'string' ? JSON.stringify(`<${value.text.length}>`) : '"[REDACTED]"';
};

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
    const out = maskJsonTextFields('{"password":"a\\"b","x":"c"}', (k, v) => {
      if (k === 'password') seen.push(v.text);
      return k === 'password' ? '"***"' : null;
    });
    expect(seen).toEqual(['a"b']);
    expect(out).toBe('{"password":"***","x":"c"}');
  });

  it('leaves text without sensitive fields untouched', () => {
    const text = 'plain text "not": a key, {"user": "ann"';
    expect(maskJsonTextFields(text, redactSensitive)).toBe(text);
  });

  it('stays linear on hostile input', () => {
    const text = '"'.repeat(50_000) + ':' + '\\'.repeat(50_000);
    const started = Date.now();
    maskJsonTextFields(text, redactSensitive);
    expect(Date.now() - started).toBeLessThan(2000);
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
