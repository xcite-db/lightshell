// Decides whether a connection comes from close enough to be allowed over plain HTTP.
//
// "Close" means this computer itself (which is also how an SSH tunnel or a local HTTPS
// proxy arrives), a network one of this computer's interfaces is directly on, or a network
// the owner listed with --trust. Anything else has crossed networks we know nothing about
// and must use HTTPS.

import { BlockList, isIP } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

/** Strips the IPv6 zone and the IPv4-in-IPv6 prefix a dual-stack socket reports. */
function plain(address: string): string {
  const a = address.replace(/%.*$/, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  return mapped ? mapped[1] : a;
}

const family = (a: string) => (isIP(a) === 6 ? 'ipv6' : 'ipv4');

/** Parses `--trust` values such as `100.64.0.0/10` or a single address. */
export function parseTrusted(list: string): BlockList {
  const out = new BlockList();
  for (const item of list.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [addr, bits] = item.split('/');
    if (!isIP(addr)) throw new Error(`--trust: "${item}" is not an address or a network like 10.8.0.0/24`);
    if (bits === undefined) out.addAddress(addr, family(addr));
    else {
      const n = Number(bits);
      if (!Number.isInteger(n) || n < 0 || n > (isIP(addr) === 6 ? 128 : 32)) throw new Error(`--trust: bad prefix in "${item}"`);
      out.addSubnet(addr, n, family(addr));
    }
  }
  return out;
}

export function isNearby(remote: string | undefined, trusted?: BlockList, interfaces: Interfaces = networkInterfaces()): boolean {
  if (!remote) return false;
  const addr = plain(remote);
  if (!isIP(addr)) return false;
  const fam = family(addr);
  if (trusted?.check(addr, fam)) return true;
  const own = new BlockList();
  for (const list of Object.values(interfaces)) {
    for (const i of list ?? []) {
      const prefix = Number(i.cidr?.split('/')[1]);
      const ifam = i.family === 'IPv6' ? 'ipv6' : 'ipv4';
      own.addAddress(plain(i.address), ifam);
      // A /32 or /128 says nothing about neighbours; the address itself is already covered.
      if (Number.isInteger(prefix) && prefix > 0) own.addSubnet(plain(i.address), prefix, ifam);
    }
  }
  own.addSubnet('127.0.0.0', 8, 'ipv4');
  own.addAddress('::1', 'ipv6');
  return own.check(addr, fam);
}

/** Whether a connection comes from this computer itself, which includes an SSH tunnel. */
export function isLoopback(remote: string | undefined): boolean {
  if (!remote) return false;
  const addr = plain(remote);
  return addr === '::1' || (isIP(addr) === 4 && addr.startsWith('127.'));
}
