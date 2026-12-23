/**
 * The issue of an error in GitHub, Linear or Jira. Creating one may publish
 * text, so the tool shows the draft first and sends only what was shown.
 */
import { z } from 'zod';
import type { ErrorGroup, ErrorGroupIssue } from '@logtide/shared';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { errorIssuesService, type IssueDraft } from '../../integrations/error-issues.js';
import { MAX_BODY } from '../../integrations/issue-text.js';
import { IntegrationError } from '../../integrations/service.js';
import { McpToolError, requireWrite, type McpAccessContext } from '../access-context.js';
import { createConfirmCode, useConfirmCode } from '../confirm-code.js';
import { UNTRUSTED_TEXT, runTool } from '../output.js';
import { viewIssue } from '../views/errors.js';
import { checkWriteRate, requireUser, resolveActor } from '../write.js';
import { groupIdArg, inGroup, loadReachableErrorGroup } from './errors.js';

type Destination = NonNullable<IssueDraft['destination']>;

const createErrorIssueInput = z
  .object({
    groupId: groupIdArg,
    title: z
      .string()
      .max(255)
      // eslint-disable-next-line no-control-regex
      .refine((t) => t.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(t), 'The title must be one line of text')
      .optional()
      .describe('Title to use in place of the proposed one. Required with confirm: the title that was shown.'),
    body: z
      .string()
      .max(MAX_BODY)
      .optional()
      .describe('Text to use in place of the proposed one. Required with confirm: the text that was shown.'),
    confirm: z
      .string()
      .max(64)
      .optional()
      .describe('The confirm code of the draft, good once and for 15 minutes, sent only after a person has read the draft and agreed. Without it nothing is created.'),
  })
  .strict();

const linkErrorIssueInput = z
  .object({
    groupId: groupIdArg,
    url: z.string().trim().min(1).max(500).describe('Web address of the issue in a connected GitHub, Linear or Jira.'),
  })
  .strict();

/** What the person agreed to: the error, the destination, its visibility and every character of the text. */
const shownIn = (groupId: string, d: Destination, title: string, body: string) =>
  ['error_issue', groupId, d.integrationId, d.destinationId, d.issueTypeId, d.labels, d.isPublic, title, body];

function whoReadsIt(isPublic: boolean | null): string {
  if (isPublic) return 'PUBLIC: anyone on the internet can read this issue.';
  if (isPublic === null) return 'The tracker does not say whether this place is public. Everyone with access to it can read the issue.';
  return 'Private: everyone with access to it can read the issue.';
}

function refuseExisting(issue: ErrorGroupIssue | null): void {
  if (!issue) return;
  if (issue.state === 'needs_check') {
    throw new McpToolError(
      'An earlier attempt got no clear answer from the tracker, so the issue may exist. It is not tried again from here: ' +
        'a person looks for it in the tracker, then links it with link_error_issue or tries again on the page of the error in LogTide.',
    );
  }
  throw new McpToolError(
    issue.state === 'creating'
      ? 'An issue for this error is being created right now'
      : `This error already has an issue: ${issue.key} ${issue.url}`,
  );
}

async function asIssueToolError<T>(body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (err) {
    if (err instanceof IntegrationError) throw new McpToolError(err.message);
    throw err;
  }
}

export function registerIssueTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.writeScopes.has('errors')) return;
  const annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
  const via = { via: 'mcp', accessTokenId: ctx.credentialId };

  /** As the person of the token: the service writes the audit log with the actor of the context. */
  const asPerson = <T>(userId: string, group: ErrorGroup, work: () => Promise<T>): Promise<T> =>
    asIssueToolError(() => inGroup({ ...base, actor: { type: 'user', id: userId } }, group, work));

  server.registerTool(
    'create_error_issue',
    {
      description:
        'Create an issue for an error group in the tracker connected to its project (GitHub, Linear or Jira). Two calls. ' +
        'The first, without confirm, creates nothing: it returns the draft, where it goes and who can read it. ' +
        'Show all of that to a person. After they agree, call again with the same title and body and the confirm code. ' +
        'An error has one issue at most. If the tracker gives no clear answer, do not try again. Personal access tokens only.' +
        UNTRUSTED_TEXT,
      inputSchema: createErrorIssueInput,
      annotations,
    },
    (args) =>
      runTool('create_error_issue', async () => {
        requireWrite(ctx, 'errors');
        const group = await loadReachableErrorGroup(ctx, args.groupId);
        const { organizationId } = group;
        const userId = requireUser(await resolveActor(ctx, organizationId), 'Creating an issue');
        if (args.confirm !== undefined && (args.title === undefined || args.body === undefined)) {
          throw new McpToolError('With confirm, send the title and the body that were shown');
        }
        checkWriteRate(ctx);
        refuseExisting(await asPerson(userId, group, () => errorIssuesService.get(organizationId, group.id)));

        const draft = await asPerson(userId, group, () => errorIssuesService.draft(organizationId, group.id));
        const destination = draft.destination;
        if (!destination) {
          throw new McpToolError('This project has no issue destination. An owner or admin chooses one in the settings of the project.');
        }
        if (destination.needsReconnect) {
          throw new McpToolError('The tracker refuses the stored credentials. An owner or admin reconnects it in Settings, Integrations.');
        }
        const title = args.title ?? draft.title;
        const body = args.body ?? draft.body;
        const shown = shownIn(group.id, destination, title, body);

        if (args.confirm === undefined || !(await useConfirmCode(args.confirm, userId, shown))) {
          return {
            created: false,
            ...(args.confirm !== undefined && {
              reason: 'This code was used, is older than 15 minutes, or was given for another text or destination. Show this draft and ask again.',
            }),
            draft: {
              tracker: destination.provider,
              destination: destination.name,
              issueType: destination.issueTypeName,
              labels: destination.labels,
              isPublic: destination.isPublic,
              whoReadsIt: whoReadsIt(destination.isPublic),
              title,
              body,
            },
            confirm: await createConfirmCode(userId, shown),
            next: 'Show the draft and who reads it to a person. If they agree, call create_error_issue with this title, body and confirm.',
          };
        }

        const outcome = await asPerson(userId, group, () =>
          errorIssuesService.create(
            organizationId,
            userId,
            group.id,
            {
              title,
              body,
              integrationId: destination.integrationId,
              destinationId: destination.destinationId,
              labels: destination.labels,
              issueTypeId: destination.issueTypeId,
              isPublic: destination.isPublic,
            },
            via,
          ),
        );
        if (outcome.kind === 'rejected') throw new McpToolError(`Not created. The tracker answered: ${outcome.error}`);
        if (outcome.kind === 'created') return { created: true, issue: viewIssue(outcome.issue) };
        // Null: nobody knows, or LogTide could not write it down.
        return {
          created: outcome.kind === 'unsaved' ? true : null,
          problem: outcome.error,
          issue: viewIssue(outcome.issue),
          next: 'Do not call create_error_issue again. A person checks the tracker and links the issue with link_error_issue.',
        };
      }),
  );

  server.registerTool(
    'link_error_issue',
    {
      description:
        'Link an issue that already exists in a connected tracker to an error group. Nothing is written in the tracker. ' +
        'Also the way out when create_error_issue got no clear answer. An error has one issue at most. Personal access tokens only.' +
        UNTRUSTED_TEXT,
      inputSchema: linkErrorIssueInput,
      annotations,
    },
    (args) =>
      runTool('link_error_issue', async () => {
        requireWrite(ctx, 'errors');
        const group = await loadReachableErrorGroup(ctx, args.groupId);
        const { organizationId } = group;
        const userId = requireUser(await resolveActor(ctx, organizationId), 'Linking an issue');
        checkWriteRate(ctx);
        const issue = await asPerson(userId, group, () =>
          errorIssuesService.link(organizationId, userId, group.id, args.url, via),
        );
        return { issue: viewIssue(issue) };
      }),
  );
}
