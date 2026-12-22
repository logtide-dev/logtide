<script lang="ts">
	import type { OrganizationMemberWithUser } from '@logtide/shared';
	import type { IncidentComment } from '@logtide/shared';
	import { incidentsAPI } from '$lib/api/incidents';
	import { toastStore } from '$lib/stores/toast';
	import { levelTone } from '$lib/utils/severity';
	import { isMobile } from '$lib/stores/media-query';
	import Button from '$lib/components/ui/button/button.svelte';
	import { Textarea } from '$lib/components/ui/textarea';
	import Avatar from '$lib/components/app/Avatar.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import KeyValueTable from '$lib/components/app/KeyValueTable.svelte';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import AlertTriangle from '@lucide/svelte/icons/triangle-alert';
	import Bell from '@lucide/svelte/icons/bell';
	import Activity from '@lucide/svelte/icons/activity';
	import Cpu from '@lucide/svelte/icons/cpu';
	import MessageSquare from '@lucide/svelte/icons/message-square';
	import History from '@lucide/svelte/icons/history';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import ChevronUp from '@lucide/svelte/icons/chevron-up';
	import {
		buildTraceUrl,
		describeHistoryEntry,
		type TimelineEntry,
		describeSourceEvent,
	} from './incident-model';

	interface Props {
		entries: TimelineEntry[];
		members: OrganizationMemberWithUser[];
		organizationId: string;
		incidentId: string;
		onCommentAdded: (comment: IncidentComment) => void;
	}

	let { entries, members, organizationId, incidentId, onCommentAdded }: Props = $props();

	let draft = $state('');
	let submitting = $state(false);
	let expanded = $state<Record<string, boolean>>({});

	// Phones show the newest entries first and the rest on request: a burst of
	// detections would otherwise be a wall of identical cards.
	const PHONE_LIMIT = 10;
	let showAll = $state(false);
	const visibleEntries = $derived($isMobile && !showAll ? entries.slice(0, PHONE_LIMIT) : entries);
	const hiddenCount = $derived(entries.length - visibleEntries.length);

	function toggle(id: string) {
		expanded = { ...expanded, [id]: !expanded[id] };
	}

	function authorOf(c: IncidentComment): { name: string; email?: string } {
		const member = members.find((m) => m.user.id === c.userId);
		// No user id: the author deleted the account, the comment stayed.
		const name = c.userName || member?.user.name || c.userEmail || (c.userId === null ? 'Deleted user' : 'Unknown user');
		return { name, email: c.userEmail || member?.user.email };
	}

	async function submit() {
		const text = draft.trim();
		if (!text || submitting) return;
		submitting = true;
		try {
			const comment = await incidentsAPI.addComment(incidentId, organizationId, text);
			draft = '';
			onCommentAdded(comment);
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Could not add comment');
		} finally {
			submitting = false;
		}
	}
</script>

<section aria-label="Incident timeline" class="space-y-4">
	<div class="space-y-2">
		<label for="incident-comment" class="text-sm font-medium">Add a comment</label>
		<Textarea
			id="incident-comment"
			bind:value={draft}
			placeholder="Share what you found or what you are doing"
			rows={3}
			disabled={submitting}
		/>
		<div class="flex justify-end">
			<Button size="sm" onclick={submit} disabled={submitting || !draft.trim()}>
				Add comment
			</Button>
		</div>
	</div>

	{#if entries.length === 0}
		<p class="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
			Nothing has happened on this incident yet
		</p>
	{:else}
		<ol class="relative space-y-4 border-l border-border pl-6">
			{#each visibleEntries as entry (entry.id)}
				<li class="relative">
					<span
						class="absolute -left-[2.1rem] flex size-7 items-center justify-center rounded-full bg-muted text-muted-foreground"
						aria-hidden="true"
					>
						{#if entry.kind === 'detection'}
							<AlertTriangle class="size-4" />
						{:else if entry.kind === 'alert_trigger'}
							<Bell class="size-4" />
						{:else if entry.kind === 'monitor_check'}
							<Activity class="size-4" />
						{:else if entry.kind === 'hardware_check'}
							<Cpu class="size-4" />
						{:else if entry.kind === 'comment'}
							<MessageSquare class="size-4" />
						{:else}
							<History class="size-4" />
						{/if}
					</span>

					{#if entry.kind === 'detection'}
						{@const d = entry.detection}
						<div class="rounded-lg border border-border bg-card p-3">
							<div class="flex flex-wrap items-center gap-2">
								<SeverityBadge kind="severity" value={d.severity} />
								<span class="text-sm font-medium">{d.ruleTitle}</span>
								<span class="font-mono text-xs text-muted-foreground">{d.service}</span>
								<span class="ml-auto text-xs text-muted-foreground">
									<Timestamp value={d.time} showZone />
								</span>
							</div>
							<button
								type="button"
								class="mt-2 inline-flex min-h-6 items-center gap-1 text-xs text-primary-text hover:underline"
								aria-expanded={!!expanded[entry.id]}
								onclick={() => toggle(entry.id)}
							>
								{#if expanded[entry.id]}
									<ChevronUp class="size-3.5" aria-hidden="true" />
									Hide details
								{:else}
									<ChevronDown class="size-3.5" aria-hidden="true" />
									Show details
								{/if}
							</button>
							{#if expanded[entry.id]}
								<div class="mt-3 space-y-3">
									<p class="rounded border border-border bg-background p-2 font-mono text-sm break-words">
										{d.logMessage}
									</p>
									<div class="flex flex-wrap items-center gap-3 text-xs">
										<span class="rounded-full px-2 py-0.5 font-medium uppercase {levelTone(d.logLevel).badge}">
											{d.logLevel}
										</span>
										{#if d.traceId}
											<a
												class="font-mono text-primary-text hover:underline"
												href={buildTraceUrl(d.traceId, d.projectId)}
											>
												Trace {d.traceId}
											</a>
										{/if}
										<a
											class="text-primary-text hover:underline"
											href={`/dashboard/logs?logId=${encodeURIComponent(d.logId)}${d.projectId ? `&project=${encodeURIComponent(d.projectId)}` : ''}`}
										>
											Open log
										</a>
									</div>
									{#if d.ruleDescription}
										<p class="text-xs text-muted-foreground">{d.ruleDescription}</p>
									{/if}
									{#if d.matchedFields && Object.keys(d.matchedFields).length > 0}
										<KeyValueTable data={d.matchedFields} />
									{/if}
								</div>
							{/if}
						</div>
					{:else if entry.kind === 'alert_trigger' || entry.kind === 'monitor_check' || entry.kind === 'hardware_check' || entry.kind === 'external_message'}
						{@const body = describeSourceEvent(entry.event)}
						<div class="rounded-lg border border-border bg-card p-3">
							<div class="flex flex-wrap items-center gap-2">
								<span class="text-sm font-medium">
									{entry.kind === 'alert_trigger'
										? 'Alert triggered'
										: entry.kind === 'hardware_check'
											? 'Hardware health changed'
											: entry.kind === 'external_message'
												? 'Message from the source'
												: 'Monitor check failed'}
								</span>
								<span class="ml-auto text-xs text-muted-foreground">
									<Timestamp value={entry.event.time} showZone />
								</span>
							</div>
							{#if body}
								<p class="mt-1 text-sm text-muted-foreground">{body}</p>
							{/if}
						</div>
					{:else if entry.kind === 'comment'}
						{@const author = authorOf(entry.comment)}
						<div class="rounded-lg border border-border bg-card p-3">
							<div class="flex items-center gap-2">
								<Avatar name={author.name} email={author.email} size="sm" />
								<span class="text-sm font-medium">{author.name}</span>
								<span class="ml-auto text-xs text-muted-foreground">
									<Timestamp value={entry.comment.createdAt} showZone />
								</span>
							</div>
							<p class="mt-2 whitespace-pre-wrap text-sm">{entry.comment.comment}</p>
						</div>
					{:else if entry.kind === 'history'}
						<div class="flex flex-wrap items-center gap-2 py-1 text-sm">
							<span>{describeHistoryEntry(entry.entry)}</span>
							{#if entry.entry.userName}
								<span class="text-xs text-muted-foreground">by {entry.entry.userName}</span>
							{/if}
							<span class="ml-auto text-xs text-muted-foreground">
								<Timestamp value={entry.entry.createdAt} showZone />
							</span>
						</div>
					{/if}
				</li>
			{/each}
		</ol>
		{#if hiddenCount > 0}
			<Button variant="outline" class="h-11 w-full" onclick={() => (showAll = true)}>
				Show {hiddenCount.toLocaleString('en-US')} more {hiddenCount === 1 ? 'event' : 'events'}
			</Button>
		{/if}
	{/if}
</section>
