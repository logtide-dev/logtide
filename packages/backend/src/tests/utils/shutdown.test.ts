import { describe, it, expect, vi } from 'vitest';
import { shutdownInOrder } from '../../utils/shutdown.js';

describe('shutdown', () => {
  it('writes what is buffered only after the requests have ended', async () => {
    const order: string[] = [];
    const step = (name: string, ms = 0) => ({
      name,
      timeoutMs: 1000,
      run: async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        order.push(name);
      },
    });
    await shutdownInOrder([[step('http', 30), step('grpc', 10)], [step('metering')], [step('storage')]]);
    expect(order).toEqual(['grpc', 'http', 'metering', 'storage']);
  });

  it('goes on past a step that never ends or fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const onTimeout = vi.fn();
    const flush = vi.fn();
    await shutdownInOrder([
      [{ name: 'stuck', timeoutMs: 20, run: () => new Promise(() => {}), onTimeout }],
      [{ name: 'broken', timeoutMs: 20, run: () => Promise.reject(new Error('no')) }],
      [{ name: 'flush', timeoutMs: 20, run: flush }],
    ]);
    expect(onTimeout).toHaveBeenCalled();
    expect(flush).toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
