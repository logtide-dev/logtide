import type { TrackerCredentials, TrackerProvider } from '$lib/api/integrations';

export interface ProviderField {
  key: keyof TrackerCredentials;
  label: string;
  secret: boolean;
  placeholder?: string;
  /** Fixed when the integration is created. */
  fixed?: boolean;
}

export interface ProviderInfo {
  label: string;
  /** What to create at the tracker, and with which rights. */
  help: string;
  /** What saving finds out about the right to create issues. */
  check: string;
  /** What one project's destination is called. */
  destination: string;
  fields: ProviderField[];
}

export const PROVIDERS: Record<TrackerProvider, ProviderInfo> = {
  github: {
    label: 'GitHub',
    help: 'Create a fine-grained personal access token with the repository permission "Issues: Read and write" on the repositories you want to use.',
    check: 'Saving checks that the token can create issues, without creating one.',
    destination: 'Repository',
    fields: [{ key: 'token', label: 'Personal access token', secret: true, placeholder: 'github_pat_...' }],
  },
  linear: {
    label: 'Linear',
    help: 'Create a personal API key with the Read and Create issues permissions on the teams you want to use.',
    check:
      'Linear does not let us check the right to create issues without creating one: a key that can only read is accepted here and fails at the first issue.',
    destination: 'Team',
    fields: [{ key: 'apiKey', label: 'API key', secret: true, placeholder: 'lin_api_...' }],
  },
  jira: {
    label: 'Jira Cloud',
    help: 'Create an API token for your Atlassian account. A token with scopes needs read:jira-user, read:jira-work and write:jira-work. Atlassian tokens last one year at most.',
    check: 'Saving checks that the account and the token can create issues, without creating one.',
    destination: 'Project',
    fields: [
      { key: 'site', label: 'Site address', secret: false, placeholder: 'https://yourcompany.atlassian.net', fixed: true },
      { key: 'email', label: 'Account email', secret: false },
      { key: 'token', label: 'API token', secret: true },
    ],
  },
};
