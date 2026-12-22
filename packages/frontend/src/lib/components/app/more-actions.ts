import type { Component } from 'svelte';

/** An entry of the "..." menu of a page or of a row: a link, or something to do. */
export interface MoreAction {
  label: string;
  icon?: Component<any>;
  href?: string;
  onSelect?: () => void;
  disabled?: boolean;
  /** Deletes something: set apart, at the end. */
  destructive?: boolean;
}
