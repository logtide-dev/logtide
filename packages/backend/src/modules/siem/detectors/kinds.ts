/** The kinds of detector there are: a new one adds itself here. */
import { travelKind } from './travel/kind.js';
import type { DetectorKind, DetectorType } from './types.js';
import { volumeKind } from './volume/kind.js';

export const DETECTOR_KINDS: DetectorKind[] = [travelKind, volumeKind];

export const detectorKind = (type: DetectorType): DetectorKind | undefined =>
  DETECTOR_KINDS.find((k) => k.type === type);
