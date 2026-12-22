import type { Component } from 'svelte';
import CircleAlert from '@lucide/svelte/icons/circle-alert';
import CircleCheck from '@lucide/svelte/icons/circle-check';
import CircleDashed from '@lucide/svelte/icons/circle-dashed';
import CircleDot from '@lucide/svelte/icons/circle-dot';
import CircleHelp from '@lucide/svelte/icons/circle-help';
import CircleOff from '@lucide/svelte/icons/circle-off';
import CirclePause from '@lucide/svelte/icons/circle-pause';
import CircleX from '@lucide/svelte/icons/circle-x';
import Clock from '@lucide/svelte/icons/clock';
import EyeOff from '@lucide/svelte/icons/eye-off';
import TriangleAlert from '@lucide/svelte/icons/triangle-alert';

const ICONS: Record<string, unknown> = {
  open: CircleAlert,
  warning: TriangleAlert,
  firing: TriangleAlert,
  down: CircleX,
  failed: CircleX,
  acknowledged: CircleDot,
  investigating: CircleDot,
  in_progress: CircleDot,
  resolved: CircleCheck,
  ok: CircleCheck,
  up: CircleCheck,
  active: CircleCheck,
  false_positive: EyeOff,
  'false-positive': EyeOff,
  ignored: EyeOff,
  muted: EyeOff,
  snoozed: Clock,
  paused: CirclePause,
  disabled: CircleOff,
  unknown: CircleHelp,
  pending: CircleDashed,
};

/** The shape that goes with a state, so it is never told by colour alone. */
export function stateIcon(state: string): Component {
  const key = String(state ?? '').trim().toLowerCase();
  return (Object.prototype.hasOwnProperty.call(ICONS, key) ? ICONS[key] : CircleAlert) as Component;
}
