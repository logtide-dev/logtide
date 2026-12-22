/**
 * request.ip for a gRPC call: the same reading of X-Forwarded-For that Fastify
 * does for HTTP with TRUST_PROXY.
 */
import { BlockList, isIP } from 'node:net';
import type { TrustProxySetting } from '../../../config/trust-proxy.js';

function inList(list: BlockList, address: string): boolean {
  const mapped = address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address;
  const family = isIP(mapped);
  return family !== 0 && list.check(mapped, family === 4 ? 'ipv4' : 'ipv6');
}

function trustedProxies(entries: string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address, prefix] = entry.split('/');
    const type = isIP(address) === 6 ? 'ipv6' : 'ipv4';
    if (prefix === undefined) list.addAddress(address, type);
    else list.addSubnet(address, Number(prefix), type);
  }
  return list;
}

export function clientIp(peer: string, forwardedFor: string | undefined, trust: TrustProxySetting): string {
  if (trust === false || !forwardedFor) return peer;
  // Nearest first: the connection, then the header from right to left.
  const chain = [peer, ...forwardedFor.split(',').map((a) => a.trim()).filter(Boolean).reverse()];
  if (trust === true) return chain[chain.length - 1];
  if (typeof trust === 'number') return chain[Math.min(trust, chain.length - 1)];
  const list = trustedProxies(trust);
  let at = 0;
  while (at < chain.length - 1 && inList(list, chain[at])) at++;
  return chain[at];
}
