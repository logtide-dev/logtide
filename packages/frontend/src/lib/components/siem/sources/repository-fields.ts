/**
 * What is wrong with a field of the repository dialog, in words, or null.
 * The server has the last word (request-schemas.ts); these say it earlier, beside the field.
 */

export function addressProblem(value: string): string | null {
  const text = value.trim();
  if (!text) return 'Enter the address of the repository.';
  if (/^(ssh:|git@|[\w.-]+@[\w.-]+:)/i.test(text)) return 'This is an SSH address. Use the one that starts with https://.';
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return 'Enter the full address, starting with https://.';
  }
  if (url.protocol !== 'https:') return 'Only addresses that start with https:// can be used.';
  if (url.username || url.password) return 'Leave the token out of the address. It has a field of its own.';
  const page =
    (url.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/(tree|blob)\//.test(url.pathname)) || /\/(-\/(tree|blob)|src\/branch)\//.test(url.pathname);
  if (page) return 'This is the address of a page inside the repository. Use the one to clone it, and enter branch and folder below.';
  if (url.search || url.hash) return 'Remove everything from the ? or # on.';
  if (!url.pathname.replace(/\/+$/, '')) return 'Add the path of the repository, for example /acme/rules.git.';
  return null;
}

/** "rules" for https://github.com/acme/rules.git; empty when the address is not complete. */
export function nameFromAddress(value: string): string {
  if (addressProblem(value)) return '';
  const last = new URL(value.trim()).pathname.replace(/\/+$/, '').split('/').pop() ?? '';
  try {
    return decodeURIComponent(last).replace(/\.git$/i, '').slice(0, 100);
  } catch {
    return '';
  }
}

export function branchProblem(value: string): string | null {
  const name = value.trim();
  if (!name) return null;
  const bad =
    // eslint-disable-next-line no-control-regex
    /[\s~^:?*[\\\u0000-\u001f\u007f]/.test(name) || /\.\.|@\{|\/\//.test(name) || /^[-/.]|[/.]$|\.lock$/.test(name);
  return bad ? 'This cannot be the name of a branch or tag.' : null;
}

export function folderProblem(value: string): string | null {
  const path = value.trim().replace(/^\/+|\/+$/g, '');
  if (!path) return null;
  // eslint-disable-next-line no-control-regex
  const bad = path.split('/').some((part) => !part || part === '.' || part === '..' || /[\\\u0000-\u001f]/.test(part));
  return bad ? 'Enter a path inside the repository, for example rules/linux.' : null;
}
