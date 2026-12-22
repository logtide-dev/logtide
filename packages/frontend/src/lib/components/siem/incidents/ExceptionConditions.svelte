<script lang="ts">
	import type { ExceptionCondition, ExceptionOperator } from '@logtide/shared';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import { SelectField } from '$lib/components/ui/select';
	import X from '@lucide/svelte/icons/x';

	interface Props {
		conditions: ExceptionCondition[];
		/** Said after each label, to tell the rules of one dialog apart. */
		rule: string;
		/** Warns when only a service or a host is left, which other people use too. */
		warnShared?: boolean;
		onChange: (next: ExceptionCondition[]) => void;
	}

	let { conditions, rule, warnShared = false, onChange }: Props = $props();

	const MAX_CONDITIONS = 5;
	const MAX_VALUES = 50;
	const OPERATORS: { value: ExceptionOperator; label: string }[] = [
		{ value: 'equals', label: 'equals' },
		{ value: 'contains', label: 'contains' },
		{ value: 'in', label: 'is one of' },
		{ value: 'cidr', label: 'is in range' },
	];
	/** Operators that take several values; the others take one. */
	const many = (o: ExceptionOperator) => o === 'in' || o === 'cidr';

	// Text being typed for a new value, by condition. Values are never split on
	// commas: a user name may hold one.
	let drafts = $state<Record<number, string>>({});
	const uid = $props.id();

	function patch(i: number, change: Partial<ExceptionCondition>) {
		onChange(conditions.map((c, at) => (at === i ? { ...c, ...change } : c)));
	}

	function addValue(i: number) {
		const value = (drafts[i] ?? '').trim();
		const c = conditions[i];
		if (!value || c.values.includes(value) || c.values.length >= MAX_VALUES) return;
		drafts[i] = '';
		patch(i, { values: [...c.values, value] });
	}

	function setOperator(i: number, operator: ExceptionOperator) {
		const c = conditions[i];
		patch(i, { operator, values: many(operator) ? c.values : c.values.slice(0, 1) });
	}

	function remove(i: number) {
		drafts = {};
		onChange(conditions.filter((_, at) => at !== i));
	}
</script>

<div class="space-y-2">
	{#each conditions as c, i (i)}
		<fieldset class="space-y-2 rounded-md border p-2">
			<legend class="sr-only">Condition {i + 1} of {rule}</legend>
			<div class="flex flex-wrap items-center gap-2">
				<Input
					class="h-9 min-w-[9rem] flex-1"
					aria-label="Field of condition {i + 1}, {rule}"
					value={c.field}
					oninput={(e) => patch(i, { field: e.currentTarget.value })}
					list="{uid}-fields"
				/>
				<SelectField
					aria-label="Operator of condition {i + 1}, {rule}"
					class="h-9 w-32"
					value={c.operator}
					onValueChange={(v) => setOperator(i, v as ExceptionOperator)}
					options={OPERATORS}
				/>
				<Button variant="ghost" size="icon" aria-label="Remove condition {i + 1}, {rule}" onclick={() => remove(i)}>
					<X aria-hidden="true" />
				</Button>
			</div>
			{#if c.values.length > 0}
				<ul class="flex flex-wrap gap-1">
					{#each c.values as value (value)}
						<li class="flex max-w-full items-center gap-1 rounded-full border bg-muted px-2 py-0.5 text-xs">
							<span class="min-w-0 break-all font-mono">{value}</span>
							<button
								type="button"
								class="rounded-full p-0.5 hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
								aria-label="Remove {value}, {rule}"
								onclick={() => patch(i, { values: c.values.filter((v) => v !== value) })}
							>
								<X class="size-3" aria-hidden="true" />
							</button>
						</li>
					{/each}
				</ul>
			{/if}
			{#if many(c.operator) || c.values.length === 0}
				<div class="flex gap-2">
					<Input
						class="h-9"
						aria-label="New value of condition {i + 1}, {rule}"
						placeholder="Add a value"
						maxlength={500}
						bind:value={drafts[i]}
						onkeydown={(e: KeyboardEvent) => {
							if (e.key !== 'Enter') return;
							e.preventDefault();
							addValue(i);
						}}
					/>
					<Button variant="outline" size="sm" onclick={() => addValue(i)}>Add</Button>
				</div>
			{/if}
		</fieldset>
	{/each}
	{#if warnShared && conditions.length > 0 && conditions.every((c) => ['service', 'entity.host', 'level'].includes(c.field.trim()))}
		<p role="status" class="text-sm text-destructive-text">
			This silences the rule for everybody on that service or host. Add an address or a user to narrow it.
		</p>
	{/if}
	<datalist id="{uid}-fields">
		{#each ['service', 'entity.ip', 'entity.user', 'entity.host', 'message', 'level'] as f (f)}<option value={f}></option>{/each}
	</datalist>
	{#if conditions.length < MAX_CONDITIONS}
		<Button
			variant="outline"
			size="sm"
			onclick={() => onChange([...conditions, { field: '', operator: 'equals', values: [] }])}
		>
			Add condition<span class="sr-only"> for {rule}</span>
		</Button>
	{/if}
</div>
