import type { IssueTracker, Provider } from '../types.js';
import { githubTracker } from './github.js';

export const TRACKERS: Partial<Record<Provider, IssueTracker<any>>> = {
  github: githubTracker,
};

export const PROVIDER_NAMES: Record<Provider, string> = { github: 'GitHub', linear: 'Linear', jira: 'Jira' };
