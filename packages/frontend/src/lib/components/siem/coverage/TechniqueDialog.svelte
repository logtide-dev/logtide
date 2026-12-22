<script lang="ts">
	import * as Dialog from '$lib/components/ui/dialog';
	import Button from '$lib/components/ui/button/button.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import SeverityBadge from '$lib/components/siem/shared/SeverityBadge.svelte';
	import { getRecentDetections, type DetectionEvent } from '$lib/api/siem';
	import { detectionLink, incidentsLink } from '../shared/security-links';
	import { getMitreUrl, type CoverageRuleInfo, type TechniqueCoverage } from '@logtide/shared';
	import SigmaHQRules from './SigmaHQRules.svelte';
	import { REASON_TEXT, RULE_STATE_LABEL, STATE_STYLE, exceptionText, matchText } from './coverage-model';

	interface Props {
		technique: TechniqueCoverage | null;
		rules: CoverageRuleInfo[];
		organizationId: string;
		projectId?: string;
		from: string;
		to: string;
		onClose: () => void;
		onSelect: (technique: TechniqueCoverage) => void;
		/** Owners and admins import SigmaHQ rules from here. */
		canManage?: boolean;
		onImported?: () => void;
	}

	let { technique, rules, organizationId, projectId, from, to, onClose, onSelect, canManage = false, onImported = () => {} }: Props = $props();

	const own = $derived(technique ? rules.filter((r) => technique.ruleIds.includes(r.id)) : []);

	let detections = $state<DetectionEvent[]>([]);
	let loading = $state(false);
	let failed = $state(false);
	let sequence = 0;

	$effect(() => {
		const id = technique?.id;
		const request = { organizationId, projectId, from, to };
		const current = ++sequence;
		detections = [];
		failed = false;
		if (!id) return;
		loading = true;
		getRecentDetections({ ...request, technique: id, category: 'security', limit: 10 })
			.then((result) => {
				if (current === sequence) detections = result.detections;
			})
			.catch(() => {
				if (current === sequence) failed = true;
			})
			.finally(() => {
				if (current === sequence) loading = false;
			});
	});
</script>

<Dialog.Root open={!!technique} onOpenChange={(open) => !open && onClose()}>
	<Dialog.Content class="max-h-[85vh] max-w-2xl overflow-y-auto">
		{#if technique}
			{@const style = STATE_STYLE[technique.state]}
			<Dialog.Header>
				<Dialog.Title>{technique.id} {technique.name}</Dialog.Title>
				<Dialog.Description>
					<span class="inline-flex items-center gap-1.5">
						<style.icon class="h-4 w-4 {style.mark}" aria-hidden="true" />
						{style.label}
					</span>
					<a class="ml-3 text-primary-text hover:underline" href={getMitreUrl(technique.id)} target="_blank" rel="noopener noreferrer">
						Read on attack.mitre.org
					</a>
				</Dialog.Description>
			</Dialog.Header>

			{#if technique.reasons.length}
				<section aria-label="Why it is limited">
					<h3 class="text-sm font-semibold">Why it is limited</h3>
					<ul class="list-disc pl-5 text-sm">
						{#each technique.reasons as reason (reason)}
							<li>{REASON_TEXT[reason]}</li>
						{/each}
					</ul>
				</section>
			{/if}

			{#if technique.subtechniques.length}
				<section>
					<h3 class="text-sm font-semibold">Sub-techniques</h3>
					<ul class="mt-1 flex flex-wrap gap-1">
						{#each technique.subtechniques as sub (sub.id)}
							{@const subStyle = STATE_STYLE[sub.state]}
							<li>
								<button
									type="button"
									class="flex min-h-8 items-center gap-1 rounded-md border px-2 text-xs max-md:min-h-11 {subStyle.tile}"
									onclick={() => onSelect(sub)}
								>
									<subStyle.icon class="h-3.5 w-3.5 {subStyle.mark}" aria-hidden="true" />
									<span class="sr-only">{subStyle.label}: </span>{sub.id} {sub.name}
								</button>
							</li>
						{/each}
					</ul>
				</section>
			{/if}

			<section>
				<h3 class="text-sm font-semibold">Rules ({own.length})</h3>
				{#if own.length === 0}
					<p class="text-sm text-muted-foreground">No rule of yours names this technique.</p>
				{:else}
					<ul class="divide-y divide-border">
						{#each own as rule (rule.id)}
							<li class="py-2 text-sm">
								<a class="font-medium hover:underline" href="/dashboard/security/rules/{rule.id}">{rule.title}</a>
								<div class="text-xs text-muted-foreground">{RULE_STATE_LABEL[rule.state]}. {matchText(rule)}</div>
								{#if exceptionText(rule)}
									<div class="text-xs {rule.muted ? 'text-warning-text' : 'text-muted-foreground'}">{exceptionText(rule)}</div>
								{/if}
							</li>
						{/each}
					</ul>
				{/if}
			</section>

			<SigmaHQRules {organizationId} technique={technique.id} {canManage} {onImported} />

			<section aria-live="polite">
				<h3 class="text-sm font-semibold">Detections in the period ({technique.detections.toLocaleString('en-US')})</h3>
				{#if technique.externalDetections}
					<p class="text-sm text-muted-foreground">{technique.externalDetections.toLocaleString('en-US')} more seen from Wazuh. They do not count as coverage.</p>
				{/if}
				{#if loading}
					<p class="text-sm text-muted-foreground">Loading detections</p>
				{:else if failed}
					<p class="text-sm text-destructive-text">Could not load the detections.</p>
				{:else if detections.length === 0}
					<p class="text-sm text-muted-foreground">No detections in this period.</p>
				{:else}
					<ul class="divide-y divide-border">
						{#each detections as d (d.id)}
							{@const href = detectionLink(d)}
							<li class="flex flex-wrap items-center gap-2 py-2 text-sm">
								<SeverityBadge severity={d.severity} />
								{#if href}
									<a class="hover:underline" {href}>{d.ruleTitle}</a>
								{:else}
									<span>{d.ruleTitle}</span>
								{/if}
								<span class="text-muted-foreground">{d.service}</span>
								<span class="ml-auto text-xs text-muted-foreground"><Timestamp value={d.time} /></span>
							</li>
						{/each}
					</ul>
				{/if}
			</section>

			<Dialog.Footer>
				<Button variant="outline" href={incidentsLink({ technique: technique.id })}>View incidents</Button>
			</Dialog.Footer>
		{/if}
	</Dialog.Content>
</Dialog.Root>
