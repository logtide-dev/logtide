<script lang="ts">
  import { onMount } from "svelte";
  import { browser } from "$app/environment";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { authStore } from "$lib/stores/auth";
  import { authAPI } from "$lib/api/auth";
  import { currentOrganization } from "$lib/stores/organization";
  import { toastStore } from "$lib/stores/toast";
  import { shortcutsStore } from "$lib/stores/shortcuts";
  import NotificationBell from "$lib/components/NotificationBell.svelte";
  import { layoutStore, type ContentDensity } from "$lib/stores/layout";
  import { getPlatform } from "$lib/utils/keyboard";
  import CommandPalette from "$lib/components/CommandPalette.svelte";
  import ShortcutsHelpModal from "$lib/components/ShortcutsHelpModal.svelte";
  import Button from "$lib/components/ui/button/button.svelte";
  import { DropdownMenu as DropdownMenuPrimitive, Tooltip as TooltipPrimitive } from "bits-ui";
  import DropdownMenuContent from "$lib/components/ui/dropdown-menu/dropdown-menu-content.svelte";
  import DropdownMenuItem from "$lib/components/ui/dropdown-menu/dropdown-menu-item.svelte";
  import DropdownMenuLabel from "$lib/components/ui/dropdown-menu/dropdown-menu-label.svelte";
  import DropdownMenuSeparator from "$lib/components/ui/dropdown-menu/dropdown-menu-separator.svelte";

  const DropdownMenu = DropdownMenuPrimitive.Root;
  const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;
  const DropdownMenuGroup = DropdownMenuPrimitive.Group;
  import Building2 from "@lucide/svelte/icons/building-2";
  import Settings from "@lucide/svelte/icons/settings";
  import LogOut from "@lucide/svelte/icons/log-out";
  import Menu from "@lucide/svelte/icons/menu";
  import X from "@lucide/svelte/icons/x";
  import PanelLeftClose from "@lucide/svelte/icons/panel-left-close";
  import PanelLeft from "@lucide/svelte/icons/panel-left";
  import LayoutGrid from "@lucide/svelte/icons/layout-grid";
  import Check from "@lucide/svelte/icons/check";
  import SearchIcon from "@lucide/svelte/icons/search";
  import Footer from "$lib/components/Footer.svelte";
  import EmailVerificationBanner from "$lib/components/EmailVerificationBanner.svelte";
  import QuotaBanner from "$lib/components/QuotaBanner.svelte";
  import OrganizationPausedBanner from "$lib/components/OrganizationPausedBanner.svelte";
  import ProjectHealthBanner from "$lib/components/projects/ProjectHealthBanner.svelte";
  import TermsAcceptanceModal from "$lib/components/TermsAcceptanceModal.svelte";
  import OnboardingChecklist from "$lib/components/OnboardingChecklist.svelte";
  import { checklistStore } from "$lib/stores/checklist";
  import Rocket from "@lucide/svelte/icons/rocket";
  import ThemeToggle from "$lib/components/ThemeToggle.svelte";
  import SidebarNav from "$lib/components/shell/SidebarNav.svelte";
  import HeaderBreadcrumb from "$lib/components/shell/HeaderBreadcrumb.svelte";
  import { logoPath } from "$lib/utils/theme";


  interface Props {
    children?: import("svelte").Snippet;
  }

  let { children }: Props = $props();

  let user = $state<any>(null);
  let token = $state<string | null>(null);
  let mobileMenuOpen = $state(false);
  let sidebarVisible = $state(true);
  let contentDensity = $state<ContentDensity>('compact');

  $effect(() => {
    const unsubscribe = layoutStore.subscribe((state) => {
      sidebarVisible = state.sidebarVisible;
      contentDensity = state.contentDensity;
    });
    return unsubscribe;
  });

  $effect(() => {
    if (!browser) return;

    const unsubscribe = authStore.subscribe((state) => {
      user = state.user;
      token = state.token;
    });

    return unsubscribe;
  });


  // Close the drawer on any route change (links, palette, browser back)
  $effect(() => {
    void page.url.pathname;
    mobileMenuOpen = false;
  });

  function onWindowKeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && mobileMenuOpen) mobileMenuOpen = false;
  }

  async function handleLogout() {
    // Revoke the server-side session so the token cannot be reused. Best-effort:
    // still clear local state and redirect even if the request fails.
    if (token) {
      try {
        await authAPI.logout(token);
      } catch (e) {
        console.error("Logout request failed", e);
      }
    }
    authStore.clearAuth();
    goto("/login");
  }

  // Install keyboard shortcuts handler
  onMount(() => {
    shortcutsStore.install();

    // First-time hint toast
    let hintTimer: ReturnType<typeof setTimeout> | null = null;
    if (!shortcutsStore.hasShownHint()) {
      const mod = getPlatform().modSymbol;
      // Mark as shown immediately so a fast unmount before the toast fires
      // does not cause the hint to reappear on the next mount.
      shortcutsStore.markHintShown();
      hintTimer = setTimeout(() => {
        // In the middle: at the right it would cover the buttons of a side panel.
        toastStore.info(`Tip: press ${mod}+K for the command palette, or ? for shortcuts`, 8000, 'bottom-center');
      }, 3000);
    }

    return () => {
      if (hintTimer) clearTimeout(hintTimer);
      shortcutsStore.uninstall();
    };
  });
</script>

<svelte:window onkeydown={onWindowKeydown} />

<TooltipPrimitive.Provider>
<div class="min-h-screen bg-background">
  {#if sidebarVisible}
  <aside
    class="hidden lg:flex fixed left-0 top-0 h-screen w-64 flex-col border-r border-border bg-card z-40"
  >
    <!-- Same height as the page header so their bottom borders line up. -->
    <div class="h-16 shrink-0 px-6 flex items-center justify-center border-b border-border">
      <a href="/dashboard"
        class="flex items-center hover:opacity-80 transition-opacity"
      >
        <img src={$logoPath} alt="LogTide" class="h-12 w-auto" />
      </a>
    </div>

    <SidebarNav pathname={page.url.pathname} search={page.url.search} isAdmin={!!user?.is_admin} />

    <!-- Onboarding Checklist -->
    <div class="p-4 border-t border-border">
      <OnboardingChecklist />
    </div>
  </aside>
  {/if}

  <!-- Mobile menu: always rendered so the slide animation plays; hidden and inert when closed -->
  {#if mobileMenuOpen}
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div
      class="fixed inset-0 bg-background/80 backdrop-blur-sm z-50 lg:hidden"
      aria-hidden="true"
      onclick={() => (mobileMenuOpen = false)}
    ></div>
  {/if}

  <aside
    data-drawer
    aria-hidden={mobileMenuOpen ? undefined : "true"}
    inert={!mobileMenuOpen}
    class="fixed left-0 top-0 h-screen w-64 flex flex-col border-r border-border bg-card z-50 lg:hidden transform transition-[transform,visibility] duration-300 ease-in-out {mobileMenuOpen
      ? 'translate-x-0 visible'
      : '-translate-x-full invisible pointer-events-none'}"
  >
    <div class="h-16 shrink-0 px-6 flex items-center justify-between border-b border-border">
      <a href="/dashboard" class="flex items-center hover:opacity-80 transition-opacity" onclick={() => (mobileMenuOpen = false)}>
        <img src={$logoPath} alt="LogTide" class="h-12 w-auto" />
      </a>
      <Button variant="ghost" size="icon" aria-label="Close menu" onclick={() => (mobileMenuOpen = false)}>
        <X class="w-5 h-5" />
      </Button>
    </div>


    <SidebarNav
      pathname={page.url.pathname}
      search={page.url.search}
      isAdmin={!!user?.is_admin}
      onNavigate={() => (mobileMenuOpen = false)}
    />

    <!-- Onboarding Checklist for Mobile -->
    <div class="p-4 border-t border-border">
      <OnboardingChecklist />
    </div>
  </aside>

  <div class="flex flex-col min-h-screen transition-[margin] duration-200 {sidebarVisible ? 'lg:ml-64' : 'lg:ml-0'}">
    <header
      class="h-16 border-b border-border bg-card px-4 sm:px-6 flex items-center justify-between gap-2"
    >
      <div class="flex items-center gap-2 sm:gap-4 min-w-0">
        <Button variant="ghost" size="icon" class="lg:hidden" aria-label="Open menu" onclick={() => (mobileMenuOpen = true)}>
          <Menu class="w-5 h-5" />
        </Button>

        {#if $currentOrganization}
          <HeaderBreadcrumb />
        {/if}
      </div>

      <div class="flex flex-shrink-0 items-center gap-1 sm:gap-2">
        <!-- Command Palette Trigger -->
        <button
          onclick={() => shortcutsStore.openCommandPalette()}
          class="hidden md:flex items-center gap-2 px-3 py-1.5 rounded-md border border-border bg-muted/50 text-muted-foreground text-sm hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
          title="Command palette"
        >
          <SearchIcon class="w-4 h-4" />
          <span class="text-xs">Search</span>
          <kbd class="ml-2 px-1.5 py-0.5 rounded border border-border bg-background text-[10px] font-mono">{getPlatform().modSymbol}K</kbd>
        </button>
        <Button variant="ghost" size="icon" class="md:hidden" aria-label="Search" onclick={() => shortcutsStore.openCommandPalette()}>
          <SearchIcon class="w-5 h-5" />
        </Button>

        <!-- Layout Controls -->
        <DropdownMenu>
          <DropdownMenuTrigger
            class="inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 hover:bg-accent hover:text-accent-foreground h-10 w-10 hidden lg:inline-flex"
            title="Layout settings"
            aria-label="Layout settings"
          >
            <LayoutGrid class="w-5 h-5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" class="w-56">
            <DropdownMenuLabel>Layout settings</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuLabel class="text-xs font-normal text-muted-foreground py-1">Content width</DropdownMenuLabel>
            <DropdownMenuItem
              onclick={() => layoutStore.setContentDensity('compact')}
              class="cursor-pointer"
            >
              <div class="flex items-center gap-2 w-full">
                {#if contentDensity === 'compact'}
                  <Check class="w-4 h-4" />
                {:else}
                  <div class="w-4 h-4"></div>
                {/if}
                <span>Compact</span>
                <span class="ml-auto text-xs text-muted-foreground">1280px</span>
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem
              onclick={() => layoutStore.setContentDensity('normal')}
              class="cursor-pointer"
            >
              <div class="flex items-center gap-2 w-full">
                {#if contentDensity === 'normal'}
                  <Check class="w-4 h-4" />
                {:else}
                  <div class="w-4 h-4"></div>
                {/if}
                <span>Normal</span>
                <span class="ml-auto text-xs text-muted-foreground">1536px</span>
              </div>
            </DropdownMenuItem>
            <DropdownMenuItem
              onclick={() => layoutStore.setContentDensity('wide')}
              class="cursor-pointer"
            >
              <div class="flex items-center gap-2 w-full">
                {#if contentDensity === 'wide'}
                  <Check class="w-4 h-4" />
                {:else}
                  <div class="w-4 h-4"></div>
                {/if}
                <span>Wide</span>
                <span class="ml-auto text-xs text-muted-foreground">Full</span>
              </div>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onclick={() => layoutStore.toggleSidebar()}
              class="cursor-pointer"
            >
              <div class="flex items-center gap-2 w-full">
                {#if sidebarVisible}
                  <PanelLeftClose class="w-4 h-4" />
                  <span>Hide sidebar</span>
                {:else}
                  <PanelLeft class="w-4 h-4" />
                  <span>Show sidebar</span>
                {/if}
              </div>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <ThemeToggle />

        <NotificationBell />

        <DropdownMenu>
          <DropdownMenuTrigger
            class="inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 hover:bg-accent hover:text-accent-foreground h-10 w-10 p-0"
            aria-label="Account menu"
          >
            <div
              class="w-8 h-8 rounded-full bg-primary flex items-center justify-center text-primary-foreground text-sm font-semibold"
            >
              {user?.name?.charAt(0)?.toUpperCase() || "U"}
            </div>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" class="w-56">
            <DropdownMenuLabel>
              <div class="flex flex-col space-y-1">
                <p class="text-sm font-medium leading-none">
                  {user?.name || "User"}
                </p>
                <p class="text-xs leading-none text-muted-foreground">
                  {user?.email || ""}
                </p>
              </div>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem
                onclick={() => goto("/dashboard/settings/account/profile")}
                class="cursor-pointer"
              >
                <Settings class="w-4 h-4 mr-2" />
                Account settings
              </DropdownMenuItem>
              <DropdownMenuItem
                onclick={() => goto("/dashboard/settings/general")}
                class="cursor-pointer"
              >
                <Building2 class="w-4 h-4 mr-2" />
                Organization settings
              </DropdownMenuItem>
              {#if $checklistStore.setupSkipped}
                <DropdownMenuItem
                  onclick={() => goto("/onboarding?resume=1")}
                  class="cursor-pointer"
                >
                  <Rocket class="w-4 h-4 mr-2" />
                  Resume setup
                </DropdownMenuItem>
              {/if}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onclick={handleLogout}
              class="text-destructive-text cursor-pointer"
            >
              <LogOut class="w-4 h-4 mr-2" />
              Log out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>

    <!-- overflow-x-clip, not overflow-auto: the document scrolls, and a non-scrolling scroll container here breaks position: sticky in every page. -->
    <main class="flex-1 min-w-0 overflow-x-clip bg-background">
      <EmailVerificationBanner />
      {#if $currentOrganization}
        <OrganizationPausedBanner organizationId={$currentOrganization.id} />
        <QuotaBanner organizationId={$currentOrganization.id} role={$currentOrganization.role} />
        <ProjectHealthBanner organizationId={$currentOrganization.id} />
      {/if}
      <TermsAcceptanceModal />
      {@render children?.()}
    </main>

    <Footer />
  </div>
</div>

<CommandPalette />
<ShortcutsHelpModal />
</TooltipPrimitive.Provider>
