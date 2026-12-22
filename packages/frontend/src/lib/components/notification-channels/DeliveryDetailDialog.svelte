<script lang="ts">
	import * as Dialog from '$lib/components/ui/dialog';
	import Button from '$lib/components/ui/button/button.svelte';
	import Spinner from '$lib/components/Spinner.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import { getWebhookDelivery } from '$lib/api/webhook-deliveries';
	import { explainDeliveryError } from '$lib/utils/delivery-error';
	import type { WebhookDelivery, WebhookDeliveryAttempt, WebhookDeliveryStatus } from '@logtide/shared';

	interface Props {
		/** The delivery on show; null closes the dialog. */
		deliveryId: string | null;
		channelNames: Record<string, string>;
	}

	let { deliveryId = $bindable(null), channelNames }: Props = $props();

	const STATUS_TEXT: Record<WebhookDeliveryStatus, string> = {
		pending: 'Pending: waiting to be sent',
		delivered: 'Delivered',
		failed: 'Retrying',
		dead: 'Dead letter: no more attempts',
	};

	let data = $state<{ delivery: WebhookDelivery; attempts: WebhookDeliveryAttempt[] } | null>(null);
	let error = $state<string | null>(null);

	async function load(id: string) {
		data = null;
		error = null;
		try {
			const result = await getWebhookDelivery(id);
			if (id === deliveryId) data = result;
		} catch (e) {
			if (id === deliveryId) error = e instanceof Error ? e.message : 'Request failed';
		}
	}

	$effect(() => {
		if (deliveryId) void load(deliveryId);
	});

	const meta = $derived((data?.delivery.metadata ?? {}) as Record<string, unknown>);
	const destination = $derived.by(() => {
		if (!data) return '';
		const name = typeof meta.channelId === 'string' ? channelNames[meta.channelId] : undefined;
		const host = URL.canParse(data.delivery.url) ? new URL(data.delivery.url).host : 'Unknown host';
		return name ? `${name} (${host})` : host;
	});
	const attempts = $derived([...(data?.attempts ?? [])].reverse());
</script>

<Dialog.Root
	open={!!deliveryId}
	onOpenChange={(open) => {
		if (!open) deliveryId = null;
	}}
>
	<Dialog.Content class="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
		<Dialog.Header>
			<Dialog.Title>Delivery details</Dialog.Title>
			<Dialog.Description>
				Status and attempts. Keys, tokens and full addresses are never shown.
			</Dialog.Description>
		</Dialog.Header>

		{#if error}
			<div role="alert" class="flex flex-wrap items-center gap-3 text-sm">
				<span>Could not load the delivery: {error}</span>
				<Button variant="outline" size="sm" onclick={() => deliveryId && load(deliveryId)}>Retry</Button>
			</div>
		{:else if !data}
			<div class="flex justify-center py-8"><Spinner /></div>
		{:else}
			{@const d = data.delivery}
			<dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
				<dt class="text-muted-foreground">Status</dt>
				<dd>{STATUS_TEXT[d.status] ?? d.status}</dd>
				<dt class="text-muted-foreground">Event</dt>
				<dd class="break-all font-mono text-xs">{d.eventType}</dd>
				<dt class="text-muted-foreground">Destination</dt>
				<dd class="break-all">{destination}</dd>
				{#if typeof meta.ruleName === 'string'}
					<dt class="text-muted-foreground">Rule</dt>
					<dd class="break-words">{meta.ruleName}</dd>
				{/if}
				<dt class="text-muted-foreground">Created</dt>
				<dd><Timestamp value={d.createdAt} showZone /></dd>
				{#if d.nextAttemptAt}
					<dt class="text-muted-foreground">Next attempt</dt>
					<dd><Timestamp value={d.nextAttemptAt} showZone /></dd>
				{/if}
				{#if meta.resentFrom}
					<dt class="text-muted-foreground">Origin</dt>
					<dd>Sent again by hand from an earlier delivery</dd>
				{/if}
				{#if d.lastError && d.status !== 'delivered'}
					<dt class="text-muted-foreground">Last error</dt>
					<dd class="break-words">
						{#if explainDeliveryError(d.lastError)}<p>{explainDeliveryError(d.lastError)}</p>{/if}
						<p class="font-mono text-xs text-destructive-text">{d.lastError}</p>
					</dd>
				{/if}
			</dl>

			<h3 class="text-sm font-semibold">Attempts</h3>
			{#if attempts.length === 0}
				<p class="text-sm text-muted-foreground">No attempt was made yet.</p>
			{:else}
				<ol class="space-y-2">
					{#each attempts as attempt (attempt.id)}
						<li class="rounded-md border p-3 text-sm">
							<p class="font-medium">
								Attempt {attempt.attemptNumber}:
								{attempt.statusCode ? `HTTP ${attempt.statusCode}` : attempt.error ? 'no answer' : 'sent'}
							</p>
							<p class="text-xs text-muted-foreground">
								<Timestamp value={attempt.createdAt} />
								{#if attempt.durationMs !== null} · {attempt.durationMs.toLocaleString('en-US')} ms{/if}
							</p>
							{#if attempt.error}
								<p class="mt-1 break-words font-mono text-xs text-destructive-text">{attempt.error}</p>
							{/if}
							{#if attempt.responseExcerpt}
								<pre class="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">{attempt.responseExcerpt}</pre>
							{/if}
						</li>
					{/each}
				</ol>
			{/if}
		{/if}
	</Dialog.Content>
</Dialog.Root>
