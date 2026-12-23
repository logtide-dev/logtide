<script lang="ts">
  import { untrack } from 'svelte';
  import type { SigmaRuleDetail, SigmaRuleSource, SigmaRuleVersion, SigmaRuleVersionDetail } from '@logtide/shared';
  import { MAX_RULE_VERSIONS } from '@logtide/shared';
  import { sigmaTestingAPI } from '$lib/api/sigma-testing';
  import { toastStore } from '$lib/stores/toast';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import { Button } from '$lib/components/ui/button';
  import YamlDiff from '$lib/components/siem/sources/YamlDiff.svelte';
  import { cannotRun } from './readiness';
  import { trialError } from './trial-error';

  interface Props {
    organizationId: string;
    ruleId: string;
    canManage: boolean;
    /** The server restores custom rules only. */
    editable: boolean;
    source: SigmaRuleSource;
    /** A new value reads the versions again: the rule changed. */
    version?: string;
    onRestored: (rule: SigmaRuleDetail) => void;
  }

  let { organizationId, ruleId, canManage, editable, source, version = '', onRestored }: Props = $props();

  const ORIGIN: Record<SigmaRuleVersion['origin'], string> = {
    created: 'Created',
    edited: 'Edited',
    synced: 'Synchronized from the source',
    pack: 'Updated by the detection pack',
    restored: 'Restored',
    upgrade: 'Rewritten by a LogTide upgrade',
    before: 'As it was before the first recorded change',
  };

  const NO_RESTORE: Partial<Record<SigmaRuleSource, string>> = {
    sigmahq: 'This rule comes from SigmaHQ, so earlier versions cannot be restored: the next synchronization would write over them.',
    repository:
      'This rule comes from a repository, so earlier versions cannot be restored: the next synchronization would write over them. Change it in the repository.',
    pack: 'This rule comes from a detection pack, so earlier versions cannot be restored: the pack would write over them.',
  };

  let versions = $state<SigmaRuleVersion[]>([]);
  let loading = $state(true);
  let loadError = $state('');
  let open = $state<number | null>(null);
  let detail = $state<SigmaRuleVersionDetail | null>(null);
  let detailError = $state('');
  let toRestore = $state<SigmaRuleVersion | null>(null);
  let confirmOpen = $state(false);

  let sequence = 0;

  async function load() {
    const current = ++sequence;
    loadError = '';
    try {
      const res = await sigmaTestingAPI.listVersions(ruleId, organizationId);
      if (current !== sequence) return;
      versions = res.versions;
    } catch (e) {
      if (current !== sequence) return;
      loadError = trialError(e, 'Failed to load versions');
    } finally {
      if (current === sequence) loading = false;
    }
  }

  $effect(() => {
    ruleId;
    organizationId;
    untrack(() => {
      versions = [];
      loading = true;
      open = null;
    });
  });

  $effect(() => {
    ruleId;
    organizationId;
    version;
    untrack(() => load());
  });

  async function show(number: number) {
    open = number;
    detail = null;
    detailError = '';
    try {
      const res = await sigmaTestingAPI.getVersion(ruleId, number, organizationId);
      if (open === number) detail = res.version;
    } catch (e) {
      if (open === number) detailError = trialError(e, 'Failed to load the version');
    }
  }

  async function restore() {
    if (!toRestore) return;
    const number = toRestore.version;
    let res;
    try {
      res = await sigmaTestingAPI.restoreVersion(ruleId, number, organizationId);
    } catch (e) {
      toastStore.error(trialError(e, 'Could not restore the version'));
      throw e;
    }
    const { total, failing } = res.samples;
    if (cannotRun(res.rule)) {
      // The server turns off a rule whose text it cannot run, and says why.
      const why = (res.rule.supportProblems ?? []).map((p) => p.message).join(' ');
      toastStore.warning(`Version ${number} restored, but LogTide cannot run this text, so the rule is off. ${why}`.trim());
    } else if (failing > 0) {
      toastStore.warning(
        `Version ${number} restored. ${failing} of ${total} sample logs no longer ${failing === 1 ? 'behaves' : 'behave'} as expected.`,
      );
    } else {
      toastStore.success(`Version ${number} restored`);
    }
    open = null;
    onRestored(res.rule);
    await load();
  }

  const author = (v: SigmaRuleVersion) => (v.author ? v.author.name || 'Unknown user' : 'Not recorded');
</script>

<div class="space-y-3">
  {#if canManage && !editable}
    <p class="text-sm text-muted-foreground">
      {NO_RESTORE[source] ?? 'Only custom rules can be restored.'}
    </p>
  {/if}

  {#if loadError}
    <EmptyState variant="error" title="Could not load versions" description={loadError}>
      {#snippet actions()}
        <Button variant="outline" onclick={load}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if loading}
    <p class="flex items-center gap-2 text-sm text-muted-foreground"><Spinner size="sm" /> Loading versions</p>
  {:else if versions.length === 0}
    <p class="rounded-md border border-dashed border-border p-4 text-center text-sm text-muted-foreground">
      No changes recorded yet. Versions are kept from the first change.
    </p>
  {:else}
    <p class="text-sm text-muted-foreground">The last {MAX_RULE_VERSIONS} versions are kept.</p>
    <ul class="max-h-[32rem] divide-y divide-border overflow-y-auto rounded-md border border-border">
      {#each versions as v (v.version)}
        <li class="space-y-2 p-3">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span class="font-medium">Version {v.version}</span>
            {#if v.current}
              <span class="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium">Current</span>
            {/if}
            <span>{ORIGIN[v.origin]}{v.restoredFrom ? ` from version ${v.restoredFrom}` : ''}</span>
            <span class="text-muted-foreground">{author(v)}</span>
            <span class="text-muted-foreground"><Timestamp value={v.createdAt} precision="minute" /></span>
            {#if v.sourceCommit}
              <span class="font-mono text-xs text-muted-foreground">{v.sourceCommit.slice(0, 8)}</span>
            {/if}
            <span class="ml-auto flex gap-2 max-md:ml-0 max-md:w-full">
              <Button
                variant="outline"
                size="sm"
                class="max-md:h-11"
                aria-expanded={open === v.version}
                aria-label="{open === v.version ? 'Hide' : 'Show'} changes of version {v.version}"
                onclick={() => (open === v.version ? (open = null) : show(v.version))}
              >
                {open === v.version ? 'Hide changes' : 'Show changes'}
              </Button>
              {#if canManage && editable && !v.current}
                <Button
                  variant="outline"
                  size="sm"
                  class="max-md:h-11"
                  aria-label="Restore version {v.version}"
                  onclick={() => {
                    toRestore = v;
                    confirmOpen = true;
                  }}
                >
                  Restore
                </Button>
              {/if}
            </span>
          </div>
          {#if open === v.version}
            {#if detailError}
              <p role="alert" class="text-sm text-destructive-text">
                {detailError}
                <Button variant="outline" size="sm" class="ml-1 h-7 px-2 text-xs max-md:h-11" onclick={() => show(v.version)}>Retry</Button>
              </p>
            {:else if !detail}
              <p class="flex items-center gap-2 text-sm text-muted-foreground"><Spinner size="sm" /> Loading changes</p>
            {:else if detail.previousYaml === null}
              <p class="text-sm text-muted-foreground">This is the oldest version kept, with nothing to compare it to.</p>
              <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
              <pre
                tabindex="0"
                aria-label="Text of version {v.version}"
                class="max-h-96 overflow-auto rounded-md border bg-muted/30 p-3 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{detail.yaml}</pre>
            {:else}
              <YamlDiff before={detail.previousYaml} after={detail.yaml} labels={['Before', 'This version']} />
            {/if}
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

<ConfirmDialog
  bind:open={confirmOpen}
  title="Restore version {toRestore?.version ?? ''}"
  description="The rule takes the text of this version again, with its name, severity and logic. Its state stays as it is, and the restore is kept as a new version."
  confirmLabel="Restore version"
  destructive={false}
  onConfirm={restore}
/>
