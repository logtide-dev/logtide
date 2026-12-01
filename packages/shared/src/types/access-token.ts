import { z } from 'zod';

export const ACCESS_TOKEN_SCOPES = ['logs', 'traces', 'alerts'] as const;
export type AccessTokenScope = (typeof ACCESS_TOKEN_SCOPES)[number];

export const ACCESS_TOKEN_OWNER_TYPES = ['organization', 'user'] as const;
export type AccessTokenOwnerType = (typeof ACCESS_TOKEN_OWNER_TYPES)[number];

/** Every access token starts with this prefix, followed by 64 hex characters. */
export const ACCESS_TOKEN_PREFIX = 'lta_';

export const createAccessTokenSchema = z
  .object({
    name: z.string().min(1).max(100),
    scopes: z.array(z.enum(ACCESS_TOKEN_SCOPES)).min(1),
    allProjects: z.boolean(),
    projectIds: z.array(z.guid()).max(200),
    expiresAt: z.iso.datetime().nullable(),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.scopes).size !== value.scopes.length) {
      ctx.addIssue({ code: 'custom', path: ['scopes'], message: 'Scopes must be unique' });
    }
    if (value.allProjects && value.projectIds.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['projectIds'],
        message: 'projectIds must be empty when allProjects is true',
      });
    }
    if (!value.allProjects && value.projectIds.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['projectIds'],
        message: 'Select at least one project or enable allProjects',
      });
    }
    if (value.expiresAt !== null && new Date(value.expiresAt).getTime() <= Date.now()) {
      ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'expiresAt must be in the future' });
    }
  });

export type CreateAccessTokenInput = z.infer<typeof createAccessTokenSchema>;

export interface AccessTokenDto {
  id: string;
  name: string;
  tokenPrefix: string;
  ownerType: AccessTokenOwnerType;
  organizationId: string | null;
  /** Creator of an organization token; null for personal tokens or when the account is gone. */
  createdBy: { id: string; name: string } | null;
  scopes: AccessTokenScope[];
  allProjects: boolean;
  projects: Array<{ id: string; name: string }>;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}
