<!-- Tabs that are pages: links with an address each, in the look of ui/tabs. Scrolls sideways on a phone. -->
<script lang="ts">
  import { keyboardTabs } from '$lib/utils/page-shortcuts';

  interface Tab {
    id: string;
    label: string;
    href: string;
  }

  interface Props {
    /** Accessible name of the bar. */
    label: string;
    tabs: Tab[];
    /** Id of the tab of this page. */
    active: string | null;
    class?: string;
  }

  let { label, tabs, active, class: className = '' }: Props = $props();

  // Sideways only: scrollIntoView could move the page too.
  function keepInView(id: string | null) {
    return (nav: HTMLElement) => {
      const tab = nav.querySelector<HTMLElement>('[aria-current="page"]');
      if (id && tab && nav.scrollWidth > nav.clientWidth) {
        nav.scrollLeft = tab.offsetLeft - nav.offsetLeft - (nav.clientWidth - tab.offsetWidth) / 2;
      }
    };
  }
</script>

<nav aria-label={label} class="max-w-full overflow-x-auto print:hidden {className}" {@attach keepInView(active)}>
  <ul {@attach keyboardTabs()} class="inline-flex h-10 items-center rounded-md bg-muted p-1 text-muted-foreground max-md:h-12">
    {#each tabs as tab (tab.id)}
      <li class="h-full">
        <a
          data-tab
          href={tab.href}
          aria-current={tab.id === active ? 'page' : undefined}
          class="inline-flex h-full items-center justify-center whitespace-nowrap rounded-sm px-3 text-sm font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring
            {tab.id === active ? 'bg-background text-foreground shadow-sm' : 'hover:text-foreground'}"
        >
          {tab.label}
        </a>
      </li>
    {/each}
  </ul>
</nav>
