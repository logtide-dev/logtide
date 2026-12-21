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
  /** What one project's destination is called. */
  destination: string;
  fields: ProviderField[];
}

export const PROVIDERS: Partial<Record<TrackerProvider, ProviderInfo>> = {
  github: {
    label: 'GitHub',
    help: 'Create a fine-grained personal access token with the repository permission "Issues: Read and write" on the repositories you want to use.',
    destination: 'Repository',
    fields: [{ key: 'token', label: 'Personal access token', secret: true, placeholder: 'github_pat_...' }],
  },
  linear: {
    label: 'Linear',
    help: 'Create a personal API key with the Read and Create issues permissions on the teams you want to use.',
    destination: 'Team',
    fields: [{ key: 'apiKey', label: 'API key', secret: true, placeholder: 'lin_api_...' }],
  },
};
