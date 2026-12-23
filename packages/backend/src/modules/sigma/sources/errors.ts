/**
 * Everything that can go wrong with a source has a code of ours. The text of
 * the git library, of the server and of the network never leaves the thread
 * that read them: it may repeat the credentials.
 */

export const SOURCE_ERRORS = {
  // One text for a name that does not resolve and for a private address: telling them apart would tell which internal names exist.
  NETWORK: 'The server could not be reached. It has to be on the public internet: self-hosted installations can allow their own network with SIGMA_REPOSITORIES_ALLOW_PRIVATE. The next synchronization tries again.',
  REDIRECT: 'The address redirects to another one. Use the final address, which on many servers ends with .git.',
  AUTH: 'The server refused the credentials. Check that the token is still valid and can read the repository.',
  NOT_FOUND: 'The repository was not found. Check the address. For a private repository, add a token that can read it.',
  SERVER_ERROR: 'The server answered with an error. The next synchronization tries again.',
  BRANCH_NOT_FOUND: 'The branch or tag does not exist in the repository.',
  EMPTY_REPOSITORY: 'The repository has no commits yet.',
  COMMIT_NOT_AVAILABLE: 'The server does not offer this commit. It may have been removed when the history was rewritten, or the server only serves the tips of branches.',
  FOLDER_NOT_FOUND: 'The folder does not exist in the repository at this commit.',
  DOWNLOAD_TOO_LARGE: 'The repository is larger than 50 MB. Keep the rules in a repository of their own.',
  REPOSITORY_TOO_LARGE: 'The repository is too large to read. Keep the rules in a repository of their own.',
  NOT_ENOUGH_MEMORY: 'The worker has too little free memory to read a repository of this size. Keep the rules in a smaller repository, or give the worker more memory: 1.5 GB is enough for any repository within the limits.',
  TOO_MANY_FILES: 'The folder holds more than 5,000 rules. Choose a folder with fewer, or connect several.',
  RULES_TOO_LARGE: 'The rules of the folder are too large: more than 16 MB once written out. Choose a folder with fewer, or connect several.',
  TOO_MUCH_FOR_ORGANIZATION: 'With these rules, all the rules of the organization would take more than 32 MB. Delete some of the largest, or choose a smaller folder.',
  TOO_SLOW: 'The server sent the repository too slowly.',
  TIMEOUT: 'The synchronization took longer than 5 minutes.',
  BAD_REPOSITORY: 'The address did not answer with a valid git repository. Check that it is the one used to clone it.',
  TOKEN_UNREADABLE: 'The saved token cannot be read with the current LOGTIDE_ENCRYPTION_KEY. Enter it again.',
  RELEASE_NOT_FOUND: 'This SigmaHQ release does not exist.',
  RELEASE_UNAVAILABLE: 'The SigmaHQ package could not be downloaded. The server may not reach github.com.',
  BAD_PACKAGE: 'The SigmaHQ package could not be read.',
  INTERRUPTED: 'The server stopped during the synchronization. It is tried again at night. If it happens twice in a row it is paused, until someone resumes it.',
  INTERNAL: 'The synchronization failed. The next one tries again.',
} as const;

export type SourceErrorCode = keyof typeof SOURCE_ERRORS;

/** They may go away by themselves: tried again soon, and told only when they last. */
const TRANSIENT: ReadonlySet<SourceErrorCode> = new Set([
  'NETWORK', 'SERVER_ERROR', 'NOT_ENOUGH_MEMORY', 'TOO_SLOW', 'TIMEOUT', 'RELEASE_UNAVAILABLE', 'INTERNAL',
]);

export function isTransient(code: SourceErrorCode): boolean {
  return TRANSIENT.has(code);
}

export class SourceError extends Error {
  constructor(readonly code: SourceErrorCode) {
    super(SOURCE_ERRORS[code]);
    this.name = 'SourceError';
  }
}

export function isSourceErrorCode(value: unknown): value is SourceErrorCode {
  return typeof value === 'string' && Object.hasOwn(SOURCE_ERRORS, value);
}

/** The code of any error; never its text. */
export function codeOf(error: unknown): SourceErrorCode {
  return error instanceof SourceError ? error.code : 'INTERNAL';
}

/** What the API shows for a stored code. */
export function describeSourceError(code: string | null): { code: SourceErrorCode; message: string } | null {
  if (!code) return null;
  const known = isSourceErrorCode(code) ? code : 'INTERNAL';
  return { code: known, message: SOURCE_ERRORS[known] };
}
