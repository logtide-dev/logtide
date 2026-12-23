<!-- The rules of a step, all chosen: take away the ones not wanted, then start the rest in test. -->
<script lang="ts">
	import * as Dialog from '$lib/components/ui/dialog';
	import { Button } from '$lib/components/ui/button';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import Spinner from '$lib/components/Spinner.svelte';
	import type { StepRule } from './coverage-steps';

	interface Props {
		open: boolean;
		title: string;
		rules: StepRule[];
		/** "Add" or "Switch on", before the number of rules. */
		verb: string;
		/** Throws with the message to show. */
		onConfirm: (keys: string[]) => Promise<void>;
	}

	let { open = $bindable(false), title, rules, verb, onConfirm }: Props = $props();

	let left = $state<string[]>([]);
	let busy = $state(false);
	let error = $state('');

	$effect(() => {
		if (!open) return;
		left = [];
		error = '';
	});

	const chosen = $derived(rules.filter((r) => !left.includes(r.key)).map((r) => r.key));
	const count = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'rule' : 'rules'}`;

	async function confirm() {
		busy = true;
		error = '';
		try {
			await onConfirm(chosen);
			open = false;
		} catch (e) {
			error = e instanceof Error ? e.message : 'That did not work';
		} finally {
			busy = false;
		}
	}
</script>

<Dialog.Root bind:open={() => open, (next) => (open = next || busy)}>
	<Dialog.Content class="max-w-2xl">
		<Dialog.Header>
			<Dialog.Title>{title}</Dialog.Title>
			<Dialog.Description>
				In test a rule records what it finds, opens no incident and notifies nobody. A technique counts as covered once its rule is in production.
			</Dialog.Description>
		</Dialog.Header>

		<ul data-dialog-scroll-body class="max-h-[50vh] divide-y divide-border overflow-y-auto" aria-label="Rules">
			{#each rules as rule (rule.key)}
				<li>
					<label class="flex min-h-9 items-center gap-2 py-1 text-sm max-md:min-h-11">
						<Checkbox
							aria-label="Select {rule.title}"
							disabled={busy}
							checked={!left.includes(rule.key)}
							onCheckedChange={(on) => (left = on === true ? left.filter((k) => k !== rule.key) : [...left, rule.key])}
						/>
						<span class="min-w-0 flex-1 break-words">{rule.title}</span>
						{#if rule.level}<span class="shrink-0 text-xs text-muted-foreground">{rule.level}</span>{/if}
					</label>
				</li>
			{/each}
		</ul>
		{#if error}<p role="alert" class="text-sm text-destructive-text">{error}</p>{/if}

		<Dialog.Footer>
			<Button variant="outline" disabled={busy} onclick={() => (open = false)}>Cancel</Button>
			<Button disabled={busy || chosen.length === 0} onclick={confirm}>
				{#if busy}<Spinner size="sm" />{/if}
				{verb} {count(chosen.length)} in test
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
