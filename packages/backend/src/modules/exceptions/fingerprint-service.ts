/**
 * Fingerprint Service
 *
 * Generates SHA-256 fingerprints for error grouping.
 * Fingerprints are based on:
 * - Exception type
 * - Normalized stack trace (app-code frames only, file paths + function names)
 *
 * Frames prefer the source-mapped original file/function. For plain JS frames
 * the file path is stripped of build noise (origin, query, hash fragment and
 * bundle content hashes) so two builds, or browser vs server, group together.
 */

import crypto from 'crypto';
import type { ParsedException, StackFrame } from './types.js';
import { ParserFactory } from './parsers/parser-factory.js';

const JS_BUNDLE_EXT = new Set(['js', 'mjs', 'cjs']);
const HASH_PLACEHOLDER = '[hash]';

/** The last line of `path` cut where `mark` first stands in it, like `.replace(/<mark>.*$/, '')`. */
export function withoutTail(path: string, mark: RegExp): string {
  const lineStart = path.length - path.split(/[\n\r\u2028\u2029]/).pop()!.length;
  const at = path.slice(lineStart).search(mark);
  return at === -1 ? path : path.slice(0, lineStart + at);
}

const hasDigit = (s: string) => /\d/.test(s);
const hasLetter = (s: string) => /[a-z]/i.test(s);

/**
 * Replace content hashes in a bundle file name (basename only) with a
 * placeholder. Conservative: a hash must be hex with both digits and letters,
 * or a vite/rollup style 8 char base64url token with upper, lower and a digit.
 * Plain names (index.js, utils.js, v2.js, app.module.js) are left alone.
 */
function stripBundleHash(name: string): { name: string; stripped: boolean } {
  const parts = name.split('.');
  if (parts.length < 2 || !JS_BUNDLE_EXT.has(parts[parts.length - 1].toLowerCase())) {
    return { name, stripped: false };
  }
  let stripped = false;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    // whole segment is a hash: app.3f9a1c2b.js, _nuxt/4f3e2d1.js
    if (/^[0-9a-f]{7,40}$/i.test(seg) && hasDigit(seg) && hasLetter(seg)) {
      parts[i] = HASH_PLACEHOLDER;
      stripped = true;
      continue;
    }
    // name-HEX: chunk-ABCD1234.js, index-3f9a1c2b4d5e6f70.js
    const hex = /^(.+)[-_]([0-9a-f]{8,40})$/i.exec(seg);
    if (hex && hasDigit(hex[2]) && hasLetter(hex[2])) {
      parts[i] = `${hex[1]}-${HASH_PLACEHOLDER}`;
      stripped = true;
      continue;
    }
    // vite / rollup: index-Dk3J9a_x.js
    const b64 = /^(.+)-([A-Za-z0-9_-]{8})$/.exec(seg);
    if (b64 && /[A-Z]/.test(b64[2]) && /[a-z]/.test(b64[2]) && hasDigit(b64[2])) {
      parts[i] = `${b64[1]}-${HASH_PLACEHOLDER}`;
      stripped = true;
    }
  }
  return { name: parts.join('.'), stripped };
}

/**
 * Normalize one frame to the file and function that decide a group.
 * Line and column are never part of the key, so minified frames are already
 * insensitive to them.
 */
function frameParts(frame: StackFrame, language: string): { file: string; func: string } {
  const func = frame.originalFunction || frame.functionName || '<anonymous>';
  const hasOriginal = !!frame.originalFile;
  const raw = frame.originalFile || frame.filePath;

  if (language !== 'nodejs') {
    return { file: FingerprintService.normalizeFilePath(raw), func };
  }

  let p = raw.trim();
  const noOrigin = p.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
  const hadOrigin = noOrigin !== p;
  p = withoutTail(noOrigin, /[?#]/);
  p = FingerprintService.normalizeFilePath(p);
  if (hadOrigin) p = p.replace(/^\/+/, '');

  // Source-mapped originals are real source paths: no hash stripping there.
  if (!hasOriginal) {
    const i = p.lastIndexOf('/');
    const base = stripBundleHash(p.slice(i + 1));
    if (base.stripped) p = p.slice(0, i + 1) + base.name;
  }
  return { file: p, func };
}

export class FingerprintService {
  private static hash(exceptionType: string, normalizedStack: string): string {
    return crypto.createHash('sha256').update(`${exceptionType}:${normalizedStack}`).digest('hex');
  }

  private static normalizeStack(frames: StackFrame[], language: string): string {
    return frames
      .filter((f) => f.isAppCode)
      .slice(0, 10)
      .map((f) => {
        const { file, func } = frameParts(f, language);
        return `${file}:${func}`;
      })
      .join('|');
  }

  /**
   * Generate SHA-256 fingerprint from parsed exception
   * Groups exceptions with same root cause together
   */
  static generate(parsedException: ParsedException): string {
    return this.generateFromFrames(
      parsedException.exceptionType,
      parsedException.frames,
      parsedException.language
    );
  }

  /**
   * Generate fingerprint directly from stack frames
   */
  static generateFromFrames(
    exceptionType: string,
    frames: StackFrame[],
    language: string
  ): string {
    return this.hash(exceptionType, this.normalizeStack(frames, language));
  }

  /**
   * Fingerprint as computed before build-noise normalization (raw path and
   * function from the parser). Only used to find groups created by older
   * versions so new events keep landing in them.
   */
  static generateLegacy(parsedException: ParsedException): string {
    const parser = ParserFactory.getParser(parsedException.language);
    const normalizedStack = parser
      ? parser.normalize(parsedException.frames)
      : this.defaultNormalize(parsedException.frames);
    return this.hash(parsedException.exceptionType, normalizedStack);
  }

  /**
   * The throw site: "file:function" of the first application frame, or null
   * when there is none. Used as the coarse-grouping key's frame component (see
   * migration 055's logtide_merge_key). For JS the file is normalized like the
   * fingerprint, so builds and browser vs server runs agree.
   */
  static topAppFrame(parsedException: ParsedException): string | null {
    const frame = parsedException.frames.find((f) => f.isAppCode);
    if (!frame) return null;
    const { file, func } = frameParts(frame, parsedException.language);
    return `${file}:${func}`;
  }

  /**
   * Top frame as older versions stored it (raw file, source-mapped if known).
   * Matches the merge key of groups created before normalization.
   */
  static legacyTopAppFrame(parsedException: ParsedException): string | null {
    const frame = parsedException.frames.find((f) => f.isAppCode);
    if (!frame) return null;
    const file = frame.originalFile || frame.filePath;
    const func = frame.originalFunction || frame.functionName || '<anonymous>';
    return `${file}:${func}`;
  }

  /**
   * Default normalization when parser is not available (legacy fingerprint)
   */
  private static defaultNormalize(frames: StackFrame[]): string {
    return frames
      .filter((f) => f.isAppCode)
      .slice(0, 10)
      .map((f) => {
        const filePath = f.originalFile || f.filePath;
        const funcName = f.originalFunction || f.functionName || '<anonymous>';
        return `${this.normalizeFilePath(filePath)}:${funcName}`;
      })
      .join('|');
  }

  /**
   * Normalize file path by removing common prefixes
   */
  static normalizeFilePath(filePath: string): string {
    return filePath
      .replace(/^\/app\//, '')
      .replace(/^\/home\/[^/]+\//, '')
      .replace(/^\/var\/www\//, '')
      .replace(/^C:\\[^\\]+\\/, '')
      .replace(/^\/Users\/[^/]+\//, '')
      .replace(/\\/g, '/');
  }

  /**
   * Normalize exception message by removing dynamic values
   * Useful for secondary grouping or display
   */
  static normalizeMessage(message: string): string {
    return message
      .replace(/\d+/g, 'N')
      .replace(/0x[0-9a-f]+/gi, '0xHEX')
      .replace(/'[^']*'/g, "'STRING'")
      .replace(/"[^"]*"/g, '"STRING"')
      // Only up to the last closing bracket: an open one after it has no end to look for.
      .replace(/^[^]*\]/, (text) => text.replace(/\[[^\]]*\]/g, '[ARRAY]'))
      .replace(/^[^]*\}/, (text) => text.replace(/\{[^}]*\}/g, '{OBJECT}'))
      .trim();
  }
}
