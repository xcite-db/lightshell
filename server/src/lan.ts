// Which networks other computers may reach lightshell on.
//
// The server always answers this computer. For the rest it goes network by network: the
// owner approves a network once (on the terminal, in the web app, or with --lan), and from
// then on the server listens on this computer's address there whenever it is connected to
// it. On a network nobody approved, it does not listen at all.
//
// A network is recognised by the hardware address of its default gateway, the way operating
// systems tell networks apart. An address range would not do: every café hands out
// 192.168.x.x. Someone who knows the home router's hardware address can imitate it, which is
// why approving a network also needs a password to be set.

import { execFile } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { lookup } from 'node:dns';
import { readFileSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { createInterface } from 'node:readline';
import type { NetworkView } from './protocol.js';
import type { Store } from './store.js';

/** A network this computer is connected to right now. */
export interface Found {
  /** Stable across visits: the gateway's hardware address. */
  id: string;
  name: string;
  /** This computer's address there. */
  address: string;
  /** Such as 192.168.1.0/24. */
  subnet: string;
  /** This computer's name there, such as `laptop.local`, when other computers can look it up. */
  host?: string;
}

export interface Identified {
  networks: Found[];
  /** A gateway has not answered yet, so asking again shortly may find more. */
  pending: boolean;
}

interface Route {
  dev: string;
  gateway: string;
  mac?: string;
  name?: string;
}

const run = (cmd: string, args: string[]) =>
  new Promise<string>((resolve) => {
    execFile(cmd, args, { timeout: 5000, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });

/** `0:1c:b3:..`, `00-1C-B3-..` and the like, as `00:1c:b3:..`; undefined for no address or all zeros. */
export function normalMac(text: string | undefined): string | undefined {
  const parts = (text ?? '').trim().split(/[:-]/);
  if (parts.length !== 6 || parts.some((p) => !/^[0-9a-f]{1,2}$/i.test(p))) return undefined;
  const mac = parts.map((p) => p.padStart(2, '0').toLowerCase()).join(':');
  return mac === '00:00:00:00:00:00' ? undefined : mac;
}

/** Default routes in the text of /proc/net/route, where addresses are little-endian hex. */
export function parseProcRoutes(text: string): { dev: string; gateway: string }[] {
  const out: { dev: string; gateway: string }[] = [];
  for (const line of text.split('\n').slice(1)) {
    const [dev, dest, gw, flags, , , , mask] = line.trim().split(/\s+/);
    if (!gw || dest !== '00000000' || mask !== '00000000' || !(parseInt(flags, 16) & 2) || !/^[0-9a-f]{8}$/i.test(gw)) continue;
    const gateway = [6, 4, 2, 0].map((i) => parseInt(gw.slice(i, i + 2), 16)).join('.');
    if (!out.some((r) => r.dev === dev)) out.push({ dev, gateway });
  }
  return out;
}

/** The hardware address /proc/net/arp has for `ip` on `dev`. */
export function parseProcArp(text: string, ip: string, dev: string): string | undefined {
  for (const line of text.split('\n').slice(1)) {
    const [addr, , , mac, , on] = line.trim().split(/\s+/);
    if (addr === ip && on === dev) return normalMac(mac);
  }
  return undefined;
}

async function linuxRoutes(): Promise<Route[]> {
  let routes: string;
  let arp: string;
  try {
    routes = readFileSync('/proc/net/route', 'utf8');
    arp = readFileSync('/proc/net/arp', 'utf8');
  } catch {
    return [];
  }
  return parseProcRoutes(routes).map((r) => ({ ...r, mac: parseProcArp(arp, r.gateway, r.dev) }));
}

/** NetworkManager's name for the connection (the Wi-Fi name, for Wi-Fi), else what the radio reports. */
async function linuxName(dev: string): Promise<string | undefined> {
  const nm = (await run('nmcli', ['-g', 'GENERAL.CONNECTION', 'device', 'show', dev])).trim();
  if (nm && nm !== '--') return nm;
  return (await run('iwgetid', [dev, '-r'])).trim() || undefined;
}

async function macRoutes(): Promise<Route[]> {
  const route = await run('route', ['-n', 'get', 'default']);
  const gateway = /^\s*gateway:\s*(\d+\.\d+\.\d+\.\d+)\s*$/m.exec(route)?.[1];
  const dev = /^\s*interface:\s*(\S+)\s*$/m.exec(route)?.[1];
  if (!gateway || !dev) return [];
  const mac = normalMac(/\sat\s+([0-9a-f:]+)\s/i.exec(await run('arp', ['-n', gateway]))?.[1]);
  return [{ dev, gateway, mac }];
}

async function macName(dev: string): Promise<string | undefined> {
  return /^Current Wi-Fi Network:\s*(.+)$/m.exec(await run('networksetup', ['-getairportnetwork', dev]))?.[1].trim();
}

const WINDOWS_ROUTES =
  "$r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { $_.NextHop -ne '0.0.0.0' }; " +
  '$o = foreach ($x in $r) { ' +
  '$n = Get-NetNeighbor -IPAddress $x.NextHop -InterfaceIndex $x.InterfaceIndex -ErrorAction SilentlyContinue | Select-Object -First 1; ' +
  '$p = Get-NetConnectionProfile -InterfaceIndex $x.InterfaceIndex -ErrorAction SilentlyContinue | Select-Object -First 1; ' +
  '[pscustomobject]@{ dev = $x.InterfaceAlias; gateway = $x.NextHop; mac = $n.LinkLayerAddress; name = $p.Name } }; ' +
  'ConvertTo-Json -InputObject @($o) -Compress';

async function windowsRoutes(): Promise<Route[]> {
  const text = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_ROUTES]);
  try {
    const list = JSON.parse(text) as { dev?: unknown; gateway?: unknown; mac?: unknown; name?: unknown }[];
    return list
      .filter((r) => typeof r.dev === 'string' && typeof r.gateway === 'string')
      .map((r) => ({
        dev: r.dev as string,
        gateway: r.gateway as string,
        mac: normalMac(typeof r.mac === 'string' ? r.mac : undefined),
        name: typeof r.name === 'string' && r.name ? r.name : undefined,
      }));
  } catch {
    return [];
  }
}

/** Makes the system look up a gateway's hardware address, by sending it a packet nothing answers. */
function nudge(gateway: string): void {
  try {
    const s = createSocket('udp4');
    s.on('error', () => s.close());
    s.send(Buffer.alloc(1), 9, gateway, () => s.close());
  } catch {
    // Only a hint; the next look finds the address or does not.
  }
}

const names = new Map<string, string>();
const hosts = new Map<string, string | undefined>();

/**
 * This computer's `.local` name, when the system announces it on the network (Bonjour, Avahi,
 * Windows) and it leads to `address`. Other computers can then use the name instead of the number.
 */
async function localName(address: string): Promise<string | undefined> {
  if (hosts.has(address)) return hosts.get(address);
  const name = `${hostname().split('.')[0].toLowerCase()}.local`;
  const found = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 2000);
    lookup(name, { family: 4, all: true }, (err, list) => {
      clearTimeout(timer);
      resolve(!err && list.some((a) => a.address === address));
    });
  });
  const host = found && /^[a-z0-9-]+\.local$/.test(name) ? name : undefined;
  hosts.set(address, host);
  return host;
}

/** The networks this computer reaches the outside world through, each with what identifies it. */
export async function identify(): Promise<Identified> {
  const platform = process.platform;
  const routes = platform === 'linux' ? await linuxRoutes() : platform === 'darwin' ? await macRoutes() : platform === 'win32' ? await windowsRoutes() : [];
  const nics = networkInterfaces();
  const networks: Found[] = [];
  let pending = false;
  for (const r of routes) {
    const nic = nics[r.dev]?.find((a) => a.family === 'IPv4' && !a.internal);
    // No address of ours there (a tunnel, or an interface that just went away): nothing to listen on.
    if (!nic) continue;
    if (!r.mac) {
      pending = true;
      nudge(r.gateway);
      continue;
    }
    const id = `gw:${r.mac}`;
    if (networks.some((n) => n.id === id)) continue;
    let name = r.name ?? names.get(id);
    if (!name) {
      name = (platform === 'linux' ? await linuxName(r.dev) : platform === 'darwin' ? await macName(r.dev) : undefined) ?? `${r.dev} network`;
      names.set(id, name);
    }
    networks.push({ id, name, address: nic.address, subnet: subnetOf(nic.address, nic.netmask), host: await localName(nic.address) });
  }
  return { networks, pending };
}

export function subnetOf(address: string, netmask: string): string {
  const a = address.split('.').map(Number);
  const m = netmask.split('.').map(Number);
  const bits = m.reduce((n, part) => n + part.toString(2).replace(/0/g, '').length, 0);
  return `${a.map((part, i) => part & m[i]).join('.')}/${bits}`;
}

interface Saved {
  name: string;
  allowed: boolean;
}

export interface LanOptions {
  store: Store;
  /** Networks are served only while a password is set. */
  hasPassword: () => boolean;
  identify: () => Promise<Identified>;
  /** Starts answering on a network; resolves to what stops it again. */
  listen: (network: Found) => Promise<() => void>;
  /** Something a viewer or the terminal may want to show has changed. */
  changed: () => void;
  log: (line: string) => void;
}

const META = 'networks';
const TICK_MS = 3000;
/** Look again this often even when nothing seems to have changed. */
const FULL_EVERY = 5;

export class Lan {
  private saved: Record<string, Saved>;
  private found: Found[] = [];
  private pending = false;
  private open = new Map<string, { address: string; close: () => void }>();
  private failed = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(private o: LanOptions) {
    this.saved = { ...(o.store.getMeta<Record<string, Saved>>(META) ?? {}) };
  }

  /** Looks at the networks again and opens or closes what follows from it. */
  refresh(): Promise<void> {
    return this.serial(async () => {
      const got = await this.o.identify();
      const reloaded = this.reload();
      const before = JSON.stringify([this.found, this.pending]);
      this.found = got.networks;
      this.pending = got.pending;
      let renamed = false;
      for (const n of this.found) {
        const s = this.saved[n.id];
        if (s && s.name !== n.name) {
          s.name = n.name;
          renamed = true;
        }
      }
      if (renamed) await this.o.store.putMeta(META, this.saved);
      const moved = await this.reconcile();
      if (moved || reloaded || before !== JSON.stringify([this.found, this.pending])) this.o.changed();
    });
  }

  /** Allows a network, blocks it, or with null forgets what was decided about it. */
  decide(id: string, allow: boolean | null): Promise<void> {
    return this.serial(async () => {
      const here = this.found.find((n) => n.id === id);
      if (allow === null) delete this.saved[id];
      else {
        const name = here?.name ?? this.saved[id]?.name;
        if (name === undefined) throw new Error('This computer is not on that network any more.');
        this.saved[id] = { name, allowed: allow };
      }
      await this.o.store.putMeta(META, this.saved);
      await this.reconcile();
      this.o.changed();
    });
  }

  /** Connected networks nobody has decided about yet. */
  undecided(): Found[] {
    return this.found.filter((n) => !this.saved[n.id]);
  }

  /** Connected networks first, then the remembered ones this computer is not on. */
  view(): NetworkView[] {
    const state = (id: string) => (!this.saved[id] ? 'new' : this.saved[id].allowed ? 'allowed' : 'blocked');
    const here: NetworkView[] = this.found.map((n) => ({
      id: n.id,
      name: n.name,
      state: state(n.id),
      here: true,
      subnet: n.subnet,
      address: n.address,
      host: n.host,
      serving: this.open.get(n.id)?.address === n.address,
      error: this.failed.get(n.id),
    }));
    const away: NetworkView[] = Object.entries(this.saved)
      .filter(([id]) => !this.found.some((n) => n.id === id))
      .map(([id, s]) => ({ id, name: s.name, state: state(id), here: false, serving: false }));
    return [...here, ...away.sort((a, b) => a.name.localeCompare(b.name))];
  }

  /** Keeps watching for the computer moving between networks. */
  watch(): void {
    let last = signature();
    let at = Date.now();
    let ticks = 0;
    this.timer = setInterval(() => {
      const now = Date.now();
      // The clock jumping ahead means the computer slept, and may have woken up somewhere else.
      const slept = now - at > TICK_MS * 3;
      at = now;
      const sig = signature();
      if (sig !== last || slept || this.pending || ++ticks % FULL_EVERY === 0) {
        last = sig;
        void this.refresh();
      } else {
        void this.serial(async () => {
          if (!this.reload()) return;
          await this.reconcile();
          this.o.changed();
        });
      }
    }, TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    for (const o of this.open.values()) o.close();
    this.open.clear();
  }

  /** Takes over decisions another process saved (`npm run networks` while the server runs); says whether there were any. */
  private reload(): boolean {
    const disk = JSON.stringify(this.o.store.getMeta<Record<string, Saved>>(META) ?? {});
    if (disk === JSON.stringify(this.saved)) return false;
    this.saved = JSON.parse(disk) as Record<string, Saved>;
    return true;
  }

  private serial(job: () => Promise<void>): Promise<void> {
    const next = this.queue.then(() => (this.stopped ? undefined : job()));
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Makes what is listening match what is allowed; says whether anything changed. */
  private async reconcile(): Promise<boolean> {
    const want = this.o.hasPassword() ? this.found.filter((n) => this.saved[n.id]?.allowed) : [];
    let moved = false;
    for (const [id, o] of this.open) {
      if (want.some((n) => n.id === id && n.address === o.address)) continue;
      o.close();
      this.open.delete(id);
      moved = true;
    }
    for (const id of this.failed.keys()) {
      if (!want.some((n) => n.id === id)) moved = this.failed.delete(id) || moved;
    }
    for (const n of want) {
      if (this.open.has(n.id)) continue;
      try {
        const close = await this.o.listen(n);
        this.open.set(n.id, { address: n.address, close });
        this.failed.delete(n.id);
        moved = true;
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        if (this.failed.get(n.id) !== text) {
          this.failed.set(n.id, text);
          this.o.log(`  network "${n.name}": cannot listen on ${n.address} (${text})`);
          moved = true;
        }
      }
    }
    return moved;
  }
}

/** Changes when an interface comes, goes or gets another address. */
function signature(): string {
  return JSON.stringify(
    Object.entries(networkInterfaces()).map(([name, list]) => [name, (list ?? []).filter((a) => a.family === 'IPv4').map((a) => a.cidr)]),
  );
}

/**
 * Asks a yes/no question on the terminal while the server keeps running. Resolves to null when
 * the question is withdrawn with `cancel` or the terminal goes away. Ctrl+C still stops the server.
 */
export function askYesNo(question: string): { answer: Promise<boolean | null>; cancel: () => void } {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let done = false;
  let settle: (v: boolean | null) => void = () => undefined;
  const answer = new Promise<boolean | null>((resolve) => {
    settle = (v) => {
      if (done) return;
      done = true;
      rl.close();
      resolve(v);
    };
  });
  rl.question(question, (text) => settle(/^y(es)?$/i.test(text.trim())));
  rl.on('close', () => settle(null));
  // readline swallows Ctrl+C while it reads; hand it back to the process.
  rl.on('SIGINT', () => {
    process.stdout.write('\n');
    settle(null);
    process.kill(process.pid, 'SIGINT');
  });
  return {
    answer,
    cancel: () => {
      if (!done) process.stdout.write('\n');
      settle(null);
    },
  };
}
