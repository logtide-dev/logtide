import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/svelte';
import OtlpGrpcNotice from './OtlpGrpcNotice.svelte';

describe('OtlpGrpcNotice', () => {
  it('says why gRPC is not running', () => {
    const { container } = render(OtlpGrpcNotice, {
      grpc: { status: 'failed', port: 4317, tls: false, error: 'Port 4317 is already in use' },
    });
    expect(container.textContent).toContain('OTLP over gRPC is not running');
    expect(container.textContent).toContain('Port 4317 is already in use');
  });

  it.each(['listening', 'disabled', 'stopped'] as const)('says nothing when it is %s', (status) => {
    const { container } = render(OtlpGrpcNotice, { grpc: { status, port: 4317, tls: false, error: null } });
    expect(container.textContent?.trim()).toBe('');
  });
});
