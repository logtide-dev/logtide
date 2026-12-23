/**
 * Node.js Stack Trace Parser
 *
 * Parses V8 JavaScript stack traces in the format:
 * Error: message
 *   at functionName (file.js:line:column)
 *   at file.js:line:column
 */

import { BaseExceptionParser } from './base-parser.js';
import type { ExceptionLanguage, ParsedException, StackFrame } from '../types.js';

export class NodeJSExceptionParser extends BaseExceptionParser {
  readonly language: ExceptionLanguage = 'nodejs';

  private readonly EXCEPTION_PATTERN = /^([A-Z][a-zA-Z]*(?:Error|Exception)|Error|Exception):\s*(.+?)$/m;

  // The expressions below take time in proportion to the line: white space is
  // read from where it starts only, and the position at the end of a frame first.
  private readonly HAS_FRAME = /^[^\S\n\r\u2028\u2029]*at\s/m;

  private readonly POSITION_IN_PARENS = /:(\d+):(\d+)\)$/;

  /** `at name (file`, what comes before the position. */
  private readonly NAME_AND_FILE = /^\s*at\s+(\S.*?)(?<!\s)\s+\((.+)$/;

  /** The same with only white space for a name. */
  private readonly NO_NAME_AND_FILE = /^\s*at\s+(.)\s\((.+)$/;

  private readonly STACK_FRAME_WITHOUT_PARENS = /^\s*at\s+(\S.*|.):(\d+):(\d+)$/;

  private readonly ANONYMOUS_FRAME = /^\s*at\s+<anonymous>$/;

  canParse(message: string): boolean {
    if (!message) return false;
    const hasException = this.EXCEPTION_PATTERN.test(message);
    const hasStackFrame = this.HAS_FRAME.test(message);
    return hasException && hasStackFrame;
  }

  parse(message: string): ParsedException | null {
    if (!this.canParse(message)) return null;

    const exceptionMatch = message.match(this.EXCEPTION_PATTERN);
    if (!exceptionMatch) return null;

    const [, exceptionType, exceptionMessage] = exceptionMatch;
    const lines = message.split('\n');
    const frames: StackFrame[] = [];

    let frameIndex = 0;
    for (const line of lines) {
      const frame = this.parseFrame(line, frameIndex);
      if (frame) {
        frames.push(frame);
        frameIndex++;
      }
    }

    if (frames.length === 0) return null;

    return {
      exceptionType,
      exceptionMessage,
      language: this.language,
      rawStackTrace: message,
      frames,
    };
  }

  private parseFrame(line: string, frameIndex: number): StackFrame | null {
    if (this.isBroken(line)) return null;
    const position = this.POSITION_IN_PARENS.exec(line);
    const named = position && line.slice(0, position.index);
    const parts = named && (this.NAME_AND_FILE.exec(named) ?? this.NO_NAME_AND_FILE.exec(named));
    if (parts) {
      const [, functionName, filePath] = parts;
      const [, lineNum, colNum] = position;
      return {
        frameIndex,
        filePath: filePath.trim(),
        functionName: this.cleanFunctionName(functionName),
        lineNumber: parseInt(lineNum, 10),
        columnNumber: parseInt(colNum, 10),
        isAppCode: !this.isLibraryPath(filePath),
      };
    }

    const match = line.match(this.STACK_FRAME_WITHOUT_PARENS);
    if (match) {
      const [, filePath, lineNum, colNum] = match;
      return {
        frameIndex,
        filePath: filePath.trim(),
        functionName: undefined,
        lineNumber: parseInt(lineNum, 10),
        columnNumber: parseInt(colNum, 10),
        isAppCode: !this.isLibraryPath(filePath),
      };
    }

    if (this.ANONYMOUS_FRAME.test(line)) {
      return {
        frameIndex,
        filePath: '<anonymous>',
        functionName: '<anonymous>',
        lineNumber: undefined,
        columnNumber: undefined,
        isAppCode: true,
      };
    }

    return null;
  }
}
