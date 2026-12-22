<script lang="ts">
    import { formatDateShort } from '$lib/utils/datetime';
    import { sigmaAPI, type SyncResult } from "$lib/api/sigma";
    import type { SigmaHQSource } from "@logtide/shared";
    import { toastStore } from "$lib/stores/toast";
    import { checklistStore } from "$lib/stores/checklist";
    import * as Dialog from "$lib/components/ui/dialog";
    import Button from "$lib/components/ui/button/button.svelte";
    import Label from "$lib/components/ui/label/label.svelte";
    import SigmaTreeMultiSelect from "$lib/components/SigmaTreeMultiSelect.svelte";
    import { ChannelSelector } from "$lib/components/notification-channels";
    import Download from "@lucide/svelte/icons/download";
    import Loader2 from "@lucide/svelte/icons/loader-2";
    import CheckCircle from "@lucide/svelte/icons/check-circle";
    import AlertCircle from "@lucide/svelte/icons/alert-circle";

    interface Props {
        open: boolean;
        organizationId: string;
        onOpenChange?: (open: boolean) => void;
        onSuccess?: () => void;
    }

    let {
        open = $bindable(),
        organizationId,
        onOpenChange,
        onSuccess,
    }: Props = $props();

    let syncing = $state(false);
    let syncResult = $state<SyncResult | null>(null);
    let selectedCategories = $state<string[]>([]);
    let selectedRules = $state<string[]>([]);
    let selectedChannelIds = $state<string[]>([]);

    // Where the rules come from. Without an answer the dialog works as before.
    let source = $state<SigmaHQSource | null>(null);
    const noPackage = $derived(source !== null && source.releases.length === 0);
    const publishedOn = $derived.by(() => {
        const at = source?.releases[0]?.publishedAt;
        return at ? formatDateShort(at) : null;
    });

    $effect(() => {
        if (!open || !organizationId) return;
        let current = true;
        source = null;
        sigmaAPI.getSigmaHQ(organizationId).then(
            (answer) => {
                if (current) source = answer.sigmahq;
            },
            () => {},
        );
        return () => {
            current = false;
        };
    });

    // Test unless the organization chose otherwise under Rule sources.
    const startState = $derived(source?.initialState ?? "test");
    const STARTS = {
        test: "New rules start in Test: they record what they find, open no incident and notify nobody until you promote them to Production.",
        production: "New rules start in Production: they open incidents and notify from the first match.",
        draft: "New rules start as drafts: they do not run and notify nobody until you move them on.",
        off: "New rules start switched off: they do not run and notify nobody until you switch them on.",
    };

    function handleSelectionChange(selection: {
        categories: string[];
        rules: string[];
    }) {
        selectedCategories = selection.categories;
        selectedRules = selection.rules;
    }

    async function handleSync() {
        syncing = true;
        syncResult = null;

        try {
            const result = await sigmaAPI.syncFromSigmaHQ({
                organizationId,
                selection: {
                    categories: selectedCategories,
                    rules: selectedRules,
                },
                autoCreateAlerts: false, // Never create alert rules for Sigma rules
                channelIds: selectedChannelIds.length > 0 ? selectedChannelIds : undefined,
            });

            syncResult = result;

            if (result.success) {
                toastStore.success(
                    `Sync completed: ${result.imported} imported, ${result.skipped} skipped, ${result.failed} failed`,
                );

                // Mark checklist item as complete if any rules were imported
                if (result.imported > 0) {
                    checklistStore.completeItem('import-sigma-rule');
                }

                onSuccess?.();
            } else {
                toastStore.error("Sync failed");
            }
        } catch (e) {
            toastStore.error(e instanceof Error ? e.message : "Sync failed");
        } finally {
            syncing = false;
        }
    }

    function handleClose() {
        open = false;
        syncResult = null;
        selectedCategories = [];
        selectedRules = [];
        selectedChannelIds = [];
        if (onOpenChange) onOpenChange(false);
    }
</script>

<Dialog.Root
    {open}
    onOpenChange={(o) => {
        open = o;
        if (onOpenChange) onOpenChange(o);
    }}
>
    <Dialog.Content class="max-w-2xl max-h-[90vh] overflow-y-auto">
        <Dialog.Header>
            <Dialog.Title class="flex items-center gap-2">
                <Download class="w-5 h-5" />
                Sync from SigmaHQ
            </Dialog.Title>
            <Dialog.Description>
                Import Sigma rules from the official SigmaHQ repository (2000+
                rules)
            </Dialog.Description>
        </Dialog.Header>

        {#if !syncResult}
            <div class="space-y-6 py-4">
                {#if source}
                    <div class="space-y-1 text-sm" data-testid="sigmahq-source">
                        {#if noPackage}
                            <p class="rounded-md bg-warning/15 p-3 text-warning-text">
                                This server has no SigmaHQ package yet, so the rules below can be read but not
                                imported. It is downloaded from github.com: check that the server can reach it.
                                Rules you write or paste work as always.
                            </p>
                        {:else}
                            <p class="text-muted-foreground">
                                SigmaHQ release <span class="font-mono text-xs">{source.releases[0].tag}</span>{publishedOn
                                    ? `, published on ${publishedOn}`
                                    : ""}.
                            </p>
                        {/if}
                        {#if source.newerThanRelease > 0}
                            <p class="text-muted-foreground">
                                {source.newerThanRelease === 1
                                    ? "1 of your rules is newer than this release. It stays as it is"
                                    : `${source.newerThanRelease} of your rules are newer than this release. They stay as they are`}
                                until SigmaHQ publishes a newer one.
                            </p>
                        {/if}
                        {#if source.problem && !noPackage}
                            <p class="text-warning-text">{source.problem.message}</p>
                        {/if}
                    </div>
                {/if}
                <div class="space-y-2">
                    <Label>Select rules to import</Label>
                    <p class="text-xs text-muted-foreground">
                        Select individual rules or entire categories. Search to
                        quickly find specific rules.
                    </p>
                    <SigmaTreeMultiSelect
                        onSelectionChange={handleSelectionChange}
                    />
                </div>

                <div class="rounded-md bg-info/10 p-3 text-sm text-info-text" data-testid="sync-start-state">
                    <p class="font-medium">{STARTS[startState]}</p>
                    <p class="mt-1 text-xs">
                        Rules you already have keep their state. Choose the state of new ones under
                        <a href="/dashboard/security/rules/sources" class="underline underline-offset-2">Rule sources</a>.
                    </p>
                </div>

                <div class="space-y-2">
                    <Label>Notification channels (optional)</Label>
                    <ChannelSelector
                        selectedIds={selectedChannelIds}
                        onSelectionChange={(ids) => (selectedChannelIds = ids)}
                        disabled={syncing}
                        placeholder="Select channels"
                    />
                    <p class="text-xs text-muted-foreground">
                        These channels are told about matches of rules in Production. Leave blank to send no notifications.
                    </p>
                </div>
            </div>

            <Dialog.Footer>
                <Button
                    variant="outline"
                    onclick={handleClose}
                    disabled={syncing}
                >
                    Cancel
                </Button>
                <Button
                    onclick={handleSync}
                    disabled={syncing ||
                        noPackage ||
                        (selectedCategories.length === 0 &&
                            selectedRules.length === 0)}
                >
                    {#if syncing}
                        <Loader2 class="w-4 h-4 mr-2 animate-spin" />
                        Syncing
                    {:else}
                        <Download class="w-4 h-4 mr-2" />
                        Import {selectedCategories.length +
                            selectedRules.length} item{selectedCategories.length +
                            selectedRules.length ===
                        1
                            ? ""
                            : "s"}
                    {/if}
                </Button>
            </Dialog.Footer>
        {:else}
            <div class="space-y-4 py-4">
                <p class="text-sm">
                    <a href="/dashboard/security/rules/sync-results" class="underline underline-offset-2">
                        See the full result
                    </a>: every error and warning, and the rules that cannot run.
                </p>
                <div class="flex items-center gap-3">
                    {#if syncResult.success}
                        <CheckCircle class="w-8 h-8 text-success-text" aria-hidden="true" />
                        <div>
                            <h3 class="font-semibold text-lg">
                                Sync completed
                            </h3>
                            <p class="text-sm text-muted-foreground">
                                Release: <span class="font-mono text-xs"
                                    >{syncResult.commitHash || "-"}</span
                                >
                            </p>
                        </div>
                    {:else}
                        <AlertCircle class="w-8 h-8 text-destructive-text" aria-hidden="true" />
                        <div>
                            <h3 class="font-semibold text-lg">Sync failed</h3>
                        </div>
                    {/if}
                </div>

                <div class="grid grid-cols-3 gap-4">
                    <div class="p-3 border rounded-md text-center">
                        <div class="text-2xl font-bold text-success-text">
                            {syncResult.imported}
                        </div>
                        <div class="text-xs text-muted-foreground">
                            Imported
                        </div>
                    </div>
                    <div class="p-3 border rounded-md text-center">
                        <div class="text-2xl font-bold text-warning-text">
                            {syncResult.skipped}
                        </div>
                        <div class="text-xs text-muted-foreground">Skipped</div>
                    </div>
                    <div class="p-3 border rounded-md text-center">
                        <div class="text-2xl font-bold text-destructive-text">
                            {syncResult.failed}
                        </div>
                        <div class="text-xs text-muted-foreground">Failed</div>
                    </div>
                </div>

                {#if syncResult.warnings.length > 0}
                    <div class="space-y-2">
                        <h4 class="font-medium text-sm">
                            Warnings ({syncResult.warnings.length})
                        </h4>
                        <div class="max-h-32 overflow-y-auto space-y-1">
                            {#each syncResult.warnings.slice(0, 5) as warning}
                                <div
                                    class="text-xs bg-warning/15 text-warning-text p-2 rounded"
                                >
                                    {warning}
                                </div>
                            {/each}
                            {#if syncResult.warnings.length > 5}
                                <p class="text-xs text-muted-foreground">
                                    and {syncResult.warnings.length - 5} more
                                </p>
                            {/if}
                        </div>
                    </div>
                {/if}

                {#if syncResult.errors.length > 0}
                    <div class="space-y-2">
                        <h4 class="font-medium text-sm">
                            Errors ({syncResult.errors.length})
                        </h4>
                        <div class="max-h-32 overflow-y-auto space-y-1">
                            {#each syncResult.errors.slice(0, 5) as error}
                                <div
                                    class="text-xs bg-destructive/15 text-destructive-text p-2 rounded font-mono"
                                >
                                    <strong>{error.rule}:</strong>
                                    {error.error}
                                </div>
                            {/each}
                            {#if syncResult.errors.length > 5}
                                <p class="text-xs text-muted-foreground">
                                    and {syncResult.errors.length - 5} more
                                </p>
                            {/if}
                        </div>
                    </div>
                {/if}
            </div>

            <Dialog.Footer>
                <Button onclick={handleClose}>Close</Button>
            </Dialog.Footer>
        {/if}
    </Dialog.Content>
</Dialog.Root>
