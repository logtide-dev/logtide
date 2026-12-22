import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
const api = vi.hoisted(() => ({ getEmailStatus: vi.fn(), sendTestEmail: vi.fn() }));
vi.mock('$lib/api/admin', () => ({ adminAPI: api }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('$lib/stores/toast', () => ({ toastStore: toast }));

import Card from './EmailStatusCard.svelte';

const status = {
	configured: true,
	host: 'smtp.example.com',
	port: 587,
	secure: false,
	from: 'noreply@example.com',
	lastSuccessAt: '2026-12-01T10:00:00.000Z',
	lastFailureAt: '2026-12-02T10:00:00.000Z',
	lastError: '535 authentication failed',
};

describe('email status card', () => {
	beforeEach(() => {
		for (const fn of [...Object.values(api), ...Object.values(toast)]) fn.mockReset();
		api.getEmailStatus.mockResolvedValue(status);
	});

	it('shows the server, the last error and sends a test', async () => {
		api.sendTestEmail.mockResolvedValue({ success: true, to: 'me@example.com' });
		render(Card);
		expect(await screen.findByText('smtp.example.com:587')).toBeInTheDocument();
		expect(screen.getByText('535 authentication failed')).toBeInTheDocument();
		expect(screen.getByText('Last send failed')).toBeInTheDocument();

		await fireEvent.click(screen.getByRole('button', { name: 'Send test email' }));

		await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Test email sent to me@example.com'));
		expect(api.getEmailStatus).toHaveBeenCalledTimes(2);
	});

	it('says why a test failed', async () => {
		api.sendTestEmail.mockRejectedValue(new Error('connect ECONNREFUSED'));
		render(Card);
		await fireEvent.click(await screen.findByRole('button', { name: 'Send test email' }));

		expect(await screen.findByRole('alert')).toHaveTextContent('connect ECONNREFUSED');
	});

	it('offers no test without SMTP', async () => {
		api.getEmailStatus.mockResolvedValue({ ...status, configured: false, host: null });
		render(Card);

		expect(await screen.findByText(/SMTP is not configured/)).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Send test email' })).toBeNull();
	});
});
