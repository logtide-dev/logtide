import type { Component } from 'svelte';

/** An entry of the "..." menu of a page or of a row: a link, or something to do. */
export interface MoreAction {
  label: string;
  icon?: Component<any>;
  href?: string;
  onSelect?: () => void;
  disabled?: boolean;
  /** Why it cannot be done now. It can still be chosen: the page is told, so that it says why on a phone too. */
  reason?: string;
  /** Deletes something: set apart, at the end. */
  destructive?: boolean;
}
