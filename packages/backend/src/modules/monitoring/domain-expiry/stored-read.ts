/** Said after a notice that rests on an earlier read; empty for a fresh one. */
export function storedReadNote(registry: 'unavailable' | 'not_found' | undefined, readAt: string | null | undefined): string {
  if (!registry || !readAt) return '';
  const why = registry === 'not_found' ? 'The registry no longer lists the domain' : 'The registry is not answering';
  return `. ${why}: date last read on ${readAt.slice(0, 10)} ${readAt.slice(11, 16)} UTC`;
}
