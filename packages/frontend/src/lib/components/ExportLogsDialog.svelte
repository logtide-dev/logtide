<script lang="ts">
	import { parseLogQuery, resolveMetadataPath, formatMetadataCell } from "@logtide/shared";
	import { logsAPI, type LogEntry, type TotalAccuracy } from "$lib/api/logs";
	import ExportDialog from "$lib/components/app/ExportDialog.svelte";
	import { describeQuery } from "$lib/components/search/query-describe";
	import { logHostname } from "$lib/components/search/log-fields";

	/** Exactly the scope and query of the run the explorer shows. */
	interface ExportScope {
		q: string;
		projectIds: string[];
		from: string;
		to: string;
	}

	interface Props {
		open: boolean;
		totalLogs: number;
		/** Null or absent when `totalLogs` is exact. */
		totalAccuracy?: TotalAccuracy | null;
		scope: ExportScope;
		projects: { id: string; name: string }[];
		customColumns: string[];
		onOpenChange?: (open: boolean) => void;
	}

	let { open = $bindable(), totalLogs, totalAccuracy = null, scope, projects, customColumns, onOpenChange }: Props = $props();

	const MAX_EXPORT_LOGS = 50000;
	const BATCH_SIZE = 1000;

	const projectNames = $derived(new Map(projects.map((p) => [p.id, p.name])));

	const filterLines = $derived.by(() => {
		const q = scope.q.trim();
		if (q === "") return [];
		const parsed = parseLogQuery(q);
		return parsed.ok ? describeQuery(parsed.query) : [`Query ${q}`];
	});

	const csv = $derived({
		headers: ["Time", "Project", "Service", "Host", "Level", "Message", "Trace ID", "Session ID", ...customColumns, "Metadata"],
		row: (log: LogEntry) => {
			const metadata = log.metadata && typeof log.metadata === "object" ? log.metadata : null;
			return [
				String(log.time ?? ""),
				projectNames.get(log.projectId) ?? log.projectId ?? "",
				String(log.service ?? ""),
				logHostname(log) ?? "",
				String(log.level ?? ""),
				String(log.message ?? ""),
				log.traceId ?? "",
				log.sessionId ?? "",
				...customColumns.map((path) => formatMetadataCell(resolveMetadataPath(metadata, path)) ?? ""),
				JSON.stringify(metadata ?? {}),
			];
		},
	});

	async function load(limit: number, onProgress: (loaded: number) => void): Promise<LogEntry[]> {
		const all: LogEntry[] = [];
		let cursor: string | undefined;
		while (all.length < limit) {
			const response = await logsAPI.getLogs({
				projectId: scope.projectIds,
				...(scope.q.trim() ? { q: scope.q } : {}),
				from: scope.from,
				to: scope.to,
				limit: Math.min(BATCH_SIZE, limit - all.length),
				...(cursor ? { cursor } : {}),
			});
			all.push(...response.logs.slice(0, limit - all.length));
			onProgress(all.length);
			if (!response.nextCursor || response.logs.length === 0) break;
			cursor = response.nextCursor;
		}
		return all;
	}
</script>

<ExportDialog
	bind:open
	noun={{ one: "log", many: "logs" }}
	total={totalLogs}
	{totalAccuracy}
	max={MAX_EXPORT_LOGS}
	range={scope}
	projects={scope.projectIds.map((id) => projectNames.get(id) ?? id)}
	filters={filterLines}
	{load}
	{csv}
	{onOpenChange}
/>
