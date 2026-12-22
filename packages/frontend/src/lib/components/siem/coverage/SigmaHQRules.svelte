<script lang="ts">
	import { untrack } from 'svelte';
	import type { SigmaHQTechniqueRules } from '@logtide/shared';
	import { getSigmaHQForTechnique } from '$lib/api/siem';
	import { sigmaAPI, type SyncSigmaParams } from '$lib/api/sigma';
	import { toastStore } from '$lib/stores/toast';
	import Button from '$lib/components/ui/button/button.svelte';
	import { Checkbox } from '$lib/components/ui/checkbox';

	interface Props {
		organizationId: string;
		technique: string;
		/** Owners and admins import; members only look. */
		canManage: boolean;
		onImported: () => void;
	}

	let { organizationId, technique, canManage, onImported }: Props = $props();

	const PAGE = 10;
	let data = $state<SigmaHQTechniqueRules | null>(null);
	let failed = $state('');
	let importError = $state('');
	/** What the last import could not switch on. */
	let leftOff = $state('');
	let selected = $state<string[]>([]);
	let shown = $state(PAGE);
	let importing = $state(false);
	let sequence = 0;

	const missing = $derived(data ? data.rules.filter((r) => !r.imported) : []);
	const canImport = $derived(canManage && !!data?.importable);
	const n = (value: number) => value.toLocaleString('en-US');

	async function load() {
		const current = ++sequence;
		failed = '';
		try {
			const result = await getSigmaHQForTechnique(organizationId, technique);
			if (current === sequence) data = result;
		} catch (e) {
			if (current === sequence) failed = e instanceof Error ? e.message : 'Could not load the SigmaHQ rules';
		}
	}

	$effect(() => {
		void [organizationId, technique];
		untrack(() => {
			data = null;
			selected = [];
			shown = PAGE;
			importError = '';
			leftOff = '';
			void load();
		});
	});

	function toggle(path: string, on: boolean) {
		selected = on ? [...selected, path] : selected.filter((p) => p !== path);
	}

	async function importSelected() {
		importing = true;
		importError = '';
		leftOff = '';
		const request: SyncSigmaParams & { initialState: 'test' } = {
			organizationId,
			selection: { rules: selected },
			autoCreateAlerts: false,
			initialState: 'test',
		};
		try {
			const result = await sigmaAPI.syncFromSigmaHQ(request);
			// The server warns once for each rule it had to add switched off.
			const off = result.warnings.filter((w) => w.includes('Added switched off')).length;
			const rules = `${n(result.imported)} ${result.imported === 1 ? 'rule' : 'rules'}`;
			const done = off
				? `${rules} imported, ${n(off)} of them switched off: the plan's limit of active rules was reached`
				: `${rules} imported into Test`;
			leftOff = off ? `${done}.` : '';
			if (result.failed > 0 || !result.success) toastStore.error(`${done}, ${n(result.failed)} failed`);
			else if (off) toastStore.warning(done);
			else toastStore.success(done);
			selected = [];
			await load();
			onImported();
		} catch (e) {
			importError = e instanceof Error ? e.message : 'Could not import the rules';
		} finally {
			importing = false;
		}
	}
</script>

<section aria-label="SigmaHQ rules">
	<h3 class="text-sm font-semibold">SigmaHQ rules{data ? ` (${n(data.rules.length)})` : ''}</h3>
	{#if leftOff}
		<p role="status" class="text-sm text-warning-text">{leftOff}</p>
	{/if}
	{#if failed}
		<div class="space-y-2">
			<p role="alert" class="text-sm text-destructive-text">{failed}</p>
			<Button size="sm" variant="outline" onclick={load}>Retry</Button>
		</div>
	{:else if !data}
		<p class="text-sm text-muted-foreground" role="status">Loading SigmaHQ rules</p>
	{:else if data.rules.length === 0}
		<p class="text-sm text-muted-foreground">No SigmaHQ rule names this technique.</p>
	{:else}
		<p class="text-sm text-muted-foreground">
			{n(data.rules.length)} SigmaHQ {data.rules.length === 1 ? 'rule names' : 'rules name'} this technique,
			{n(data.rules.length - missing.length)} already imported. Imported rules start in Test and notify nobody.
		</p>
		{#if !data.importable}
			<p class="text-sm text-warning-text">This server has no SigmaHQ package yet, so they cannot be imported.</p>
		{/if}
		{#if missing.length > 0}
			<ul class="mt-1 divide-y divide-border">
				{#each missing.slice(0, shown) as rule (rule.path)}
					<li class="text-sm">
						<label class="flex min-h-9 items-center gap-2 py-1 max-md:min-h-11">
							{#if canImport}
								<Checkbox
									checked={selected.includes(rule.path)}
									disabled={importing}
									onCheckedChange={(v) => toggle(rule.path, v === true)}
									aria-label="Select {rule.title}"
								/>
							{/if}
							<span class="min-w-0 flex-1 break-words">{rule.title}</span>
							{#if rule.level}<span class="shrink-0 text-xs text-muted-foreground">{rule.level}</span>{/if}
						</label>
					</li>
				{/each}
			</ul>
			<div class="mt-2 flex flex-wrap items-center gap-2">
				{#if shown < missing.length}
					<Button size="sm" variant="ghost" onclick={() => (shown += 50)}>
						Show more ({n(missing.length - shown)})
					</Button>
				{/if}
				{#if canImport}
					<Button
						size="sm"
						variant="ghost"
						disabled={importing}
						onclick={() => (selected = selected.length === missing.length ? [] : missing.map((r) => r.path))}
					>
						{selected.length === missing.length ? 'Select none' : `Select all ${n(missing.length)}`}
					</Button>
					<Button size="sm" disabled={importing || selected.length === 0} onclick={importSelected}>
						{importing ? 'Importing' : `Import ${n(selected.length)} into Test`}
					</Button>
				{/if}
			</div>
		{/if}
		{#if canManage === false && missing.length > 0}
			<p class="text-xs text-muted-foreground">Only organization owners and admins can import rules.</p>
		{/if}
		{#if importError}
			<p role="alert" class="mt-2 text-sm text-destructive-text">{importError}</p>
		{/if}
	{/if}
</section>
