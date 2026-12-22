/**
 * The release packages of SigmaHQ. One download per instance, kept in the
 * database; organizations are updated from there. Rules are given with their
 * full text, authors and license reference included.
 */

import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { db } from '../../../database/connection.js';
import { safeFetch } from '../../../utils/ssrf-guard.js';
import { codeOf, SourceError } from './errors.js';
import { RELEASE_TAG } from './release-tag.js';
import type { SourceRule, SourceRules } from './rule-files.js';
import { readSource } from './run-worker.js';

const API = 'https://api.github.com/repos/SigmaHQ/sigma/releases';
const ASSET = 'sigma_all_rules.zip';
const ASSET_PREFIX = 'https://github.com/SigmaHQ/sigma/releases/download/';

const MAX_PACKAGE_BYTES = 30 * 2 ** 20;
const REQUEST_MS = 60_000;
const BROWSE_WAIT_MS = 8_000;
/** One look at GitHub a day, and not again at once after a failure. */
const LOOK_AGAIN_MS = 20 * 60 * 60_000;
const RETRY_AFTER_MS = 10 * 60_000;
/** Kept besides those some organization is at. */
const KEPT_RELEASES = 6;
const FORGET_AFTER_MS = 10 * 60_000;

export interface SigmaHQRelease {
  tag: string;
  publishedAt: Date | null;
}

export interface SigmaHQPackage extends SigmaHQRelease {
  content: SourceRules;
  byPath: Map<string, SourceRule>;
}

/** Newest first. */
export async function storedReleases(): Promise<SigmaHQRelease[]> {
  const rows = await db.selectFrom('sigmahq_releases').select(['tag', 'published_at']).execute();
  return rows
    .map((row) => ({ tag: row.tag, publishedAt: row.published_at ? new Date(row.published_at) : null }))
    .sort((a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0) || (a.tag < b.tag ? 1 : -1));
}

async function get(url: string, accept: string): Promise<Response> {
  const token = process.env.GITHUB_TOKEN;
  const toApi = url.startsWith(`${API}/`);
  let response: Response;
  try {
    // The host is fixed, so an installation may well reach it through a private address.
    response = await safeFetch(
      url,
      {
        headers: {
          accept,
          'user-agent': 'LogTide',
          ...(token && toApi ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(REQUEST_MS),
      },
      { allowPrivate: true, httpsOnly: true, followRedirects: !toApi }
    );
  } catch {
    throw new SourceError('RELEASE_UNAVAILABLE');
  }
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    throw new SourceError(response.status === 404 ? 'RELEASE_NOT_FOUND' : 'RELEASE_UNAVAILABLE');
  }
  return response;
}

async function readBody(response: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.length;
      if (bytes > MAX_PACKAGE_BYTES) throw new SourceError('BAD_PACKAGE');
      chunks.push(chunk);
    }
  } catch (error) {
    throw error instanceof SourceError ? error : new SourceError('RELEASE_UNAVAILABLE');
  }
  return Buffer.concat(chunks);
}

/** Downloads a release, the latest when no tag is given, unless it is stored already. */
async function download(tag: string | null): Promise<SigmaHQRelease> {
  let info: any;
  try {
    info = JSON.parse((await readBody(await get(tag ? `${API}/tags/${tag}` : `${API}/latest`, 'application/vnd.github+json'))).toString('utf8'));
  } catch (error) {
    throw error instanceof SourceError ? error : new SourceError('RELEASE_UNAVAILABLE');
  }
  const found = typeof info?.tag_name === 'string' ? info.tag_name : '';
  const asset = Array.isArray(info?.assets) ? info.assets.find((a: any) => a?.name === ASSET) : null;
  const url = String(asset?.browser_download_url ?? '');
  if (!RELEASE_TAG.test(found) || (tag && found !== tag) || !url.startsWith(ASSET_PREFIX)) throw new SourceError('BAD_PACKAGE');
  const published = new Date(info.published_at);
  const release: SigmaHQRelease = { tag: found, publishedAt: Number.isNaN(published.getTime()) ? null : published };

  const known = await db.selectFrom('sigmahq_releases').select('tag').where('tag', '=', found).executeTakeFirst();
  if (known) return release;

  const archive = await readBody(await get(url, 'application/octet-stream'));
  const sha256 = createHash('sha256').update(archive).digest('hex');
  if (typeof asset.digest === 'string' && asset.digest.startsWith('sha256:') && asset.digest !== `sha256:${sha256}`) {
    throw new SourceError('BAD_PACKAGE');
  }
  // Read before it is kept: a package that cannot be read must not become the latest one.
  const { rules } = await readSource({ type: 'package', archive });
  if (!rules || rules.rules.length === 0) throw new SourceError('BAD_PACKAGE');
  await db
    .insertInto('sigmahq_releases')
    .values({ tag: found, published_at: release.publishedAt, sha256, package: archive })
    .onConflict((oc) => oc.column('tag').doNothing())
    .execute();
  remember(release, rules);
  await prune();
  return release;
}

async function prune(): Promise<void> {
  const old = (await storedReleases()).slice(KEPT_RELEASES).map((release) => release.tag);
  if (old.length === 0) return;
  await db
    .deleteFrom('sigmahq_releases')
    .where('tag', 'in', old)
    .where(
      sql<boolean>`tag NOT IN (
        SELECT t FROM sigma_repositories, LATERAL (VALUES (current_commit), (pinned_commit)) AS v(t)
        WHERE kind = 'sigmahq' AND organization_id IS NOT NULL AND t IS NOT NULL)`
    )
    .execute();
}

let lastLook: { at: number; failed: boolean; result: Promise<SigmaHQRelease> } | null = null;

/** The latest release there is, asked to GitHub at most once a day by this process. */
export async function latestRelease(): Promise<SigmaHQRelease> {
  if (!lastLook || Date.now() - lastLook.at > (lastLook.failed ? RETRY_AFTER_MS : LOOK_AGAIN_MS)) {
    lastLook = { at: Date.now(), failed: false, result: download(null) };
  }
  const look = lastLook;
  try {
    return await look.result;
  } catch (error) {
    look.failed = true;
    throw error;
  }
}

/** The newest release stored here, downloaded now when there is none yet. */
export async function currentRelease(): Promise<SigmaHQRelease> {
  return (await storedReleases())[0] ?? latestRelease();
}

/** The same for whoever is waiting at the screen: a server cut off from GitHub may take a minute to find out. */
export async function releaseToBrowse(): Promise<SigmaHQRelease> {
  let timer: NodeJS.Timeout | undefined;
  const tooLong = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new SourceError('RELEASE_UNAVAILABLE')), BROWSE_WAIT_MS);
  });
  const release = currentRelease();
  // It goes on, and the next request finds it.
  release.catch(() => {});
  try {
    return await Promise.race([release, tooLong]);
  } finally {
    clearTimeout(timer);
  }
}

export async function namedRelease(tag: string): Promise<SigmaHQRelease> {
  if (!RELEASE_TAG.test(tag)) throw new SourceError('RELEASE_NOT_FOUND');
  return (await storedReleases()).find((release) => release.tag === tag) ?? download(tag);
}

const packages = new Map<string, { value: Promise<SigmaHQPackage>; timer: NodeJS.Timeout }>();

function keep(tag: string, value: Promise<SigmaHQPackage>): Promise<SigmaHQPackage> {
  clearTimeout(packages.get(tag)?.timer);
  const timer = setTimeout(() => packages.delete(tag), FORGET_AFTER_MS);
  timer.unref();
  packages.set(tag, { value, timer });
  value.catch(() => packages.delete(tag));
  return value;
}

function toPackage(release: SigmaHQRelease, content: SourceRules): SigmaHQPackage {
  return { ...release, content, byPath: new Map(content.rules.map((rule) => [rule.path, rule])) };
}

function remember(release: SigmaHQRelease, content: SourceRules): void {
  void keep(release.tag, Promise.resolve(toPackage(release, content)));
}

/** The rules of a stored release, read in a thread and kept in memory for a while. */
export async function openPackage(release: SigmaHQRelease): Promise<SigmaHQPackage> {
  const known = packages.get(release.tag);
  if (known) return keep(release.tag, known.value);
  return keep(
    release.tag,
    (async () => {
      const row = await db.selectFrom('sigmahq_releases').select('package').where('tag', '=', release.tag).executeTakeFirst();
      if (!row) throw new SourceError('RELEASE_NOT_FOUND');
      try {
        const { rules } = await readSource({ type: 'package', archive: row.package });
        if (!rules) throw new SourceError('BAD_PACKAGE');
        return toPackage(release, rules);
      } catch (error) {
        throw new SourceError(codeOf(error));
      }
    })()
  );
}

/** @internal for tests. */
export function forgetReleases(): void {
  lastLook = null;
  for (const { timer } of packages.values()) clearTimeout(timer);
  packages.clear();
}
