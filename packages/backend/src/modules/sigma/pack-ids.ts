/** Sigma ids starting with this prefix belong to detection packs and cannot be imported. */
export const RESERVED_PACK_SIGMA_ID_PREFIX = 'pack-';

export function isReservedPackSigmaId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.toLowerCase().startsWith(RESERVED_PACK_SIGMA_ID_PREFIX);
}
