import { isIPv6 } from 'node:net';

/**
 * What one address counts as. An IPv6 customer usually holds a whole /64, so
 * that is the unit; IPv4 (also written as IPv6) counts address by address.
 */
export function addressKey(ip: string): string {
  if (!isIPv6(ip)) return ip;
  const plain = ip.split('%')[0].toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(plain);
  if (mapped) return mapped[1];
  const [head, tail] = plain.split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const after = tail ? tail.split(':') : [];
    // A dotted end stands for two groups.
    const written = after.length + (after.at(-1)?.includes('.') ? 1 : 0);
    while (groups.length + written < 8) groups.push('0');
    groups.push(...after);
  }
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
