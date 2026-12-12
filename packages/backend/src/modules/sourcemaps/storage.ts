/**
 * Source Map Storage Abstraction
 *
 * Interface + filesystem implementation for storing source map files.
 * The abstraction allows adding S3/GCS implementations later.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export interface SourceMapEntry {
  release: string;
  fileName: string;
  size: number;
  uploadedAt: Date;
}

export interface SourceMapStorage {
  store(projectId: string, release: string, fileName: string, content: Buffer): Promise<string>;
  retrieve(projectId: string, release: string, fileName: string): Promise<Buffer | null>;
  delete(projectId: string, release: string, fileName?: string): Promise<void>;
}

export class InvalidStoragePathError extends Error {
  constructor(what: string) {
    super(`Invalid ${what}: not usable as a storage path segment`);
    this.name = 'InvalidStoragePathError';
  }
}

/**
 * Reduce a caller-supplied value to a single path segment. Throws when what
 * is left is empty or a dot segment ('.' / '..'), which would escape or
 * collapse the directory it is joined onto.
 */
function safePathSegment(value: string, what: string): string {
  const segment = path.basename(value);
  if (!segment || segment === '.' || segment === '..' || segment.includes('\0')) {
    throw new InvalidStoragePathError(what);
  }
  return segment;
}

/**
 * True when a release name can be accepted on upload.
 *
 * A release may contain path separators (`frontend/1.2.3`): the database keeps
 * it as sent, and on disk it is normalized to its last path segment (`1.2.3`),
 * the same way maps uploaded by earlier versions were stored. Two releases of
 * one project that share the last segment therefore share a directory.
 *
 * What is refused is a release whose last segment is empty or a dot segment
 * (`../`, `..`, `a/..`, `.`), because that would point at a parent directory.
 */
export function isValidReleaseName(release: string): boolean {
  if (release.length === 0 || release.length > 255) return false;
  try {
    safePathSegment(release, 'release');
    return true;
  } catch {
    return false;
  }
}

export class FilesystemStorage implements SourceMapStorage {
  constructor(private basePath: string) {}

  private getDir(projectId: string, release: string): string {
    // basename alone is not enough: basename('../') is '..', which would
    // resolve back to the project dir's parent (the storage base).
    const safeProject = safePathSegment(projectId, 'project id');
    const safeRelease = safePathSegment(release, 'release');
    const dir = path.join(this.basePath, safeProject, safeRelease);

    // Belt and braces: the result must sit strictly below the project dir.
    const projectDir = path.resolve(this.basePath, safeProject);
    if (!path.resolve(dir).startsWith(projectDir + path.sep)) {
      throw new InvalidStoragePathError('release');
    }
    return dir;
  }

  private getFilePath(projectId: string, release: string, fileName: string): string {
    // Sanitize: only use basename to prevent path traversal
    const safeName = safePathSegment(fileName, 'file name');
    return path.join(this.getDir(projectId, release), safeName);
  }

  async store(projectId: string, release: string, fileName: string, content: Buffer): Promise<string> {
    const filePath = this.getFilePath(projectId, release, fileName);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content);
    return filePath;
  }

  async retrieve(projectId: string, release: string, fileName: string): Promise<Buffer | null> {
    try {
      const filePath = this.getFilePath(projectId, release, fileName);
      return await fs.readFile(filePath);
    } catch {
      return null;
    }
  }

  async delete(projectId: string, release: string, fileName?: string): Promise<void> {
    if (fileName) {
      const filePath = this.getFilePath(projectId, release, fileName);
      try {
        await fs.unlink(filePath);
      } catch {
        // File already gone - fine
      }
    } else {
      // Delete entire release directory
      const dir = this.getDir(projectId, release);
      try {
        await fs.rm(dir, { recursive: true, force: true });
      } catch {
        // Directory already gone - fine
      }
    }
  }
}

/**
 * Create storage instance from environment config.
 * Falls back to a platform-appropriate default path.
 */
export function createStorage(): SourceMapStorage {
  const storagePath = process.env.SOURCEMAP_STORAGE_PATH
    || path.join(os.homedir(), '.logtide', 'sourcemaps');

  return new FilesystemStorage(storagePath);
}
