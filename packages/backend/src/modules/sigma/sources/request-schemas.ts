/** What the API accepts about sources. Pure. Messages never repeat what was sent: it may hold a token. */

import { z } from 'zod';
import { SIGMA_RULE_STATES, SOURCE_UPDATE_MODES } from '@logtide/shared';
import { RELEASE_TAG } from './release-tag.js';

const CONTROL = /[\u0000-\u0020\u007f]/;

/** The address to clone, over HTTPS and without credentials. */
export const repositoryUrl = z
  .string()
  .trim()
  .max(500)
  .transform((value, ctx) => {
    const refuse = (message: string) => {
      ctx.addIssue({ code: 'custom', message });
      return z.NEVER;
    };
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return refuse('Enter the full address of the repository, for example https://github.com/acme/rules.git');
    }
    if (url.protocol !== 'https:') return refuse('Only https addresses can be used');
    if (url.username || url.password) return refuse('Leave the token out of the address and enter it in its own field');
    if (url.search || url.hash) return refuse('The address cannot have parameters');
    const path = url.pathname.replace(/\/+$/, '');
    if (!path) return refuse('The address has to lead to a repository');
    return `${url.origin}${path}`;
  });

/** A branch or tag, by the rules of git for reference names. */
export const branchName = z
  .string()
  .trim()
  .min(1)
  .max(250)
  .refine(
    (name) =>
      !/[\s~^:?*[\\\u0000-\u001f\u007f]/.test(name) && !name.includes('..') && !name.includes('@{') && !name.includes('//') &&
      !/^[-/.]|[/.]$|\.lock$/.test(name),
    'Not a valid branch or tag name'
  );

/** A folder of the repository; '' or '/' is all of it. */
export const folderPath = z
  .string()
  .trim()
  .max(500)
  .transform((path) => path.replace(/^\/+|\/+$/g, ''))
  .refine(
    (path) => path === '' || path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && !/[\\\u0000-\u001f]/.test(part)),
    'Not a valid folder'
  );

const secretText = (max: number) =>
  z.string().trim().min(1).max(max).refine((value) => !CONTROL.test(value), 'It cannot hold spaces or line breaks');

export const token = secretText(4096);
export const username = secretText(255).refine((value) => !value.includes(':'), 'It cannot hold a colon');

const common = {
  organizationId: z.string().guid(),
  name: z.string().trim().min(1).max(100),
  url: repositoryUrl,
  branch: branchName.nullable(),
  folder: folderPath,
  projectId: z.string().guid().nullable(),
  username: username.nullable(),
  token: token.nullable(),
  updateMode: z.enum(SOURCE_UPDATE_MODES),
  initialState: z.enum(SIGMA_RULE_STATES),
};

export const createRepositoryBody = z
  .object({
    ...common,
    branch: common.branch.optional(),
    folder: common.folder.optional(),
    projectId: common.projectId.optional(),
    username: common.username.optional(),
    token: common.token.optional(),
    updateMode: common.updateMode.optional(),
    initialState: common.initialState.optional(),
  })
  .refine((body) => !body.username || !!body.token, { message: 'A user name needs a token', path: ['username'] });

export const updateRepositoryBody = z
  .object(common)
  .partial()
  .extend({
    organizationId: common.organizationId,
    enabled: z.boolean().optional(),
    pinnedCommit: z.string().regex(/^[0-9a-f]{40}$/, 'Enter the full id of the commit, 40 characters').nullable().optional(),
  });

export const updateSigmaHQBody = z.object({
  organizationId: common.organizationId,
  enabled: z.boolean().optional(),
  updateMode: common.updateMode.optional(),
  initialState: common.initialState.optional(),
  pinnedRelease: z.string().regex(RELEASE_TAG, 'Not a SigmaHQ release, for example r2026-07-01').nullable().optional(),
});
