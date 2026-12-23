// ============================================================================
// Size limits of a dashboard
// ============================================================================
//
// A dashboard stored before these limits may be over them: it still loads and
// can be saved with as much as it has, or less.

import { DASHBOARD_MAX_PANELS, type PanelInstance } from '@logtide/shared';

/** The YAML of an imported dashboard, as text and once its aliases are written out. */
export const MAX_DASHBOARD_YAML_BYTES = 1024 * 1024;
export const MAX_DASHBOARD_WRITTEN_BYTES = 2 * 1024 * 1024;
export const MAX_DASHBOARD_PANELS = DASHBOARD_MAX_PANELS;
/** Alert rules or monitors picked in one panel. */
export const MAX_PANEL_IDS = 200;
/** What a request may carry at all, so an older, larger dashboard can be saved back. */
export const PANELS_CEILING = 1000;
export const PANEL_IDS_CEILING = 5000;

const ID_LISTS = ['ruleIds', 'monitorIds'] as const;

const CHOICE_LISTS = ['levels', 'showPercentiles', 'severities', 'series', 'builtinColumns'] as const;

/**
 * A stored panel read with each choice once, so one that repeats a level or a
 * series more times than there are still passes the schema when saved back.
 */
export function uniqueChoices(panel: PanelInstance): PanelInstance {
  const config = panel.config as unknown as Record<string, unknown> | undefined;
  if (!config) return panel;
  let changed: Record<string, unknown> | null = null;
  for (const field of CHOICE_LISTS) {
    const list = config[field];
    if (!Array.isArray(list)) continue;
    const unique = [...new Set(list)];
    if (unique.length < list.length) (changed ??= { ...config })[field] = unique;
  }
  return changed ? ({ ...panel, config: changed } as unknown as PanelInstance) : panel;
}

export class DashboardLimitError extends Error {}

/**
 * Throws when the panels are over a limit. It runs before the schema and takes
 * anything: only lengths are read. `stored` is what the dashboard holds now.
 */
export function assertPanelLimits(panels: unknown[], stored: PanelInstance[] = []): void {
  const maxPanels = Math.max(MAX_DASHBOARD_PANELS, stored.length);
  if (panels.length > maxPanels) {
    throw new DashboardLimitError(`A dashboard can have at most ${MAX_DASHBOARD_PANELS} panels`);
  }
  const before = new Map(stored.map((p) => [p.id, p.config as unknown as Record<string, unknown>]));
  for (const panel of panels) {
    const { id, config } = (panel ?? {}) as { id?: unknown; config?: Record<string, unknown> };
    for (const field of ID_LISTS) {
      const list = config?.[field];
      if (!Array.isArray(list) || list.length <= MAX_PANEL_IDS) continue;
      const old = before.get(id as string)?.[field];
      if (Array.isArray(old) && list.length <= old.length) continue;
      throw new DashboardLimitError(`A panel can list at most ${MAX_PANEL_IDS} ids in "${field}"`);
    }
  }
}
