<script lang="ts">
	import { untrack, onDestroy } from 'svelte';
	import type { ExceptionCondition, ExceptionEstimate, FalsePositiveProposal, IncidentListItem, IncidentMuteEffect } from '@logtide/shared';
	import * as Dialog from '$lib/components/ui/dialog';
	import { Button } from '$lib/components/ui/button';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import { Label } from '$lib/components/ui/label';
	import { Textarea } from '$lib/components/ui/textarea';
	import Spinner from '$lib/components/Spinner.svelte';
	import { detectionsAPI, type FalsePositiveExceptionInput } from '$lib/api/detections';
	import { count } from '$lib/components/siem/detections/detections-model';
	import ExceptionExpiry from '$lib/components/siem/shared/ExceptionExpiry.svelte';
	import { DEFAULT_EXPIRY, expiresAtOf, expiryIsValid, type ExpiryChoice } from '$lib/components/siem/shared/exception-expiry';
	import ExceptionConditions from './ExceptionConditions.svelte';

	interface Props {
		open: boolean;
		organizationId: string;
		incidentId: string;
		/** Rules of the incident, to say when not all of them are listed. */
		ruleCount?: number;
		/** Whom "Just mark" silences. */
		mute?: IncidentMuteEffect | null;
		/** Exceptions are for owners and admins; members only mark. */
		canAddExceptions: boolean;
		onDone: (incident: IncidentListItem, exceptions: number) => void;
	}

	let { open = $bindable(false), organizationId, incidentId, ruleCount = 0, mute = null, canAddExceptions, onDone }: Props = $props();

	interface Draft {
		proposal: FalsePositiveProposal;
		include: boolean;
		conditions: ExceptionCondition[];
		estimate: ExceptionEstimate | null;
		estimating: boolean;
	}

	const FIELD = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
	const uid = $props.id();

	let drafts = $state<Draft[]>([]);
	let loading = $state(false);
	let loadError = $state('');
	let error = $state('');
	let reason = $state('');
	let expiry = $state<ExpiryChoice>(DEFAULT_EXPIRY);
	let expiryDate = $state('');
	let submitting = $state(false);
	let seq = 0;
	const timers = new Map<string, ReturnType<typeof setTimeout>>();
	const asked = new Map<string, number>();

	function stop() {
		for (const t of timers.values()) clearTimeout(t);
		timers.clear();
	}
	onDestroy(stop);

	async function load() {
		const mine = ++seq;
		loading = true;
		loadError = '';
		try {
			const { proposals } = await detectionsAPI.proposals(incidentId, organizationId);
			if (mine !== seq) return;
			drafts = proposals.map((proposal) => ({
				proposal,
				// Without a proposal somebody has to choose what to leave out.
				include: !proposal.deleted && proposal.conditions.length > 0,
				conditions: proposal.conditions.map((c) => ({ ...c, values: [...c.values] })),
				estimate: proposal.estimate,
				estimating: false,
			}));
		} catch (e) {
			if (mine === seq) loadError = e instanceof Error ? e.message : 'Could not propose exceptions';
		} finally {
			if (mine === seq) loading = false;
		}
	}

	$effect(() => {
		if (!open) return;
		untrack(() => {
			stop();
			drafts = [];
			reason = '';
			expiry = DEFAULT_EXPIRY;
			expiryDate = '';
			error = '';
			if (canAddExceptions) void load();
		});
	});

	const complete = (conditions: ExceptionCondition[]) =>
		conditions.length > 0 && conditions.every((c) => FIELD.test(c.field.trim()) && c.values.length > 0);

	const clean = (conditions: ExceptionCondition[]) =>
		$state.snapshot(conditions).map((c) => ({ ...c, field: c.field.trim() }));

	/** Changed conditions are counted again, once the typing pauses. */
	function edit(draft: Draft, conditions: ExceptionCondition[]) {
		const id = draft.proposal.ruleId;
		draft.conditions = conditions;
		draft.estimate = null;
		error = '';
		clearTimeout(timers.get(id));
		const mine = (asked.get(id) ?? 0) + 1;
		asked.set(id, mine);
		draft.estimating = complete(conditions);
		if (!draft.estimating) return;
		timers.set(
			id,
			setTimeout(async () => {
				try {
					const estimate = await detectionsAPI.estimate(organizationId, id, clean(draft.conditions));
					if (asked.get(id) === mine) draft.estimate = estimate;
				} catch {
					// No estimate is shown; the server checks the conditions again on save.
				} finally {
					if (asked.get(id) === mine) draft.estimating = false;
				}
			}, 400)
		);
	}

	const chosen = $derived(drafts.filter((d) => d.include && !d.proposal.deleted));
	const ready = $derived(chosen.length > 0 && chosen.every((d) => complete(d.conditions)) && expiryIsValid(expiry, expiryDate));

	async function mark(withExceptions: boolean) {
		if (submitting || (withExceptions && !ready)) return;
		submitting = true;
		error = '';
		try {
			const expiresAt = withExceptions ? expiresAtOf(expiry, expiryDate) : null;
			const exceptions: FalsePositiveExceptionInput[] = withExceptions
				? chosen.map((d) => ({
						ruleId: d.proposal.ruleId,
						conditions: clean(d.conditions),
						...(reason.trim() && { reason: reason.trim() }),
						expiresAt,
					}))
				: [];
			const result = await detectionsAPI.markFalsePositive(incidentId, organizationId, exceptions);
			open = false;
			onDone(result.incident, exceptions.length);
		} catch (e) {
			error = e instanceof Error ? e.message : 'Could not mark the incident';
		} finally {
			submitting = false;
		}
	}

	function estimateText(e: ExceptionEstimate): string {
		if (e.scanned === 0) return `No detections of this rule are stored for the last ${e.days} days.`;
		const among = e.truncated ? `the newest ${e.scanned.toLocaleString('en-US')}` : e.scanned.toLocaleString('en-US');
		const base = `About ${e.excluded.toLocaleString('en-US')} of ${among} detections of this rule in the last ${e.days} days would have been excluded.`;
		if (e.excluded === e.scanned) return `${base} That is all of them: the rule would be silent.`;
		return e.unknown > 0
			? `${base} ${e.unknown.toLocaleString('en-US')} could not be checked, a field is not stored with them.`
			: base;
	}
</script>

<Dialog.Root bind:open={() => open, (v) => (open = v || submitting)}>
	<Dialog.Content class="max-w-2xl">
		<Dialog.Header>
			<Dialog.Title>Mark as false positive</Dialog.Title>
			<Dialog.Description>
				{#if canAddExceptions}
					An exception makes a rule skip matches that meet all its conditions: no detection, no notification.
					Nothing changes until you confirm.
				{:else}
					Only owners and admins can add exceptions. You can still mark the incident.
				{/if}
			</Dialog.Description>
		</Dialog.Header>

		{#if canAddExceptions}
			<div data-dialog-scroll-body class="max-h-[50vh] space-y-4 overflow-y-auto pr-1">
				{#if loading}
					<p class="py-4 text-center text-sm text-muted-foreground" role="status">Preparing exceptions</p>
				{:else if loadError}
					<div class="space-y-2 text-center">
						<p role="alert" class="text-sm text-destructive-text">{loadError}</p>
						<Button variant="outline" size="sm" onclick={load}>Retry</Button>
					</div>
				{:else}
					{#each drafts as draft (draft.proposal.ruleId)}
						{@const p = draft.proposal}
						<section class="space-y-2 rounded-lg border p-3">
							<label class="flex items-start gap-2 text-sm font-medium">
								<Checkbox
									class="mt-0.5"
									checked={draft.include && !p.deleted}
									disabled={p.deleted}
									onCheckedChange={(v) => (draft.include = v === true)}
								/>
								<span class="min-w-0 break-words">Add an exception to {p.ruleTitle}</span>
							</label>
							<p class="text-xs text-muted-foreground">{count(p.count, 'detection')} in this incident</p>
							{#if p.deleted}
								<p class="text-sm text-muted-foreground">This rule was deleted, it needs no exception.</p>
							{:else if p.noProposal && !draft.include}
								<p class="text-sm text-muted-foreground">
									{p.noProposal === 'many'
										? 'Too many addresses or users to except one by one. An exception for all of them would hide new attackers too.'
										: 'No public address is known, only something others can share: a private address, a proxy, a user, a host or a service. An exception for it would hide everybody who uses it.'}
									Tick the box to choose the conditions yourself.
								</p>
							{:else if draft.include}
								<ExceptionConditions conditions={draft.conditions} rule={p.ruleTitle} warnShared onChange={(next) => edit(draft, next)} />
								<p class="text-sm text-muted-foreground" role="status">
									{#if !complete(draft.conditions)}
										Each condition needs a field and a value.
									{:else if draft.estimating}
										Counting
									{:else if draft.estimate}
										{estimateText(draft.estimate)}
									{/if}
								</p>
							{/if}
						</section>
					{/each}
					{#if ruleCount > drafts.length && drafts.length > 0}
						<p class="text-sm text-muted-foreground">
							Exceptions are proposed for the {drafts.length} rules with the most detections, out of {ruleCount}.
						</p>
					{/if}
					{#if drafts.length > 0}
						<div class="space-y-1">
							<Label for="{uid}-reason">Reason</Label>
							<Textarea id="{uid}-reason" rows={2} maxlength={500} bind:value={reason} placeholder="Why is this safe to ignore?" />
						</div>
						<ExceptionExpiry label="Exceptions expire" bind:choice={expiry} bind:date={expiryDate} />
					{/if}
				{/if}
			</div>
		{/if}

		<p class="text-xs text-muted-foreground">
			{#if mute}
				Just mark silences {count(mute.rules, 'rule')} for 24 hours, only for the {mute.entities.toLocaleString('en-US')}
				{mute.entities === 1 ? 'address, user or host' : 'addresses, users and hosts'} already in this incident. Anybody new still
				opens one. Detections are still recorded, and this page shows how many were silenced.
			{:else}
				Just mark silences the same rules for 24 hours, only for the addresses, users and hosts already in this incident.
				Detections are still recorded.
			{/if}
		</p>
		{#if error}<p role="alert" class="text-sm text-destructive-text">{error}</p>{/if}
		<Dialog.Footer class="gap-2">
			<Button variant="ghost" onclick={() => (open = false)} disabled={submitting}>Cancel</Button>
			<Button variant={canAddExceptions ? 'outline' : 'default'} onclick={() => mark(false)} disabled={submitting}>
				{#if submitting && !canAddExceptions}<Spinner size="sm" class="mr-2" />{/if}
				Just mark
			</Button>
			{#if canAddExceptions}
				<Button onclick={() => mark(true)} disabled={!ready || submitting}>
					{#if submitting}<Spinner size="sm" class="mr-2" />{/if}
					{chosen.length === 0 ? 'Mark and add exceptions' : `Mark and add ${count(chosen.length, 'exception')}`}
				</Button>
			{/if}
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
