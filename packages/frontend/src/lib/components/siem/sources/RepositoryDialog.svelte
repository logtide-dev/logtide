<script lang="ts">
  import { tick, untrack } from 'svelte';
  import {
    sourcesAPI,
    type RepositoryInput,
    type SigmaRepository,
    type SourceRuleState,
    type SourceUpdateMode,
  } from '$lib/api/sigma-sources';
  import { toastStore } from '$lib/stores/toast';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';
  import Spinner from '$lib/components/Spinner.svelte';
  import { addressProblem, branchProblem, folderProblem, nameFromAddress } from './repository-fields';
  import { RULE_STATES, shortCommit, UPDATE_MODES } from './source-text';

  interface Props {
    open: boolean;
    organizationId: string;
    projects: Array<{ id: string; name: string }>;
    /** Without a key on the server no token can be saved. */
    encryptionAvailable: boolean;
    /** The repository to edit; null to add one. */
    repository: SigmaRepository | null;
    onSaved: () => void;
  }

  let { open = $bindable(false), organizationId, projects, encryptionAvailable, repository, onSaved }: Props = $props();

  const uid = $props.id();

  let name = $state('');
  let url = $state('');
  let branch = $state('');
  let folder = $state('');
  let commit = $state('');
  let projectId = $state('');
  let updateMode = $state<string>('review');
  let initialState = $state<string>('test');
  // Written, sent once and forgotten: the server never gives it back.
  let token = $state('');
  let username = $state('');
  let removeToken = $state(false);
  let saving = $state(false);
  // What is wrong shows after the first try to save, then follows what is typed.
  let attempted = $state(false);
  /** What the server refused: beside the field it is about, or above the buttons. */
  let refused = $state<{ field: Field | null; text: string } | null>(null);
  /** The name follows the address until someone writes one. */
  let named = $state(false);

  type Field = 'url' | 'name' | 'branch' | 'folder' | 'commit' | 'token' | 'user';

  $effect(() => {
    if (!open) {
      untrack(() => (token = ''));
      return;
    }
    untrack(() => {
      name = repository?.name ?? '';
      url = repository?.url ?? '';
      branch = repository?.branch ?? '';
      folder = repository?.folder ?? '';
      commit = repository?.pinnedCommit ?? '';
      projectId = repository?.projectId ?? '';
      updateMode = repository?.updateMode ?? 'review';
      initialState = repository?.initialState ?? 'test';
      username = repository?.credentials?.username ?? '';
      token = '';
      removeToken = false;
      attempted = false;
      refused = null;
      named = !!repository;
    });
  });

  const saved = $derived(repository?.credentials ?? null);
  const trimmedUrl = $derived(url.trim().replace(/\/+$/, ''));
  /** The server never sends a saved token to an address it was not entered for. */
  const moved = $derived(!!saved && trimmedUrl !== repository?.url);
  const keepsToken = $derived(!!saved && !removeToken && !token.trim());

  function tokenProblem(): string | null {
    if (removeToken || !encryptionAvailable) return null;
    if (/\s/.test(token.trim())) return 'A token has no spaces or line breaks.';
    if (keepsToken && moved) return 'The address has changed. Enter the token for the new one, or remove the saved one.';
    if (!saved && !token.trim() && username.trim()) return 'Enter the token that goes with this user name.';
    return null;
  }

  /** What is wrong, by field, in the order of the form. */
  const problems = $derived.by(() => {
    const found: Array<[Field, string | null]> = [
      ['url', addressProblem(url)],
      ['name', name.trim() ? null : 'Enter a name.'],
      ['branch', branchProblem(branch)],
      ['folder', folderProblem(folder)],
      ['commit', /^([0-9a-f]{40})?$/i.test(commit.trim()) ? null : 'Enter the full id of the commit, 40 characters.'],
      ['token', tokenProblem()],
      ['user', !removeToken && /[\s:]/.test(username.trim()) ? 'A user name has no spaces or colons.' : null],
    ];
    return Object.fromEntries(found.filter(([, text]) => text)) as Partial<Record<Field, string>>;
  });
  const problemOf = (field: Field) => (refused?.field === field ? refused.text : attempted ? problems[field] : undefined);
  const describe = (field: Field, help = false) =>
    problemOf(field) ? `${uid}-${field}-error` : help ? `${uid}-${field}-help` : undefined;

  const SENT_AS: Record<string, Field> = {
    url: 'url', name: 'name', branch: 'branch', folder: 'folder', pinnedCommit: 'commit', token: 'token', username: 'user',
  };

  /** What the server refused, and the field it is about. */
  function refusal(e: unknown): { field: Field | null; text: string } {
    const text = e instanceof Error ? e.message : 'Could not save the repository';
    // A value it does not accept comes as a list of issues.
    if (text.startsWith('[')) {
      try {
        const [issue] = JSON.parse(text) as Array<{ message: string; path: string[] }>;
        return { field: SENT_AS[issue.path[0]] ?? null, text: issue.message };
      } catch {
        // Shown as it is.
      }
    }
    return { field: fieldOf((e as { status?: number }).status, text), text };
  }

  function fieldOf(status: number | undefined, message: string): Field | null {
    if (status === 409 && /already connected/i.test(message)) return 'url';
    if (encryptionAvailable && status === 400 && /token/i.test(message)) return 'token';
    return null;
  }

  async function focusField(field: Field) {
    await tick();
    document.getElementById(`${uid}-${field}`)?.focus();
  }

  async function save() {
    if (saving) return;
    attempted = true;
    refused = null;
    const first = Object.keys(problems)[0] as Field | undefined;
    if (first) return focusField(first);
    const input: RepositoryInput = {
      name: name.trim(),
      url: trimmedUrl,
      branch: branch.trim() || null,
      folder: folder.trim(),
      projectId: projectId || null,
      updateMode: updateMode as SourceUpdateMode,
      initialState: initialState as SourceRuleState,
    };
    // Sent only when changed: a new address drops the old commit on its own.
    const pin = commit.trim().toLowerCase() || null;
    if (repository && pin !== repository.pinnedCommit) input.pinnedCommit = pin;
    const user = username.trim() || null;
    if (removeToken) {
      input.token = null;
    } else if (token.trim()) {
      input.token = token.trim();
      input.username = user;
    } else if (saved?.readable && user !== saved.username) {
      input.username = user;
    }
    saving = true;
    try {
      if (repository) await sourcesAPI.updateRepository(repository.id, organizationId, input);
      else await sourcesAPI.addRepository(organizationId, input);
      token = '';
      open = false;
      toastStore.success(repository ? 'Repository saved' : 'Repository added. The first sync starts in a few seconds.');
      onSaved();
    } catch (e) {
      refused = refusal(e);
      if (refused.field) void focusField(refused.field);
    } finally {
      saving = false;
    }
  }
</script>

{#snippet problem(field: Field)}
  {#if problemOf(field)}
    <p id="{uid}-{field}-error" class="text-xs text-destructive-text">{problemOf(field)}</p>
  {/if}
{/snippet}

<Dialog.Root bind:open>
  <Dialog.Content class="sm:max-w-xl">
    <Dialog.Header>
      <Dialog.Title>{repository ? 'Edit repository' : 'Add repository'}</Dialog.Title>
      <Dialog.Description>
        LogTide reads the Sigma rules (.yml and .yaml files) of a git repository. It never writes to it.
      </Dialog.Description>
    </Dialog.Header>

    <form
      class="min-w-0 space-y-6"
      novalidate
      onsubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <fieldset class="min-w-0 space-y-4">
        <legend class="sr-only">Repository</legend>
        <div class="space-y-1.5">
          <Label for="{uid}-url">Address</Label>
          <Input
            id="{uid}-url"
            type="url"
            autocomplete="off"
            spellcheck={false}
            bind:value={url}
            oninput={() => {
              if (refused?.field === 'url') refused = null;
              if (!named) name = nameFromAddress(url);
            }}
            maxlength={500}
            placeholder="https://github.com/acme/rules.git"
            aria-required="true"
            aria-invalid={!!problemOf('url')}
            aria-describedby={describe('url', true)}
          />
          {@render problem('url')}
          <p id="{uid}-url-help" class="text-xs text-muted-foreground">
            The https address used to clone it, on GitHub, GitLab, Bitbucket, Gitea or a server of yours.
          </p>
        </div>
        <div class="space-y-1.5">
          <Label for="{uid}-name">Name</Label>
          <Input
            id="{uid}-name"
            autocomplete="off"
            bind:value={name}
            oninput={() => (named = name.trim() !== '')}
            maxlength={100}
            aria-required="true"
            aria-invalid={!!problemOf('name')}
            aria-describedby={describe('name', true)}
          />
          {@render problem('name')}
          <p id="{uid}-name-help" class="text-xs text-muted-foreground">How it is called in LogTide.</p>
        </div>
        <div class="grid gap-4 sm:grid-cols-2">
          <div class="space-y-1.5">
            <Label for="{uid}-branch">Branch or tag (optional)</Label>
            <Input
              id="{uid}-branch"
              autocomplete="off"
              spellcheck={false}
              bind:value={branch}
              maxlength={250}
              placeholder="e.g. main"
              aria-invalid={!!problemOf('branch')}
              aria-describedby={describe('branch', true)}
            />
            {@render problem('branch')}
            <p id="{uid}-branch-help" class="text-xs text-muted-foreground">Empty follows the default branch.</p>
          </div>
          <div class="space-y-1.5">
            <Label for="{uid}-folder">Folder (optional)</Label>
            <Input
              id="{uid}-folder"
              autocomplete="off"
              spellcheck={false}
              bind:value={folder}
              maxlength={500}
              placeholder="e.g. rules/linux"
              aria-invalid={!!problemOf('folder')}
              aria-describedby={describe('folder', true)}
            />
            {@render problem('folder')}
            <p id="{uid}-folder-help" class="text-xs text-muted-foreground">Empty reads the whole repository.</p>
          </div>
        </div>

        {#if repository}
          <div class="space-y-1.5">
            <Label for="{uid}-commit">Stay on commit (optional)</Label>
            <Input
              id="{uid}-commit"
              class="font-mono"
              bind:value={commit}
              maxlength={40}
              spellcheck={false}
              autocomplete="off"
              placeholder="Follow the branch"
              aria-invalid={!!problemOf('commit')}
              aria-describedby={describe('commit', true)}
            />
            {@render problem('commit')}
            <p id="{uid}-commit-help" class="text-xs text-muted-foreground">
              With a commit, the rules stay as they are there. Empty it to follow the branch again.
            </p>
            {#if repository.currentCommit && commit.trim().toLowerCase() !== repository.currentCommit}
              <Button variant="link" size="sm" class="h-auto p-0 max-md:min-h-11" onclick={() => (commit = repository?.currentCommit ?? '')}>
                Use the current commit, {shortCommit(repository.currentCommit)}
              </Button>
            {/if}
          </div>
        {/if}
      </fieldset>

      <fieldset class="min-w-0 space-y-4">
        <legend class="mb-2 text-sm font-semibold">Private repository <span class="font-normal text-muted-foreground">(optional)</span></legend>
        {#if !encryptionAvailable}
          <div class="space-y-1 text-sm" role="note">
            <p>This server has no encryption key, so it cannot keep a token. Public repositories work.</p>
            <p>
              To create one, run <code class="rounded bg-muted px-1 font-mono text-xs">openssl rand -base64 32</code>,
              set it as <code class="rounded bg-muted px-1 font-mono text-xs">LOGTIDE_ENCRYPTION_KEY</code> in the .env
              file and restart LogTide. Keep a copy of it.
            </p>
          </div>
        {:else}
          {#if saved && !saved.readable}
            <p class="text-sm text-destructive-text">
              The saved token cannot be read with the current encryption key. Enter it again.
            </p>
          {/if}
          <div class="space-y-1.5">
            <Label for="{uid}-token">{saved ? 'New token' : 'Access token'}</Label>
            <Input
              id="{uid}-token"
              type="password"
              autocomplete="new-password"
              spellcheck={false}
              bind:value={token}
              oninput={() => refused?.field === 'token' && (refused = null)}
              disabled={removeToken}
              aria-invalid={!!problemOf('token')}
              aria-describedby={describe('token', true)}
            />
            {@render problem('token')}
            <p id="{uid}-token-help" class="text-xs text-muted-foreground">
              {saved?.readable
                ? 'A token is saved and never shown. Leave this empty to keep it.'
                : 'Leave it empty for a public repository. Permission to read the code is enough. It is stored encrypted and never shown again.'}
            </p>
          </div>
          <div class="space-y-1.5">
            <Label for="{uid}-user">User name for the token (optional)</Label>
            <Input
              id="{uid}-user"
              autocomplete="off"
              spellcheck={false}
              bind:value={username}
              maxlength={255}
              disabled={removeToken}
              aria-invalid={!!problemOf('user')}
              aria-describedby={describe('user', true)}
            />
            {@render problem('user')}
            <p id="{uid}-user-help" class="text-xs text-muted-foreground">Only if your server asks for one. Most do not.</p>
          </div>
        {/if}
        {#if saved}
          <label class="flex items-center gap-2 text-sm max-md:min-h-11">
            <Checkbox checked={removeToken} onCheckedChange={(v) => (removeToken = v === true)} />
            Remove the saved token
          </label>
        {/if}
      </fieldset>

      <fieldset class="min-w-0 space-y-4">
        <legend class="mb-2 text-sm font-semibold">Its rules</legend>
        {#if projects.length > 1}
          <div class="space-y-1.5">
            <Label for="{uid}-project">Project they watch</Label>
            <SelectField
              id="{uid}-project"
              class="h-10 w-full"
              bind:value={projectId}
              options={[{ value: '', label: 'All projects' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
            />
          </div>
        {/if}
        <div class="space-y-1.5">
          <Label for="{uid}-mode">When the repository changes</Label>
          <SelectField id="{uid}-mode" class="h-10 w-full" bind:value={updateMode} options={UPDATE_MODES} aria-describedby="{uid}-mode-help" />
          <p id="{uid}-mode-help" class="text-xs text-muted-foreground">
            {updateMode === 'review'
              ? 'It is checked every night. Nothing changes until you accept it, the first rules included.'
              : 'It is checked every night and the changes apply on their own.'}
          </p>
        </div>
        <div class="space-y-1.5">
          <Label for="{uid}-state">New rules start in</Label>
          <SelectField id="{uid}-state" class="h-10 w-full" bind:value={initialState} options={RULE_STATES} />
        </div>
      </fieldset>

      <!-- Stays in view while the form scrolls under it. -->
      <div class="sticky -bottom-6 -mx-6 -mb-6 space-y-2 border-t bg-background px-6 py-3">
        {#if refused && !refused.field}
          <p role="alert" class="text-sm text-destructive-text">{refused.text}</p>
        {:else if !repository}
          <p class="text-xs text-muted-foreground">
            Address, branch and token are tried at the first sync, right after you add it. The list says how it went.
          </p>
        {/if}
        <Dialog.Footer class="gap-2">
          <Button variant="outline" onclick={() => (open = false)} disabled={saving}>Cancel</Button>
          <Button type="submit" disabled={saving}>
            {#if saving}<Spinner size="sm" className="mr-2" />{/if}
            {repository ? 'Save' : 'Add repository'}
          </Button>
        </Dialog.Footer>
      </div>
    </form>
  </Dialog.Content>
</Dialog.Root>
