// The keys lightshell keeps for projects on XCiteDB, and the sandboxes it makes with them.
//
// A checkout of a connected project works against a sandbox of its own: a separate, empty copy of
// the backend in which nothing reaches live data. The app's files get the sandbox's keys only. The
// key that can change live data stays here, in lightshell's data folder, so that an agent that
// reads the project's files does not come across it.
//
// A new sandbox lets everybody read and write everything. That would hide every mistake in the
// project's access rules until it is live, so it is given the live project's settings first.

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, join, resolve } from 'node:path';

export type Json = Record<string, unknown>;
export const str = (v: unknown): string => (typeof v === 'string' ? v : '');
export const list = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);

/** With this, XCiteDB applies the access rules in a sandbox as it does live. Without it, it applies none. */
export const RULES_ON = { 'X-Test-Auth': 'required' };

export interface Person {
  id: string;
  name: string;
  email: string;
  password: string;
}
export interface Box {
  name: string;
  secret: string;
  browser: string;
  people: Person[];
}
export interface Live {
  url: string;
  deploy: string;
  browser?: string;
  /** The project was connected by hand, and its files are its owner's to change. */
  own?: boolean;
}
interface Kept {
  /** By XCiteDB project id. */
  live: Record<string, Live>;
  /** By checkout folder. */
  boxes: Record<string, Box & { project: string; url: string }>;
}

// ---------- what is kept ----------

let file = '';
let kept: Kept = { live: {}, boxes: {} };

export function openKeys(dataDir: string): void {
  file = join(dataDir, 'xcitedb.json');
  try {
    if (existsSync(file)) kept = { live: {}, boxes: {}, ...(JSON.parse(readFileSync(file, 'utf8')) as Partial<Kept>) };
  } catch {
    // Written over, it would be lost for good: it is put aside for the user to look at.
    renameSync(file, `${file}.unreadable`);
  }
}

function save(): void {
  if (!file) return;
  const fresh = `${file}.new`;
  writeFileSync(fresh, JSON.stringify(kept, null, 1), { mode: 0o600 });
  chmodSync(fresh, 0o600);
  renameSync(fresh, file);
}

export const liveOf = (project: string | undefined): Live | undefined => (project ? kept.live[project] : undefined);
export function keepLive(project: string, live: Live): void {
  kept.live[project] = live;
  save();
}

export const boxOf = (dir: string): (Box & { project: string; url: string }) | undefined => kept.boxes[resolve(dir)];
/** The sandbox a key belongs to. */
export const boxOfKey = (key: string): (Box & { url: string }) | undefined => Object.values(kept.boxes).find((b) => b.browser === key || b.secret === key);
/** The XCiteDB servers there are sandboxes on. */
export const boxServers = (): string[] => [...new Set(Object.values(kept.boxes).map((b) => b.url))];

// ---------- talking to XCiteDB ----------

/** What XCiteDB refused: its own words, its reason, and what it says would help. */
export class Refused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason: string,
    readonly fix: string,
    /** The rule that decided, when it was one. */
    readonly rule = '',
  ) {
    super(message);
  }
}

/** A request to a project or a sandbox, with one of its keys. */
export async function ask<T = Json>(at: { url: string; key: string; headers?: Record<string, string> }, method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  let said: string;
  try {
    res = await fetch(`${at.url}/api/v1${path}`, {
      method,
      headers: { 'X-API-Key': at.key, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...at.headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(70_000),
      redirect: 'error',
    });
    said = await res.text();
  } catch {
    throw new Error(`${at.url} could not be reached.`);
  }
  let data: unknown;
  try {
    data = said ? JSON.parse(said) : {};
  } catch {
    data = res.ok ? said : undefined;
  }
  if (!res.ok) {
    const o = (data && typeof data === 'object' ? data : {}) as Json;
    throw new Refused((str(o.detail) || str(o.message) || (str(o.error) && `${str(o.error)} (${res.status})`) || `XCiteDB answered with an error (${res.status}).`).slice(0, 600), res.status, str(o.reason) || str(o.error), str(o.fix).slice(0, 1000), str(o.policy_id));
  }
  return data as T;
}

// ---------- sandboxes ----------

/** A name XCiteDB takes: small letters, digits and single dashes. The end tells folders of the same name apart. */
function boxName(dir: string, n: number): string {
  const what = basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-$/, '');
  const mark = createHash('sha256').update(`${hostname()}\n${resolve(dir)}\n${n}`).digest('hex').slice(0, 6);
  return `dev-${what || 'app'}-${mark}`;
}

/** Makes the sandbox as strict as the live project. */
export async function likeLive(live: Live, box: { url: string; key: string }): Promise<void> {
  const from = { url: live.url, key: live.deploy };
  const sec = await ask(from, 'GET', '/security/config');
  const iso = await ask(from, 'GET', '/security/user-isolation');
  await ask(box, 'PUT', '/security/config', { app_user_default_effect: sec.app_user_default_effect ?? 'deny', default_effect: sec.default_effect ?? 'allow', developer_bypass: sec.developer_bypass ?? true });
  if (iso.enabled !== true) return;
  const some = Object.fromEntries(['enabled', 'namespace_pattern', 'enforce_user_spaces', 'shared_read_paths', 'shared_write_paths', 'shared_write_groups'].filter((k) => iso[k] !== undefined).map((k) => [k, iso[k]]));
  await ask(box, 'PUT', '/security/user-isolation', some);
}

/** People to try the app as. Their passwords are worth nothing outside the sandbox. */
export async function makePeople(box: { url: string; key: string }): Promise<Person[]> {
  const out: Person[] = [];
  for (const name of ['Alice', 'Bob']) {
    const p = { name, email: `${name.toLowerCase()}@example.com`, password: `Try-${randomBytes(6).toString('hex')}` };
    const made = await ask(box, 'POST', '/app/users', { email: p.email, password: p.password, display_name: name });
    out.push({ ...p, id: str(made.user_id) });
  }
  return out;
}

/** Makes a sandbox for a checkout, or answers undefined when XCiteDB has no room for another. */
export async function makeBox(project: string, dir: string): Promise<Box | undefined> {
  const live = liveOf(project);
  if (!live) throw new Error('lightshell does not have the key that makes sandboxes for this project.');
  const at = { url: live.url, key: live.deploy };
  for (let n = 0; ; n++) {
    const name = boxName(dir, n);
    try {
      await ask(at, 'POST', '/sandboxes', { name, standalone: true, pinned: true, description: `lightshell: ${basename(dir)}` });
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      if (err.status === 429 || /quota/.test(err.reason)) return undefined;
      // One of that name is there whose keys are not here. It may hold work, so it is left alone.
      if (err.status === 409 && n < 4) continue;
      throw err;
    }
    try {
      const mint = async (key_type: 'secret' | 'public') => {
        const key = str((await ask(at, 'POST', `/sandboxes/${name}/api-keys`, { name: `lightshell-${key_type}`, key_type, role: 'admin' })).api_key);
        if (!/^[\w.-]+$/.test(key)) throw new Error('XCiteDB did not give a key for the sandbox.');
        return key;
      };
      const secret = await mint('secret');
      const browser = await mint('public');
      const inBox = { url: live.url, key: secret };
      await likeLive(live, inBox);
      const box: Box = { name, secret, browser, people: await makePeople(inBox) };
      kept.boxes[resolve(dir)] = { ...box, project, url: live.url };
      save();
      return box;
    } catch (err) {
      // Half made it is of no use, and it would take up room.
      await ask(at, 'DELETE', `/sandboxes/${name}?force=true`).catch(() => undefined);
      throw err;
    }
  }
}

/** Lets a checkout use the sandbox of another. */
export function shareBox(dir: string, from: string): Box | undefined {
  const b = boxOf(from);
  if (!b) return undefined;
  kept.boxes[resolve(dir)] = { ...b };
  save();
  return b;
}

export const isShared = (dir: string): boolean => {
  const b = boxOf(dir);
  return !!b && Object.entries(kept.boxes).some(([d, x]) => d !== resolve(dir) && x.name === b.name);
};

/** The checkout is gone: its sandbox goes too, unless another checkout uses it. */
export async function dropBox(dir: string): Promise<void> {
  const b = boxOf(dir);
  if (!b) return;
  const shared = isShared(dir);
  delete kept.boxes[resolve(dir)];
  save();
  const live = liveOf(b.project);
  if (live && !shared) await ask({ url: live.url, key: live.deploy }, 'DELETE', `/sandboxes/${b.name}?force=true`).catch(() => undefined);
}
