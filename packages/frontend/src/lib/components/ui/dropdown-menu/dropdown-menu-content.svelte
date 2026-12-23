<script lang="ts">
	import { cn } from "$lib/utils.js";
	import { DropdownMenu as DropdownMenuPrimitive } from "bits-ui";

	let {
		ref = $bindable(null),
		sideOffset = 4,
		collisionPadding = 8,
		avoidCollisions = true,
		portalProps,
		class: className,
		onCloseAutoFocus,
		...restProps
	}: DropdownMenuPrimitive.ContentProps & {
		portalProps?: DropdownMenuPrimitive.PortalProps;
	} = $props();

	// An entry may open a dialog. The menu goes away after it, and must not take the focus back to its
	// button: the dialog would push the first click in a field, and what is typed there, away.
	const dialogs = () => [...document.querySelectorAll('[role=dialog][data-state=open], [role=alertdialog][data-state=open]')];
	let before: Element[] = [];
	$effect(() => {
		if (ref) before = dialogs();
	});
	function giveBackFocus(e: Event) {
		onCloseAutoFocus?.(e);
		if (dialogs().some((d) => !before.includes(d))) e.preventDefault();
	}
</script>

<DropdownMenuPrimitive.Portal {...portalProps}>
	<DropdownMenuPrimitive.Content
		bind:ref
		{sideOffset}
		{collisionPadding}
		{avoidCollisions}
		class={cn(
			"bg-popover text-popover-foreground data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 min-w-[8rem] max-w-[calc(100vw-1rem)] max-h-[var(--bits-floating-available-height)] overflow-y-auto overflow-x-hidden rounded-md border p-1 shadow-md outline-none",
			className
		)}
		onCloseAutoFocus={giveBackFocus}
		{...restProps}
	/>
</DropdownMenuPrimitive.Portal>
