import { redirect } from '@sveltejs/kit';
import { legacyTraceViewUrl } from '$lib/utils/trace-filters';
import type { PageLoad } from './$types';

/** Links from before the views had pages of their own (`?tab=map`, `?view=map`) go to the page of the view. */
export const load: PageLoad = ({ url }) => {
  const target = legacyTraceViewUrl(url);
  if (target) redirect(307, `${target.pathname}${target.search}`);
};
