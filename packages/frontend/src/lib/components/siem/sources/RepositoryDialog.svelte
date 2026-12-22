<script lang="ts">
  import { untrack } from 'svelte';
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
  let error = $state('');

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
      error = '';
    });
  });

  const commitValid = $derived(/^([0-9a-f]{40})?$/i.test(commit.trim()));
  const valid = $derived(name.trim().length > 0 && /^https:\/\/\S+$/i.test(url.trim()) && commitValid);
  const saved = $derived(repository?.credentials ?? null);

  async function save() {
    if (!valid || saving) return;
    const input: RepositoryInput = {
      name: name.trim(),
      url: url.trim(),
      branch: branch.trim() || null,
      folder: folder.trim(),
      projectId: projectId || null,
      updateMode: updateMode as SourceUpdateMode,
      initialState: initialState as SourceRuleState,
    };
    // Sent only when changed: a new address drops the old commit on its own.
    const pin = commit.trim().toLowerCase() || null;
    if (repository && pin !== repository.pinnedCommit) input.pinnedCommit = pin;
    if (removeToken) {
      input.token = null;
    } else if (token.trim()) {
      input.token = token.trim();
      input.username = username.trim() || null;
    }
    saving = true;
    error = '';
    try {
      if (repository) await sourcesAPI.updateRepository(repository.id, organizationId, input);
      else await sourcesAPI.addRepository(organizationId, input);
      token = '';
      open = false;
      toastStore.success(repository ? 'Repository saved' : 'Repository added. The first sync starts in a few seconds.');
      onSaved();
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not save the repository';
    } finally {
      saving = false;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="max-w-xl">
    <Dialog.Header>
      <Dialog.Title>{repository ? 'Edit repository' : 'Add a rule repository'}</Dialog.Title>
      <Dialog.Description>
        LogTide reads the .yml and .yaml files of a git repository over https. It never writes to it.
      </Dialog.Description>
    </Dialog.Header>

    <form
      onsubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div data-dialog-scroll-body class="max-h-[60vh] space-y-4 overflow-y-auto py-2">
        <div class="space-y-1">
          <Label for="{uid}-name">Name</Label>
          <Input id="{uid}-name" bind:value={name} maxlength={100} />
        </div>
        <div class="space-y-1">
          <Label for="{uid}-url">Address</Label>
          <Input id="{uid}-url" type="url" bind:value={url} maxlength={500} placeholder="https://github.com/acme/rules.git" />
        </div>
        <div class="grid gap-3 sm:grid-cols-2">
          <div class="space-y-1">
            <Label for="{uid}-branch">Branch or tag (optional)</Label>
            <Input id="{uid}-branch" bind:value={branch} maxlength={250} placeholder="Default branch" />
          </div>
          <div class="space-y-1">
            <Label for="{uid}-folder">Folder (optional)</Label>
            <Input id="{uid}-folder" bind:value={folder} maxlength={500} placeholder="Whole repository" />
          </div>
        </div>

        {#if repository}
          <div class="space-y-1">
            <Label for="{uid}-commit">Stay on commit (optional)</Label>
            <Input
              id="{uid}-commit"
              class="font-mono text-xs"
              bind:value={commit}
              maxlength={40}
              spellcheck={false}
              autocomplete="off"
              placeholder="Follow the branch"
              aria-invalid={!commitValid}
              aria-describedby="{uid}-commit-help"
            />
            <p id="{uid}-commit-help" class="text-xs {commitValid ? 'text-muted-foreground' : 'text-destructive-text'}">
              {commitValid
                ? 'With a commit, the rules stay as they are there. Empty it to follow the branch again.'
                : 'Enter the full id of the commit, 40 characters.'}
            </p>
            {#if repository.currentCommit && commit.trim().toLowerCase() !== repository.currentCommit}
              <Button variant="link" size="sm" class="h-auto p-0 max-md:min-h-11" onclick={() => (commit = repository?.currentCommit ?? '')}>
                Use the current commit, {shortCommit(repository.currentCommit)}
              </Button>
            {/if}
          </div>
        {/if}

        <fieldset class="space-y-2 rounded-md border p-3">
          <legend class="px-1 text-sm font-medium">Private repository</legend>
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
            {:else if saved}
              <p class="text-sm">A token is saved. It is never shown. Leave the field empty to keep it.</p>
            {/if}
            <div class="space-y-1">
              <Label for="{uid}-token">{saved ? 'New token' : 'Access token (read only is enough)'}</Label>
              <Input id="{uid}-token" type="password" autocomplete="new-password" spellcheck={false} bind:value={token} disabled={removeToken} />
            </div>
            <div class="space-y-1">
              <Label for="{uid}-user">User name for the token (only if your server asks for one)</Label>
              <Input id="{uid}-user" autocomplete="off" bind:value={username} disabled={removeToken} />
            </div>
          {/if}
          {#if saved}
            <label class="flex items-center gap-2 text-sm">
              <Checkbox checked={removeToken} onCheckedChange={(v) => (removeToken = v === true)} />
              Remove the saved token
            </label>
          {/if}
        </fieldset>

        {#if projects.length > 1}
          <div class="space-y-1">
            <Label for="{uid}-project">Rules watch</Label>
            <SelectField
              id="{uid}-project"
              class="h-10 w-full"
              bind:value={projectId}
              options={[{ value: '', label: 'All projects' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
            />
          </div>
        {/if}
        <div class="space-y-1">
          <Label for="{uid}-mode">When the repository changes</Label>
          <SelectField id="{uid}-mode" class="h-10 w-full" bind:value={updateMode} options={UPDATE_MODES} />
          <p class="text-xs text-muted-foreground">
            With "Review changes first" nothing changes until you accept it.
          </p>
        </div>
        <div class="space-y-1">
          <Label for="{uid}-state">New rules start in</Label>
          <SelectField id="{uid}-state" class="h-10 w-full" bind:value={initialState} options={RULE_STATES} />
        </div>

        {#if error}
          <p role="alert" class="text-sm text-destructive-text">{error}</p>
        {/if}
      </div>
      <Dialog.Footer>
        <Button variant="outline" onclick={() => (open = false)} disabled={saving}>Cancel</Button>
        <Button type="submit" disabled={!valid || saving}>
          {#if saving}<Spinner size="sm" class="mr-2" />{/if}
          {repository ? 'Save' : 'Add repository'}
        </Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
