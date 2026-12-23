/**
 * The certificate of the gRPC port, renewed while the server runs. No database:
 * a call without a key is refused after the handshake, which is what is tested.
 */
import { describe, it, expect, afterAll } from 'vitest';
import * as grpc from '@grpc/grpc-js';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startOtlpGrpc } from '../../../../modules/otlp/grpc/start.js';
import { getOtlpGrpcState } from '../../../../modules/otlp/grpc/state.js';
import { call, connect, PATHS } from './client.js';

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasOpenssl)('OTLP gRPC certificate', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'otlp-tls-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string) => path.join(dir, name);
  const make = (name: string) =>
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', file(`${name}.key`), '-out', file(`${name}.crt`)],
      { stdio: 'ignore' });
  const use = (name: string) => {
    copyFileSync(file(`${name}.crt`), file('live.crt'));
    copyFileSync(file(`${name}.key`), file('live.key'));
  };
  const handshake = async (port: number, trusted: string) => {
    const client = connect(port, {}, grpc.credentials.createSsl(readFileSync(file(`${trusted}.crt`))));
    const { code } = await call(client, PATHS.logs, Buffer.alloc(0), {}, { deadline: Date.now() + 3000 });
    client.close();
    return code === grpc.status.UNAUTHENTICATED;
  };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 400));

  it('is taken again when the files change, and kept when they are wrong', async () => {
    make('first');
    make('second');
    use('first');
    const store = { incr: () => {}, child: () => store };
    const stop = await startOtlpGrpc(
      () => store,
      {
        OTLP_GRPC_ENABLED: true,
        OTLP_GRPC_PORT: '14319',
        OTLP_GRPC_TLS_CERT: file('live.crt'),
        OTLP_GRPC_TLS_KEY: file('live.key'),
        HOST: '127.0.0.1',
      },
      100
    );
    try {
      expect(getOtlpGrpcState().status).toBe('listening');
      expect(await handshake(14319, 'first')).toBe(true);

      // Half renewed: the certificate of one key and the key of another.
      copyFileSync(file('second.crt'), file('live.crt'));
      await wait();
      expect(await handshake(14319, 'first')).toBe(true);
      writeFileSync(file('live.crt'), 'not a certificate');
      await wait();
      expect(await handshake(14319, 'first')).toBe(true);

      use('second');
      await wait();
      expect(await handshake(14319, 'second')).toBe(true);
      expect(await handshake(14319, 'first')).toBe(false);
    } finally {
      await stop();
    }
  }, 20_000);
});
