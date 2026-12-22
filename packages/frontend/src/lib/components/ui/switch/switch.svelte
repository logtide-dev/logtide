<script lang="ts">
	import { Switch as SwitchPrimitive, type WithoutChildrenOrChild } from "bits-ui";
	import { cn } from "$lib/utils.js";

	let {
		ref = $bindable(null),
		class: className,
		checked = $bindable(false),
		...restProps
	}: WithoutChildrenOrChild<SwitchPrimitive.RootProps> = $props();
</script>

<!-- Drawn 32 by 18; the invisible part around it makes the target 40 by 28, and 48 by 44 on phones. -->
<SwitchPrimitive.Root
	bind:ref
	bind:checked
	class={cn(
		"peer relative inline-flex h-[18px] w-8 shrink-0 cursor-pointer items-center rounded-full border p-px transition-colors before:absolute before:-inset-x-1 before:-inset-y-[6px] before:content-[''] max-md:before:-inset-x-2 max-md:before:-inset-y-[14px]",
		"focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
		"data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=unchecked]:border-muted-foreground data-[state=unchecked]:bg-muted-foreground/40",
		"disabled:cursor-not-allowed disabled:border-dashed disabled:opacity-50",
		className
	)}
	{...restProps}
>
	<SwitchPrimitive.Thumb
		class="pointer-events-none block size-3.5 rounded-full bg-primary-foreground shadow-sm transition-transform data-[state=checked]:translate-x-3.5 data-[state=unchecked]:translate-x-0"
	/>
</SwitchPrimitive.Root>
