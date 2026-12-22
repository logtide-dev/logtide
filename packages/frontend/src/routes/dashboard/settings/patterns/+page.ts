import { redirect } from '@sveltejs/kit';
import type { PageLoad } from './$types';

// Renamed in 1.10: "patterns" now means the log patterns view.
export const load: PageLoad = ({ url }) => {
	redirect(308, '/dashboard/settings/identifiers' + url.search);
};
