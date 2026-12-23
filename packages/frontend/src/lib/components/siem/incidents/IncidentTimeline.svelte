<script lang="ts">
	import type { IncidentComment, OrganizationMemberWithUser } from '@logtide/shared';
	import { incidentsAPI } from '$lib/api/incidents';
	import { toastStore } from '$lib/stores/toast';
	import { isMobile } from '$lib/stores/media-query';
	import Button from '$lib/components/ui/button/button.svelte';
	import { Textarea } from '$lib/components/ui/textarea';
	import Avatar from '$lib/components/app/Avatar.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import DetectionItem from '$lib/components/siem/detections/DetectionItem.svelte';
	import AlertTriangle from '@lucide/svelte/icons/triangle-alert';
	import Bell from '@lucide/svelte/icons/bell';
	import Activity from '@lucide/svelte/icons/activity';
	import Cpu from '@lucide/svelte/icons/cpu';
	import MessageSquare from '@lucide/svelte/icons/message-square';
	import History from '@lucide/svelte/icons/history';
	import DetectionFold from './DetectionFold.svelte';
	import { describeHistoryEntry, describeSourceEvent, foldTimeline, type TimelineEntry } from './incident-model';

	interface Props {
		entries: TimelineEntry[];
		members: OrganizationMemberWithUser[];
		organizationId: string;
		incidentId: string;
		onCommentAdded: (comment: IncidentComment) => void;
		/** False where a comment has no place; what was typed is kept. */
		commentBox?: boolean;
		/** Entries are still on their way: none are shown, so that nothing moves when they come. */
		loading?: boolean;
		empty?: string;
		/** Detections older than the ones among the entries. */
		older?: { count: number; busy: boolean; onMore: () => void };
		selected?: ReadonlySet<string>;
		/** Given: detections can be selected. */
		onSelect?: (ids: string[], on: boolean) => void;
	}

	let {
		entries,
		members,
		organizationId,
		incidentId,
		onCommentAdded,
		commentBox = true,
		loading = false,
		empty = 'Nothing has happened on this incident yet',
		older,
		selected,
		onSelect,
	}: Props = $props();

	let draft = $state('');
	let submitting = $state(false);
	// One line until it is wanted, so that the timeline starts high; what was typed keeps it open.
	let focused = $state(false);
	const writing = $derived(focused || draft !== '');

	// Phones show the newest entries first and the rest on request: a burst of
	// detections would otherwise be a wall of identical cards.
	const PHONE_LIMIT = 10;
	let showAll = $state(false);
	const rows = $derived(foldTimeline(entries));
	const visibleRows = $derived($isMobile && !showAll ? rows.slice(0, PHONE_LIMIT) : rows);
	const hiddenCount = $derived(rows.length - visibleRows.length);
	/** What is not loaded is older than the last detection here. */
	const olderAfter = $derived(older && older.count > 0 ? rows.map((r) => r.kind).lastIndexOf('detections') : -1);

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
	<div class="space-y-2" hidden={!commentBox}>
		<label for="incident-comment" class="text-sm font-medium">Add a comment</label>
		<Textarea
			id="incident-comment"
			bind:value={draft}
			placeholder="Share what you found or what you are doing"
			rows={1}
			class={writing ? '' : 'h-10 min-h-0 resize-none overflow-hidden max-md:h-11'}
			onfocus={() => (focused = true)}
			onblur={() => (focused = false)}
			disabled={submitting}
		/>
		{#if writing}
			<div class="flex justify-end">
				<Button size="sm" onclick={submit} disabled={submitting || !draft.trim()}>
					Add comment
				</Button>
			</div>
		{/if}
	</div>

	{#if loading}
		<div class="space-y-4 pl-6" role="status" aria-label="Loading the timeline">
			{#each [1, 2, 3] as i (i)}<div class="h-24 animate-pulse rounded-lg border bg-muted/40"></div>{/each}
		</div>
	{:else if entries.length === 0}
		<p class="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
			{empty}
		</p>
	{:else}
		<ol class="relative space-y-4 border-l border-border pl-6">
			{#each visibleRows as entry, i (entry.id)}
				<li class="relative">
					<span
						class="absolute -left-[2.1rem] flex size-7 items-center justify-center rounded-full bg-muted text-muted-foreground"
						aria-hidden="true"
					>
						{#if entry.kind === 'detections'}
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

					{#if entry.kind === 'detections'}
						{#if entry.detections.length === 1}
							{@const d = entry.detections[0]}
							<ul>
								<DetectionItem detection={d} selected={selected?.has(d.id) ?? false} onSelect={onSelect && ((on) => onSelect([d.id], on))} />
							</ul>
						{:else}
							<DetectionFold detections={entry.detections} {selected} {onSelect} />
						{/if}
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
				{#if older && i === olderAfter}
					<li class="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
						{older.count.toLocaleString('en-US')} older {older.count === 1 ? 'detection is' : 'detections are'} not shown yet
						<Button variant="outline" size="sm" class="max-md:h-11" disabled={older.busy} onclick={older.onMore}>Show older ones</Button>
					</li>
				{/if}
			{/each}
		</ol>
		{#if hiddenCount > 0}
			<Button variant="outline" class="h-11 w-full" onclick={() => (showAll = true)}>
				Show {hiddenCount.toLocaleString('en-US')} more {hiddenCount === 1 ? 'event' : 'events'}
			</Button>
		{/if}
	{/if}
</section>
