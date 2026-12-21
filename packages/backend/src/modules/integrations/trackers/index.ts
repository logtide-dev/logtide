import type { IssueTracker, Provider } from '../types.js';
import { githubTracker } from './github.js';
import { jiraTracker } from './jira.js';
import { linearTracker } from './linear.js';

export const TRACKERS: Record<Provider, IssueTracker<any>> = {
  github: githubTracker,
  linear: linearTracker,
  jira: jiraTracker,
};

export const PROVIDER_NAMES: Record<Provider, string> = { github: 'GitHub', linear: 'Linear', jira: 'Jira' };
