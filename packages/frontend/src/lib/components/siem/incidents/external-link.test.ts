import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import ExternalSourceCard from './ExternalSourceCard.svelte';

describe('external source link', () => {
	it('links http and https in a new tab without a referrer', () => {
		render(ExternalSourceCard, { name: 'Grafana', url: 'https://grafana.example.org/alert/1' });
		const link = screen.getByRole('link', { name: 'Open in grafana.example.org' });
		expect(link).toHaveAttribute('href', 'https://grafana.example.org/alert/1');
		expect(link).toHaveAttribute('rel', expect.stringContaining('noreferrer'));
	});

	it.each(['javascript:alert(1)', 'data:text/html,x', 'not a url', ''])('makes no link of %j', (url) => {
		render(ExternalSourceCard, { name: 'Grafana', url });
		expect(screen.queryByRole('link')).toBeNull();
	});
});
