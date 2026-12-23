<script lang="ts" generics="T">
	import { untrack } from "svelte";
	import { toastStore } from "$lib/stores/toast";
	import { displayPreferences } from "$lib/stores/display-preferences";
	import { toCsv } from "$lib/utils/csv";
	import { totalPrefix } from "$lib/utils/total-prefix";
	import TotalText from "./TotalText.svelte";
	import type { TotalAccuracy } from "$lib/api/logs";
	import { formatRange } from "$lib/utils/datetime";
	import * as Dialog from "$lib/components/ui/dialog";
	import Button from "$lib/components/ui/button/button.svelte";
	import Input from "$lib/components/ui/input/input.svelte";
	import Label from "$lib/components/ui/label/label.svelte";
	import { Progress } from "$lib/components/ui/progress";
	import Spinner from "$lib/components/Spinner.svelte";
	import FileJson from "@lucide/svelte/icons/file-json";
	import FileText from "@lucide/svelte/icons/file-text";
	import Download from "@lucide/svelte/icons/download";

	interface Props {
		open: boolean;
		/** What is exported, e.g. { one: "log", many: "logs" }. Also the start of the file name. */
		noun: { one: string; many: string };
		total: number;
		/** Null or absent when `total` is exact. */
		totalAccuracy?: TotalAccuracy | null;
		/** Most rows one export may hold. */
		max: number;
		range: { from: string; to: string };
		projects: string[];
		/** The active filters in words, one per line. */
		filters: string[];
		/** Order of the rows in words, for lists that can be sorted. */
		order?: string;
		/** Reads up to `limit` rows of exactly the scope shown above. */
		load: (limit: number, onProgress: (loaded: number) => void) => Promise<T[]>;
		csv: { headers: string[]; row: (item: T) => string[] };
		onOpenChange?: (open: boolean) => void;
	}

	let { open = $bindable(), noun, total, totalAccuracy = null, max, range, projects, filters, order, load, csv, onOpenChange }: Props = $props();

	const DEFAULT_LIMIT = 1000;

	let format = $state<"json" | "csv">("json");
	let exportLimit = $state(1000);
	let isExporting = $state(false);
	let exportProgress = $state({ current: 0, total: 0 });

	// A total that is not exact does not tell where the rows end: `load` stops there by itself.
	const maxExportable = $derived(totalAccuracy ? max : Math.min(total, max));
	const fmt = (n: number) => n.toLocaleString("en-US");
	const countLabel = (n: number) => `${fmt(n)} ${n === 1 ? noun.one : noun.many}`;

	// Every opening starts from JSON and up to 1,000 rows.
	let wasOpen = false;
	$effect(() => {
		const isOpen = !!open;
		if (isOpen && !wasOpen) {
			untrack(() => {
				format = "json";
				exportLimit = Math.min(maxExportable, DEFAULT_LIMIT);
				isExporting = false;
				exportProgress = { current: 0, total: 0 };
			});
		}
		wasOpen = isOpen;
	});

	const projectsText = $derived.by(() => {
		if (projects.length === 0) return "All projects";
		if (projects.length <= 3) return projects.join(", ");
		return `${projects.slice(0, 2).join(", ")} +${fmt(projects.length - 2)} more`;
	});

	const rangeText = $derived.by(() => {
		void $displayPreferences;
		return formatRange(range.from, range.to);
	});

	function downloadFile(content: string, filename: string, type: string) {
		const blob = new Blob([content], { type });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = filename;
		a.click();
		URL.revokeObjectURL(url);
	}

	async function handleExport() {
		const limit = Math.floor(Number(exportLimit));
		if (!Number.isFinite(limit) || limit < 1 || limit > maxExportable) {
			toastStore.error(`Enter a number between 1 and ${fmt(maxExportable)}`);
			return;
		}

		isExporting = true;
		exportProgress = { current: 0, total: limit };

		try {
			const items = await load(limit, (loaded) => (exportProgress = { current: loaded, total: limit }));
			const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, -5);
			const filename = `${noun.many}-export-${timestamp}.${format}`;
			if (format === "json") {
				downloadFile(JSON.stringify(items, null, 2), filename, "application/json");
			} else {
				downloadFile(toCsv(csv.headers, items.map(csv.row)), filename, "text/csv");
			}
			toastStore.success(`Exported ${countLabel(items.length)}`);
			open = false;
			onOpenChange?.(false);
		} catch (error) {
			console.error("Export failed:", error);
			toastStore.error(`Could not export ${noun.many}`);
		} finally {
			isExporting = false;
			exportProgress = { current: 0, total: 0 };
		}
	}

	function close() {
		if (isExporting) return;
		open = false;
		onOpenChange?.(false);
	}
</script>

<Dialog.Root
	{open}
	onOpenChange={(o) => {
		if (!isExporting) {
			open = o;
			onOpenChange?.(o);
		}
	}}
>
	<Dialog.Content class="max-w-lg">
		<Dialog.Header>
			<Dialog.Title class="flex items-center gap-2">
				<Download class="size-5" aria-hidden="true" />
				Export {noun.many}
			</Dialog.Title>
			<Dialog.Description>Export {noun.many} matching the current query and scope</Dialog.Description>
		</Dialog.Header>

		<div class="space-y-6 py-4">
			<div class="space-y-2">
				<h3 class="text-sm font-medium">Active filters</h3>
				<dl class="space-y-1 rounded-md bg-muted p-3 text-sm">
					<div class="flex justify-between gap-4">
						<dt class="shrink-0 text-muted-foreground">Time range</dt>
						<dd class="text-right">{rangeText}</dd>
					</div>
					<div class="flex justify-between gap-4">
						<dt class="shrink-0 text-muted-foreground">Projects</dt>
						<dd class="min-w-0 truncate text-right" title={projectsText}>{projectsText}</dd>
					</div>
					<div class="flex justify-between gap-4">
						<dt class="shrink-0 text-muted-foreground">Query</dt>
						<dd class="min-w-0 text-right">
							{#if filters.length === 0}
								<span>No filters</span>
							{:else}
								<ul class="space-y-0.5">
									{#each filters as line, i (i)}
										<li class="break-words">{line}</li>
									{/each}
								</ul>
							{/if}
						</dd>
					</div>
					{#if order}
						<div class="flex justify-between gap-4">
							<dt class="shrink-0 text-muted-foreground">Order</dt>
							<dd class="text-right">{order}</dd>
						</div>
					{/if}
					<div class="mt-2 flex justify-between gap-4 border-t pt-1 font-medium">
						<dt>Total matching</dt>
						<dd><TotalText text={totalPrefix(totalAccuracy) + countLabel(total)} accuracy={totalAccuracy} /></dd>
					</div>
				</dl>
			</div>

			<div class="space-y-2">
				<Label for="exportLimit">Number of {noun.many} to export</Label>
				<div class="flex items-center gap-3">
					<Input
						id="exportLimit"
						type="number"
						min={1}
						max={maxExportable}
						bind:value={exportLimit}
						disabled={isExporting}
						class="w-32"
					/>
					<span class="text-sm text-muted-foreground">/ {fmt(maxExportable)} max</span>
				</div>
				{#if total > max}
					<p class="text-xs text-warning-text">
						Exports stop at {fmt(max)} {noun.many}. Narrow the time range or the query to export the rest.
					</p>
				{/if}
				<div class="mt-2 flex gap-2">
					<Button variant="outline" size="sm" onclick={() => (exportLimit = Math.min(100, maxExportable))} disabled={isExporting}>
						100
					</Button>
					<Button variant="outline" size="sm" onclick={() => (exportLimit = Math.min(1000, maxExportable))} disabled={isExporting}>
						1K
					</Button>
					<Button variant="outline" size="sm" onclick={() => (exportLimit = Math.min(10000, maxExportable))} disabled={isExporting}>
						10K
					</Button>
					<Button variant="outline" size="sm" onclick={() => (exportLimit = maxExportable)} disabled={isExporting}>
						All
					</Button>
				</div>
			</div>

			<div class="space-y-2">
				<h3 class="text-sm font-medium">Export format</h3>
				<div class="flex gap-3">
					<Button
						variant={format === "json" ? "default" : "outline"}
						aria-pressed={format === "json"}
						onclick={() => (format = "json")}
						disabled={isExporting}
						class="flex-1 gap-2"
					>
						<FileJson class="size-4" aria-hidden="true" />
						JSON
					</Button>
					<Button
						variant={format === "csv" ? "default" : "outline"}
						aria-pressed={format === "csv"}
						onclick={() => (format = "csv")}
						disabled={isExporting}
						class="flex-1 gap-2"
					>
						<FileText class="size-4" aria-hidden="true" />
						CSV
					</Button>
				</div>
			</div>

			{#if isExporting}
				<div class="space-y-2">
					<div class="flex justify-between text-sm">
						<span>Exporting</span>
						<span>{fmt(exportProgress.current)} / {fmt(exportProgress.total)}</span>
					</div>
					<Progress value={exportProgress.current} max={exportProgress.total} />
				</div>
			{/if}
		</div>

		<Dialog.Footer>
			<Button type="button" variant="outline" onclick={close} disabled={isExporting}>Cancel</Button>
			<Button onclick={handleExport} disabled={isExporting || total === 0}>
				{#if isExporting}
					<Spinner size="sm" className="mr-2" />
					Exporting
				{:else}
					<Download class="mr-2 size-4" aria-hidden="true" />
					Export {countLabel(Number(exportLimit) || 0)}
				{/if}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
