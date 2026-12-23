<script lang="ts">
	import type { HTMLTableAttributes } from "svelte/elements";
	import type { WithElementRef } from "bits-ui";
	import { cn } from "$lib/utils.js";

	let {
		ref = $bindable(null),
		class: className,
		children,
		...restProps
	}: WithElementRef<HTMLTableAttributes> = $props();

	/** A table wider than its box can be scrolled with the keyboard: then, and only then, the box takes focus. */
	function scrollable(box: HTMLElement) {
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => {
			const wider = box.scrollWidth > box.clientWidth;
			if (wider) box.tabIndex = 0;
			else box.removeAttribute("tabindex");
			// Pinned columns style themselves on this.
			box.toggleAttribute("data-overflowing", wider);
		});
		observer.observe(box);
		if (box.firstElementChild) observer.observe(box.firstElementChild);
		return () => observer.disconnect();
	}
</script>

<div
	class="relative w-full overflow-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
	{@attach scrollable}
>
	<table bind:this={ref} class={cn("w-full caption-bottom text-sm", className)} {...restProps}>
		{@render children?.()}
	</table>
</div>
