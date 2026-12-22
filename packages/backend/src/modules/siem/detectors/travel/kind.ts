/** Impossible travel as a kind of detector. */
import { forgetDetectors } from '../trigger.js';
import type { DetectorKind } from '../types.js';
import { forgetProposals, previewTravel, waitingProposals } from './analyst.js';
import { travelConfigSchema, type TravelConfig } from './config.js';
import { travelRoutes } from './routes.js';

export const travelKind: DetectorKind = {
  type: 'impossible_travel',
  defaults: { severity: 'high', opensIncident: true },
  canOpenIncidents: true,
  takesEmailRecipients: false,
  parseConfig: (config) => travelConfigSchema.parse(config),
  preview: ({ organizationId, projectId }, config) =>
    previewTravel(organizationId, { projectId, config: config as TravelConfig }),
  onChange: forgetDetectors,
  // Proposals made while nobody was told: an analyst is asked again, with a notice.
  onPromote: (detector, organizationId) => forgetProposals(organizationId, detector.id),
  summarize: waitingProposals,
  routes: travelRoutes,
};
