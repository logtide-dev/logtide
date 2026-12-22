<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { onMount, onDestroy } from 'svelte';
  import { goto } from '$app/navigation';
  import { authStore } from '$lib/stores/auth';
  import { toastStore } from '$lib/stores/toast';
  import {
    piiMaskingAPI,
    type PiiMaskingRule,
    type PiiAction,
    type PiiPatternType,
    type CreatePiiRuleInput,
    type UpdatePiiRuleInput,
  } from '$lib/api/pii-masking';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import Textarea from '$lib/components/ui/textarea/textarea.svelte';
  import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '$lib/components/ui/card';
  import { Badge } from '$lib/components/ui/badge';
  import { Switch } from '$lib/components/ui/switch';
  import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, SelectField } from '$lib/components/ui/select';
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from '$lib/components/ui/table';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import ReadOnlyNotice from '$lib/components/settings/ReadOnlyNotice.svelte';
  import { organizationStore } from '$lib/stores/organization';
  import { instanceUpgradeEnabled } from '$lib/utils/upgrade-availability';
  import { describeApiError } from '$lib/utils/capability-error';
  import { viewerCanManageOrg } from '$lib/utils/viewer-role';
  import { projectsAPI } from '$lib/api/projects';
  import type { Project } from '@logtide/shared';
  import Spinner from '$lib/components/Spinner.svelte';
  import ShieldAlert from '@lucide/svelte/icons/shield-alert';
  import Plus from '@lucide/svelte/icons/plus';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import FlaskConical from '@lucide/svelte/icons/flask-conical';
  import Lock from '@lucide/svelte/icons/lock';
  import Info from '@lucide/svelte/icons/info';

  let token: string | null = null;
  let currentOrgId = $state<string | null>(null);
  let role = $state<string | null>(null);
  let canEdit = $derived(role === 'owner' || role === 'admin');

  let projects = $state<Project[]>([]);
  // Empty string means "All projects (organization default)".
  let selectedProjectId = $state('');

  let loading = $state(true);
  let rules = $state<PiiMaskingRule[]>([]);

  // Computed rule groups
  // With a project selected the API returns organization rows and project rows. A project
  // row overrides the organization row of the same name, so the shadowed one is hidden.
  let visibleRules = $derived(
    selectedProjectId
      ? rules.filter(
          (r) =>
            r.projectId !== null ||
            !rules.some((o) => o.projectId === selectedProjectId && o.name === r.name)
        )
      : rules
  );
  let contentRules = $derived(visibleRules.filter((r) => r.patternType === 'builtin' || (r.patternType === 'custom' && r.regexPattern)));
  let fieldRules = $derived(visibleRules.filter((r) => r.patternType === 'field_name'));
  let customRules = $derived(visibleRules.filter((r) => r.patternType === 'custom'));

  // Dialog states
  let editDialogOpen = $state(false);
  let deleteDialogOpen = $state(false);
  let testDialogOpen = $state(false);

  // Form state
  let editingRule = $state<PiiMaskingRule | null>(null);
  let isCreating = $state(false);
  let saving = $state(false);
  let deleting = $state(false);

  // Form fields
  let formName = $state('');
  let formDisplayName = $state('');
  let formDescription = $state('');
  let formPatternType = $state<PiiPatternType>('custom');
  let formRegexPattern = $state('');
  let formFieldNames = $state('');
  let formAction = $state<PiiAction>('redact');
  let formPriority = $state(50);
  let formEnabled = $state(true);

  // Track which field rules have expanded field names
  let expandedFieldRules = $state<Set<string>>(new Set());

  function toggleFieldNames(ruleId: string) {
    const next = new Set(expandedFieldRules);
    if (next.has(ruleId)) {
      next.delete(ruleId);
    } else {
      next.add(ruleId);
    }
    expandedFieldRules = next;
  }

  // Test panel state
  let testMessage = $state('User john.doe@example.com logged in from 192.168.1.100 with card 4111-1111-1111-1234');
  let testMetadata = $state('{\n  "password": "secret123",\n  "email": "jane@test.com",\n  "userId": "usr_abc"\n}');
  let testResultMessage = $state('');
  let testResultMetadata = $state('');
  let testMaskedFields = $state<string[]>([]);
  let testing = $state(false);

  const unsubAuthStore = authStore.subscribe((state) => {
    token = state.token;
  });

  const unsubOrgStore = organizationStore.subscribe((state) => {
    currentOrgId = state.currentOrganization?.id ?? null;
    role = state.currentOrganization?.role ?? null;
  });

  onDestroy(() => {
    unsubAuthStore();
    unsubOrgStore();
  });

  let mounted = $state(false);
  let loadedOrgId: string | null = null;

  onMount(() => {
    if (!token) {
      goto('/login');
      return;
    }
    mounted = true;
  });

  // Reload when the current organization changes: settings paths are kept on organization
  // switch, so the project list, scope and rules must follow it.
  $effect(() => {
    const orgId = currentOrgId;
    if (!mounted || !orgId || orgId === loadedOrgId) return;
    loadedOrgId = orgId;
    selectedProjectId = '';
    projects = [];
    projectsAPI
      .getProjects(orgId)
      .then((res) => {
        if (currentOrgId === orgId) projects = res.projects;
      })
      .catch(() => {
        if (currentOrgId === orgId) projects = [];
      });
    void loadRules();
  });

  // Only the newest load may write: an older answer (another project or
  // organization, chosen since) is dropped.
  let loadSeq = 0;
  let formError = $state('');

  const stateOf = (rule: PiiMaskingRule) => ({
    displayName: rule.displayName,
    description: rule.description,
    regexPattern: rule.regexPattern,
    fieldNames: rule.fieldNames,
    action: rule.action,
    enabled: rule.enabled,
    priority: rule.priority,
  });

  // Copying a rule into a new row (a project's override, or the first setting of a
  // built-in one) has no write to refuse, so the rule is read again first.
  async function assertUnchanged(rule: PiiMaskingRule) {
    const fresh = await piiMaskingAPI.listRules(currentOrgId!, selectedProjectId || undefined);
    const now =
      fresh.find((r) => r.name === rule.name && r.projectId === (selectedProjectId || null)) ??
      fresh.find((r) => r.name === rule.name && r.projectId === null);
    if (now && now.id === rule.id && JSON.stringify(stateOf(now)) === JSON.stringify(stateOf(rule))) return;
    const values = now
      ? ` Now: ${now.enabled ? 'on' : 'off'}, action ${now.action}, ${now.regexPattern ? `pattern ${now.regexPattern}` : `field names ${now.fieldNames.join(', ')}`}.`
      : '';
    throw new Error(`This rule was changed since you opened it, so nothing was saved.${values}`);
  }
  let loadFailed = $state(false);

  // The organization rule a project row of the same name sits on top of.
  function organizationRule(rule: PiiMaskingRule): PiiMaskingRule | undefined {
    return rules.find((r) => r.projectId === null && r.name === rule.name && r.id !== rule.id);
  }

  // Ingestion skips a disabled project row, so the organization rule keeps applying.
  function stillMaskedByOrganization(rule: PiiMaskingRule): boolean {
    return !!rule.projectId && !rule.enabled && !!organizationRule(rule)?.enabled;
  }

  const removedNames = $derived.by(() => {
    if (isCreating || !editingRule || formPatternType !== 'field_name') return [];
    const kept = new Set(formFieldNames.split(',').map((f) => f.trim().toLowerCase()));
    return editingRule.fieldNames.filter((f) => !kept.has(f.toLowerCase()));
  });

  // Saving the dialog with the switch off, in a project whose organization has the rule on.
  const offButOrganizationMasks = $derived(
    !formEnabled &&
      !isCreating &&
      !!selectedProjectId &&
      rules.some((r) => r.projectId === null && r.name === editingRule?.name && r.enabled)
  );

  const deleteDescription = $derived.by(() => {
    const name = editingRule?.displayName ?? 'this rule';
    const behind = editingRule?.projectId ? organizationRule(editingRule) : undefined;
    const effect = behind
      ? `This project goes back to the organization rule, which is ${behind.enabled ? 'on' : 'off'}.`
      : editingRule?.projectId
        ? 'New data of this project will no longer be masked by it.'
        : 'New data will no longer be masked by it. A built-in rule goes back to its default, off.';
    return `Delete ${name}? ${effect} Logs already stored do not change. This cannot be undone.`;
  });

  async function loadRules() {
    const orgId = currentOrgId;
    if (!orgId) return;
    const seq = ++loadSeq;
    loading = true;
    loadFailed = false;
    try {
      const loaded = await piiMaskingAPI.listRules(orgId, selectedProjectId || undefined);
      if (seq === loadSeq) rules = loaded;
    } catch (e) {
      if (seq !== loadSeq) return;
      console.error('Failed to load PII masking rules:', e);
      rules = [];
      loadFailed = true;
      toastStore.error('Could not load PII masking rules');
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }

  const scopeOptions = $derived([
    { value: '', label: 'All projects (organization default)' },
    ...projects.map((project) => ({ value: project.id, label: project.name })),
  ]);

  function handleScopeChange(value: string) {
    selectedProjectId = value;
    void loadRules();
  }

  // Rows that must be copied into a new row before changing them: synthetic built-ins, and
  // (with a project selected) organization rows, so a change made "for this project" never
  // rewrites the organization default.
  function needsOverride(rule: PiiMaskingRule): boolean {
    return rule.id.startsWith('builtin:') || (!!selectedProjectId && rule.projectId !== selectedProjectId);
  }

  function isInherited(rule: PiiMaskingRule): boolean {
    return !!selectedProjectId && rule.projectId !== selectedProjectId;
  }

  function overrideInput(rule: PiiMaskingRule, patch: Partial<CreatePiiRuleInput>): CreatePiiRuleInput {
    return {
      name: rule.name,
      displayName: rule.displayName,
      description: rule.description || undefined,
      patternType: rule.patternType,
      regexPattern: rule.regexPattern || undefined,
      fieldNames: rule.fieldNames.length > 0 ? rule.fieldNames : undefined,
      action: rule.action,
      priority: rule.priority,
      enabled: rule.enabled,
      ...(selectedProjectId ? { projectId: selectedProjectId } : {}),
      ...patch,
    };
  }

  function openCreateDialog() {
    formError = '';
    isCreating = true;
    editingRule = null;
    formName = '';
    formDisplayName = '';
    formDescription = '';
    formPatternType = 'custom';
    formRegexPattern = '';
    formFieldNames = '';
    formAction = 'redact';
    formPriority = 50;
    formEnabled = true;
    editDialogOpen = true;
  }

  function openEditDialog(rule: PiiMaskingRule) {
    formError = '';
    isCreating = false;
    editingRule = rule;
    formName = rule.name;
    formDisplayName = rule.displayName;
    formDescription = rule.description || '';
    formPatternType = rule.patternType;
    formRegexPattern = rule.regexPattern || '';
    formFieldNames = rule.fieldNames.join(', ');
    formAction = rule.action;
    formPriority = rule.priority;
    formEnabled = rule.enabled;
    editDialogOpen = true;
  }

  function openDeleteDialog(rule: PiiMaskingRule) {
    editingRule = rule;
    deleteDialogOpen = true;
  }

  async function handleSave() {
    saving = true;
    try {
      const fieldNames = formFieldNames
        .split(',')
        .map((f) => f.trim())
        .filter((f) => f.length > 0);

      if (isCreating) {
        if (!formName || !formDisplayName) {
          toastStore.error('Enter a name and display name');
          saving = false;
          return;
        }

        if (formPatternType === 'custom' && !formRegexPattern.trim()) {
          toastStore.error('Enter a regex pattern for a custom rule');
          saving = false;
          return;
        }

        if (formPatternType === 'field_name' && fieldNames.length === 0) {
          toastStore.error('Enter at least one field name');
          saving = false;
          return;
        }

        await piiMaskingAPI.createRule(currentOrgId!, {
          name: formName,
          displayName: formDisplayName,
          description: formDescription || undefined,
          patternType: formPatternType,
          regexPattern: formRegexPattern || undefined,
          fieldNames: fieldNames.length > 0 ? fieldNames : undefined,
          action: formAction,
          priority: formPriority,
          enabled: formEnabled,
          ...(selectedProjectId ? { projectId: selectedProjectId } : {}),
        });
        toastStore.success('Rule created');
      } else if (editingRule) {
        if (formPatternType === 'field_name' && fieldNames.length === 0) {
          toastStore.error('Enter at least one field name');
          saving = false;
          return;
        }

        // Only what was edited here is written, so a change made elsewhere stays.
        const changes: UpdatePiiRuleInput = {
          ...(formDisplayName !== editingRule.displayName && { displayName: formDisplayName }),
          ...(formDescription !== (editingRule.description ?? '') && { description: formDescription }),
          ...(formRegexPattern !== (editingRule.regexPattern ?? '') && formRegexPattern && { regexPattern: formRegexPattern }),
          ...(formFieldNames !== editingRule.fieldNames.join(', ') && fieldNames.length > 0 && { fieldNames }),
          ...(formAction !== editingRule.action && { action: formAction }),
          ...(formPriority !== editingRule.priority && { priority: formPriority }),
          ...(formEnabled !== editingRule.enabled && { enabled: formEnabled }),
        };
        if (Object.keys(changes).length === 0) {
          editDialogOpen = false;
          saving = false;
          return;
        }

        // Built-ins have no row yet, and inherited organization rows must not be rewritten
        // from a project view: both create a new row (a project row when a project is selected).
        if (needsOverride(editingRule)) {
          await assertUnchanged(editingRule);
          await piiMaskingAPI.createRule(currentOrgId!, {
            name: editingRule.name,
            displayName: formDisplayName,
            description: formDescription || undefined,
            patternType: editingRule.patternType,
            regexPattern: formRegexPattern || undefined,
            fieldNames: fieldNames.length > 0 ? fieldNames : undefined,
            action: formAction,
            priority: formPriority,
            enabled: formEnabled,
            ...(selectedProjectId ? { projectId: selectedProjectId } : {}),
          });
        } else {
          await piiMaskingAPI.updateRule(currentOrgId!, editingRule.id, {
            ...changes,
            expected: stateOf(editingRule),
          });
        }
        toastStore.success('Rule updated');
      }

      editDialogOpen = false;
      await loadRules();
    } catch (e) {
      const msg = describeApiError(e, viewerCanManageOrg(), instanceUpgradeEnabled(), 'Could not save rule');
      toastStore.error(msg);
      if (!isCreating) {
        // It may be refused because the rule changed: the message stays, the list catches up.
        formError = msg;
        await loadRules();
      }
    } finally {
      saving = false;
    }
  }

  async function handleDelete() {
    if (!editingRule || editingRule.id.startsWith('builtin:') || isInherited(editingRule)) return;

    deleting = true;
    try {
      await piiMaskingAPI.deleteRule(currentOrgId!, editingRule.id);
      toastStore.success('Rule deleted');
      deleteDialogOpen = false;
      editingRule = null;
      await loadRules();
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Could not delete rule';
      toastStore.error(msg);
    } finally {
      deleting = false;
    }
  }

  async function handleToggleEnabled(rule: PiiMaskingRule) {
    try {
      if (needsOverride(rule)) {
        await assertUnchanged(rule);
        await piiMaskingAPI.createRule(currentOrgId!, overrideInput(rule, { enabled: !rule.enabled }));
        // The override is a new row with a new ID, need full reload
        await loadRules();
      } else {
        await piiMaskingAPI.updateRule(currentOrgId!, rule.id, { enabled: !rule.enabled });
        // Update locally to avoid full page refresh
        rules = rules.map((r) => r.id === rule.id ? { ...r, enabled: !r.enabled } : r);
      }
      if (!rule.enabled) {
        toastStore.success(`${rule.displayName} enabled`);
      } else if (selectedProjectId && rules.some((r) => r.projectId === null && r.name === rule.name && r.enabled)) {
        toastStore.warning(
          `${rule.displayName} is off for this project, but the organization rule still masks it. Turn it off under All projects to stop that.`
        );
      } else {
        toastStore.warning(`${rule.displayName} disabled. New data is no longer masked by it.`);
      }
    } catch (e) {
      const msg = describeApiError(e, viewerCanManageOrg(), instanceUpgradeEnabled(), 'Could not update rule');
      toastStore.error(msg);
      await loadRules();
    }
  }

  async function handleActionChange(rule: PiiMaskingRule, newAction: PiiAction) {
    try {
      if (needsOverride(rule)) {
        await assertUnchanged(rule);
        await piiMaskingAPI.createRule(currentOrgId!, overrideInput(rule, { action: newAction }));
        // The override is a new row with a new ID, need full reload
        await loadRules();
      } else {
        await piiMaskingAPI.updateRule(currentOrgId!, rule.id, { action: newAction });
        // Update locally to avoid full page refresh
        rules = rules.map((r) => r.id === rule.id ? { ...r, action: newAction } : r);
      }
      toastStore.success(`${rule.displayName} set to ${newAction}`);
    } catch (e) {
      const msg = describeApiError(e, viewerCanManageOrg(), instanceUpgradeEnabled(), 'Could not update action');
      toastStore.error(msg);
      await loadRules();
    }
  }

  async function handleTestMasking() {
    testing = true;
    testResultMessage = '';
    testResultMetadata = '';
    testMaskedFields = [];

    try {
      let metadata: Record<string, unknown> | undefined;
      if (testMetadata.trim()) {
        try {
          metadata = JSON.parse(testMetadata);
        } catch {
          toastStore.error('Invalid JSON in metadata field');
          testing = false;
          return;
        }
      }

      const result = await piiMaskingAPI.testMasking(
        currentOrgId!,
        testMessage || undefined,
        metadata,
        selectedProjectId || undefined
      );

      testResultMessage = result.message || '';
      testResultMetadata = result.metadata ? JSON.stringify(result.metadata, null, 2) : '';
      testMaskedFields = result.maskedFields;

      if (result.maskedFields.length === 0) {
        toastStore.info('No PII detected. Make sure you have enabled rules.');
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Test failed';
      toastStore.error(msg);
    } finally {
      testing = false;
    }
  }

  const actionLabels: Record<PiiAction, string> = {
    mask: 'Mask',
    redact: 'Redact',
    hash: 'Hash',
  };

  const actionDialogLabels: Record<PiiAction, string> = {
    mask: 'Mask (partial)',
    redact: 'Redact (full)',
    hash: 'Hash (SHA-256)',
  };

  const patternTypeLabels: Record<PiiPatternType, string> = {
    custom: 'Custom regex',
    field_name: 'Field names',
    builtin: 'Built-in',
  };

  function getActionBadgeVariant(action: PiiAction): 'default' | 'secondary' | 'outline' {
    if (action === 'redact') return 'default';
    if (action === 'mask') return 'secondary';
    return 'outline';
  }
</script>

<svelte:head>
  <title>PII masking - LogTide</title>
</svelte:head>

{#snippet loadError()}
  <div class="flex flex-wrap items-center gap-3 py-4" role="alert">
    <p class="text-sm text-destructive-text">Could not load the masking rules.</p>
    <Button variant="outline" size="sm" onclick={() => loadRules()}>Retry</Button>
  </div>
{/snippet}

<PageHeader
  title="PII masking"
  appliesTo="organization"
  description="Mask sensitive values in logs and spans before they are stored."
/>

<div class="space-y-6">
  {#if !canEdit}
    <ReadOnlyNotice what="PII masking rules" />
  {/if}

  <div
    class="rounded-md border border-border bg-muted/40 px-4 py-3 text-sm"
    data-testid="pii-callouts"
  >
    <div class="mb-2 flex items-center gap-2 font-medium">
      <Info class="h-4 w-4" aria-hidden="true" />
      How masking works
    </div>
    <ul class="list-disc space-y-1 pl-5 text-muted-foreground">
      <li>Rules apply to new data only. Existing logs are not changed.</li>
      <li>Rules also cover trace spans.</li>
      <li>A change usually applies at once, and always within 5 minutes.</li>
      <li>
        Records whose masking fails are rejected and reported in the ingest response
        (<code class="font-mono text-xs">rejected</code>), never stored unmasked.
      </li>
    </ul>
  </div>

  <div class="flex flex-wrap items-center gap-3">
    <Label for="pii-scope">Applies to:</Label>
    <SelectField
      id="pii-scope"
      class="w-64"
      value={selectedProjectId}
      onValueChange={handleScopeChange}
      options={scopeOptions}
    />
  </div>

  <!-- Content Patterns -->
  <Card>
    <CardHeader>
      <div class="flex items-center justify-between">
        <div>
          <CardTitle class="flex items-center gap-2">
            Content patterns
          </CardTitle>
          <CardDescription>
            Regex-based detection of PII in log messages and metadata values
          </CardDescription>
        </div>
        {#if canEdit}
          <Button {@attach shortcutKey(PAGE_KEYS.create, 'New masking rule')} onclick={openCreateDialog} class="gap-2">
            <Plus class="w-4 h-4" />
            Add rule
          </Button>
        {/if}
      </div>
    </CardHeader>
    <CardContent>
      {#if loading}
        <div class="flex items-center justify-center py-8">
          <Spinner size="md" />
          <span class="ml-2 text-sm text-muted-foreground">Loading rules...</span>
        </div>
      {:else if loadFailed}
        {@render loadError()}
      {:else}
        <div class="rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Rule</TableHead>
                <TableHead>Pattern</TableHead>
                <TableHead>Scope</TableHead>
                <TableHead>Action</TableHead>
                <TableHead>Enabled</TableHead>
                {#if canEdit}
                  <TableHead class="w-[80px]">Actions</TableHead>
                {/if}
              </TableRow>
            </TableHeader>
            <TableBody>
              {#each contentRules as rule}
                <TableRow class={rule.isBuiltIn && rule.id.startsWith('builtin:') ? 'bg-muted/30' : ''}>
                  <TableCell>
                    <div>
                      <div class="font-medium flex items-center gap-2">
                        {rule.displayName}
                        {#if rule.isBuiltIn && rule.id.startsWith('builtin:')}
                          <Lock class="w-3 h-3 text-muted-foreground" />
                        {/if}
                        {#if rule.patternType === 'custom'}
                          <Badge variant="outline" class="text-xs">Custom</Badge>
                        {/if}
                      </div>
                      {#if rule.description}
                        <div class="text-xs text-muted-foreground mt-0.5">{rule.description}</div>
                      {/if}
                      {#if stillMaskedByOrganization(rule)}
                        <div class="text-xs text-warning-text mt-0.5">Off here, but still masked by the organization rule.</div>
                      {/if}
                    </div>
                  </TableCell>
                  <TableCell>
                    {#if rule.regexPattern}
                      <code class="text-xs bg-muted px-2 py-1 rounded max-w-[200px] truncate block">
                        {rule.regexPattern}
                      </code>
                    {:else}
                      <span class="text-xs text-muted-foreground">-</span>
                    {/if}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" class="text-xs" data-testid="rule-scope">
                      {rule.projectId ? 'Project' : 'Organization'}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Select
                      type="single"
                      disabled={!canEdit}
                      value={rule.action}
                      onValueChange={(v) => { if (v) handleActionChange(rule, v as PiiAction); }}
                    >
                      <SelectTrigger class="w-[100px] h-8">
                        <SelectValue>{actionLabels[rule.action]}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="mask">Mask</SelectItem>
                        <SelectItem value="redact">Redact</SelectItem>
                        <SelectItem value="hash">Hash</SelectItem>
                      </SelectContent>
                    </Select>
                  </TableCell>
                  <TableCell>
                    <Switch
                      checked={rule.enabled}
                      disabled={!canEdit}
                      aria-label={`Enable ${rule.displayName}`}
                      onCheckedChange={() => handleToggleEnabled(rule)}
                    />
                  </TableCell>
                  {#if canEdit}
                    <TableCell>
                      <div class="flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="icon"
                          class="h-8 w-8"
                          onclick={() => openEditDialog(rule)}
                          title="Edit rule"
                          aria-label={`Edit ${rule.displayName}`}
                        >
                          <Pencil class="w-4 h-4" />
                        </Button>
                        {#if !rule.id.startsWith('builtin:') && !isInherited(rule)}
                          <Button
                            variant="ghost"
                            size="icon"
                            class="h-8 w-8 text-destructive hover:text-destructive"
                            onclick={() => openDeleteDialog(rule)}
                            title="Delete rule"
                            aria-label={`Delete ${rule.displayName}`}
                          >
                            <Trash2 class="w-4 h-4" />
                          </Button>
                        {/if}
                      </div>
                    </TableCell>
                  {/if}
                </TableRow>
              {/each}
            </TableBody>
          </Table>
        </div>
      {/if}
    </CardContent>
  </Card>

  <!-- Sensitive Field Names (Phase 2) -->
  <Card>
    <CardHeader>
      <CardTitle class="flex items-center gap-2">
        <Lock class="w-4 h-4" />
        Sensitive field names
      </CardTitle>
      <CardDescription>
        Automatically mask values of metadata fields with sensitive names (password, token, secret, etc.)
      </CardDescription>
    </CardHeader>
    <CardContent>
      {#if loading}
        <div class="flex items-center justify-center py-8">
          <Spinner size="md" />
        </div>
      {:else if loadFailed}
        {@render loadError()}
      {:else if fieldRules.length === 0}
        <p class="text-sm text-muted-foreground py-4">No field name rules configured.</p>
      {:else}
        {#each fieldRules as rule}
          <div class="flex items-center justify-between p-4 rounded-lg border">
            <div class="flex-1">
              <div class="font-medium flex items-center gap-2">
                {rule.displayName}
                {#if rule.id.startsWith('builtin:')}
                  <Lock class="w-3 h-3 text-muted-foreground" />
                {/if}
              </div>
              {#if rule.description}
                <p class="text-xs text-muted-foreground mt-1">{rule.description}</p>
              {/if}
              {#if stillMaskedByOrganization(rule)}
                <p class="text-xs text-warning-text mt-1">Off here, but still masked by the organization rule.</p>
              {/if}
              <div class="flex flex-wrap gap-1 mt-2">
                {#each expandedFieldRules.has(rule.id) ? rule.fieldNames : rule.fieldNames.slice(0, 10) as field}
                  <Badge variant="outline" class="text-xs font-mono">{field}</Badge>
                {/each}
                {#if rule.fieldNames.length > 10}
                  <button
                    type="button"
                    class="text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                    onclick={() => toggleFieldNames(rule.id)}
                  >
                    {expandedFieldRules.has(rule.id) ? 'show less' : `+${rule.fieldNames.length - 10} more`}
                  </button>
                {/if}
              </div>
            </div>
            <div class="flex items-center gap-4 ml-4">
              <Badge variant="outline" class="text-xs" data-testid="rule-scope">
                {rule.projectId ? 'Project' : 'Organization'}
              </Badge>
              <Select
                type="single"
                disabled={!canEdit}
                value={rule.action}
                onValueChange={(v) => { if (v) handleActionChange(rule, v as PiiAction); }}
              >
                <SelectTrigger class="w-[100px] h-8">
                  <SelectValue>{actionLabels[rule.action]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="mask">Mask</SelectItem>
                  <SelectItem value="redact">Redact</SelectItem>
                  <SelectItem value="hash">Hash</SelectItem>
                </SelectContent>
              </Select>
              <Switch
                checked={rule.enabled}
                disabled={!canEdit}
                aria-label={`Enable ${rule.displayName}`}
                onCheckedChange={() => handleToggleEnabled(rule)}
              />
              {#if canEdit}
                <div class="flex items-center gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    class="h-8 w-8"
                    onclick={() => openEditDialog(rule)}
                    title="Edit rule"
                    aria-label={`Edit ${rule.displayName}`}
                  >
                    <Pencil class="w-4 h-4" />
                  </Button>
                  {#if !rule.id.startsWith('builtin:') && !isInherited(rule)}
                    <Button
                      variant="ghost"
                      size="icon"
                      class="h-8 w-8 text-destructive hover:text-destructive"
                      onclick={() => openDeleteDialog(rule)}
                      title="Delete rule"
                      aria-label={`Delete ${rule.displayName}`}
                    >
                      <Trash2 class="w-4 h-4" />
                    </Button>
                  {/if}
                </div>
              {/if}
            </div>
          </div>
        {/each}
      {/if}
    </CardContent>
  </Card>

  <!-- Test Panel -->
  <Card>
    <CardHeader>
      <CardTitle class="flex items-center gap-2">
        <FlaskConical class="w-4 h-4" />
        Test masking
      </CardTitle>
      <CardDescription>
        Preview how your enabled rules mask sample data
      </CardDescription>
    </CardHeader>
    <CardContent>
      <div class="space-y-4">
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div class="space-y-4">
            <div class="space-y-2">
              <Label for="test-message">Sample message</Label>
              <Textarea
                id="test-message"
                bind:value={testMessage}
                disabled={testing}
                rows={3}
                class="font-mono text-sm"
                placeholder="Enter a log message with PII..."
              />
            </div>
            <div class="space-y-2">
              <Label for="test-metadata">Sample metadata (JSON)</Label>
              <Textarea
                id="test-metadata"
                bind:value={testMetadata}
                disabled={testing}
                rows={5}
                class="font-mono text-sm"
                placeholder={'{"password": "secret", "email": "user@example.com"}'}
              />
            </div>
            <Button onclick={handleTestMasking} disabled={testing} class="w-full gap-2">
              <FlaskConical class="w-4 h-4" />
              {testing ? 'Testing...' : 'Test masking'}
            </Button>
          </div>

          <div class="space-y-4">
            {#if testResultMessage || testResultMetadata}
              <div class="space-y-2">
                <Label>Masked message</Label>
                <div class="bg-muted rounded-md p-3 font-mono text-sm whitespace-pre-wrap min-h-[60px]">
                  {testResultMessage || '(empty)'}
                </div>
              </div>
              <div class="space-y-2">
                <Label>Masked metadata</Label>
                <div class="bg-muted rounded-md p-3 font-mono text-sm whitespace-pre-wrap min-h-[80px]">
                  {testResultMetadata || '(empty)'}
                </div>
              </div>
              {#if testMaskedFields.length > 0}
                <div class="space-y-2">
                  <Label>Masked fields ({testMaskedFields.length})</Label>
                  <div class="flex flex-wrap gap-1">
                    {#each testMaskedFields as field}
                      <Badge variant="secondary" class="text-xs font-mono">{field}</Badge>
                    {/each}
                  </div>
                </div>
              {/if}
            {:else}
              <div class="flex items-center justify-center h-full text-muted-foreground text-sm">
                Click "Test masking" to preview results
              </div>
            {/if}
          </div>
        </div>
      </div>
    </CardContent>
  </Card>
</div>

<!-- Create/Edit Rule Dialog -->
<Dialog bind:open={editDialogOpen}>
  <DialogContent class="max-w-lg">
    <DialogHeader>
      <DialogTitle>{isCreating ? 'Create custom rule' : 'Edit rule'}</DialogTitle>
      <DialogDescription>
        {isCreating
          ? 'Define a custom PII masking rule with a regex pattern or field names.'
          : 'Changes apply to new data only. Logs already stored do not change.'}
      </DialogDescription>
    </DialogHeader>

    <form onsubmit={(e) => { e.preventDefault(); handleSave(); }} class="space-y-4">
      {#if isCreating}
        <div class="space-y-2">
          <Label for="rule-name">Name *</Label>
          <Input
            id="rule-name"
            type="text"
            placeholder="custom_id_pattern"
            bind:value={formName}
            disabled={saving}
            required
          />
          <p class="text-xs text-muted-foreground">
            Lowercase letters, numbers, and underscores only.
          </p>
        </div>
      {/if}

      <div class="space-y-2">
        <Label for="rule-display-name">Display name *</Label>
        <Input
          id="rule-display-name"
          type="text"
          placeholder="Custom ID Pattern"
          bind:value={formDisplayName}
          disabled={saving}
          required
        />
      </div>

      <div class="space-y-2">
        <Label for="rule-description">Description</Label>
        <Textarea
          id="rule-description"
          placeholder="Describe what this rule detects..."
          bind:value={formDescription}
          disabled={saving}
          rows={2}
        />
      </div>

      {#if isCreating}
        <div class="space-y-2">
          <Label>Rule type</Label>
          <Select
            type="single"
            value={formPatternType}
            onValueChange={(v) => { if (v) formPatternType = v as PiiPatternType; }}
          >
            <SelectTrigger>
              <SelectValue>{patternTypeLabels[formPatternType]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="custom">Custom regex</SelectItem>
              <SelectItem value="field_name">Field names</SelectItem>
            </SelectContent>
          </Select>
        </div>
      {/if}

      {#if formPatternType === 'custom' || formPatternType === 'builtin'}
        <div class="space-y-2">
          <Label for="rule-regex">Regex pattern</Label>
          <Input
            id="rule-regex"
            type="text"
            placeholder="\b[A-Z]{2}-\d{6}\b"
            bind:value={formRegexPattern}
            disabled={saving}
            class="font-mono text-sm"
          />
        </div>
      {/if}

      {#if formPatternType === 'field_name'}
        <div class="space-y-2">
          <Label for="rule-fields">Field names</Label>
          <Input
            id="rule-fields"
            type="text"
            placeholder="custom_secret, my_token, private_data"
            bind:value={formFieldNames}
            disabled={saving}
          />
          <p class="text-xs text-muted-foreground">
            Comma-separated list of metadata field names to mask.
          </p>
          {#if removedNames.length > 0}
            <p class="text-sm text-warning-text" role="status">
              New values of {removedNames.join(', ')} will be stored unmasked, unless another rule covers them.
            </p>
          {/if}
        </div>
      {/if}

      <div class="grid grid-cols-2 gap-4">
        <div class="space-y-2">
          <Label>Masking action</Label>
          <Select
            type="single"
            value={formAction}
            onValueChange={(v) => { if (v) formAction = v as PiiAction; }}
          >
            <SelectTrigger>
              <SelectValue>{actionDialogLabels[formAction]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="mask">Mask (partial)</SelectItem>
              <SelectItem value="redact">Redact (full)</SelectItem>
              <SelectItem value="hash">Hash (SHA-256)</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div class="space-y-2">
          <Label>Priority</Label>
          <Input
            type="number"
            min={1}
            max={1000}
            bind:value={formPriority}
            disabled={saving}
          />
        </div>
      </div>

      <div class="space-y-2">
        <Label>Enabled</Label>
        <div class="flex items-center gap-2">
          <Switch bind:checked={formEnabled} disabled={saving} />
          <span class="text-sm">{formEnabled ? 'Active' : 'Disabled'}</span>
        </div>
        {#if offButOrganizationMasks}
          <p class="text-sm text-warning-text" role="status">
            Off for this project has no effect: the organization rule still masks this project. Turn it off
            under All projects to stop that.
          </p>
        {:else if !formEnabled && editingRule?.enabled && !isCreating}
          <p class="text-sm text-warning-text" role="status">
            With this rule off, new data it covered is stored unmasked.
          </p>
        {/if}
      </div>

      {#if formError}
        <p class="text-sm text-destructive-text" role="alert">{formError}</p>
      {/if}

      <DialogFooter>
        <Button type="button" variant="outline" onclick={() => editDialogOpen = false} disabled={saving}>
          Cancel
        </Button>
        <Button {@attach shortcutKey(PAGE_KEYS.save, 'Save')} type="submit" disabled={saving}>
          {saving ? 'Saving...' : isCreating ? 'Create rule' : 'Save changes'}
        </Button>
      </DialogFooter>
    </form>
  </DialogContent>
</Dialog>

<!-- Delete confirmation -->
<ConfirmDialog
  bind:open={deleteDialogOpen}
  title="Delete rule"
  description={deleteDescription}
  confirmLabel="Delete rule"
  busy={deleting}
  onConfirm={handleDelete}
/>
