// What goes on in a checkout's backend on XCiteDB: its data and people, how functions ran and what
// they logged, and who can do what. Live is only ever read here. What the backend is made of, and
// changing it, is in controlplane.ts.

import { randomUUID } from 'node:crypto';
import type { BackendCheck, BackendFn, BackendRun, BackendState, BackendWhere } from './protocol.js';
import { ask, boxOf, isShared, list, Refused, RULES_ON, str, type Box, type Json, type Person } from './xcitebox.js';
import { hasKeys, liveFor, serverInFiles, xciteProject } from './xcitedb.js';
import { isRisky, ruleSays } from './xciterules.js';

/** Something in the data: a document, a folder, or both. */
interface BackendFolder {
  path: string;
  doc: boolean;
  kids: boolean;
}
export type At = { url: string; key: string; headers?: Record<string, string> };

export function stateOf(root: string, dir: string): BackendState {
  const project = xciteProject(dir) ?? xciteProject(root);
  const box = boxOf(dir);
  const live = liveFor(root, dir);
  const connected = hasKeys(root) || hasKeys(dir);
  return {
    connected,
    project,
    server: live?.url ?? (connected ? serverInFiles(root) : undefined),
    dir,
    live: !!live,
    own: live ? live.own : (connected && !project) || undefined,
    box: box && { name: box.name, people: box.people.map(({ name, email }) => ({ name, email })), shared: isShared(dir) || undefined },
  };
}

function boxAt(dir: string): Box & { url: string } {
  const b = boxOf(dir);
  if (!b) throw new Error('This checkout has no sandbox yet.');
  return b;
}
export function at(root: string, dir: string, where: BackendWhere): At {
  if (where !== 'live') {
    const b = boxAt(dir);
    return { url: b.url, key: b.secret };
  }
  const live = liveFor(root, dir);
  if (!live) throw new Error('lightshell does not have the key that reads live data of this project.');
  return { url: live.url, key: live.deploy };
}

/** A part a project may not have, such as functions on a server without them. */
export const orNone = async (p: Promise<Json>): Promise<Json> =>
  p.catch((err: unknown) => {
    if (err instanceof Refused && [403, 404, 501, 503].includes(err.status)) return {};
    throw err;
  });

/** Every page of a list, up to a limit that no project a person looks through comes near. */
async function pages(a: At, path: string, name: string): Promise<Json[]> {
  const out: Json[] = [];
  let cursor = '';
  for (let i = 0; i < 10; i++) {
    const r = await ask(a, 'GET', `${path}${path.includes('?') ? '&' : '?'}limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    out.push(...list(r[name]));
    cursor = str(r.next_cursor);
    if (!cursor) break;
  }
  return out;
}

async function kids(a: At, path: string): Promise<BackendFolder[]> {
  const r = await ask(a, 'GET', `/documents/identifier-children?parent_path=${encodeURIComponent(path)}&limit=500`);
  return list(r.children)
    .map((c) => ({ path: str(c.full_path), doc: c.is_identifier === true, kids: c.has_children === true }))
    .filter((c) => c.path && !/^\/_xcitedb(\/|$)/.test(c.path));
}

export const at0 = (v: unknown): number => Number(v) || 0;
export const failed = (e: Json): boolean => at0(e.http_status) >= 400 || (!!e.status && e.status !== 'success');

/** The functions that are there, and how they did lately. */
export async function functionsOf(root: string, dir: string, where: BackendWhere): Promise<BackendFn[]> {
  const a = at(root, dir, where);
  const [fns, runs] = await Promise.all([orNone(ask(a, 'GET', '/functions')), orNone(ask(a, 'GET', '/functions/invocations?limit=200'))]);
  const ran = list(runs.events);
  // XCiteDB brings functions of its own, which are not the app's.
  return list(fns.functions)
    .filter((f) => f.native !== true && !/^xcite__/.test(str(f.name)))
    .map((f) => {
      const mine = ran.filter((e) => e.function_name === f.name);
      return { name: str(f.name), about: str(f.description) || undefined, version: at0(f.version) || undefined, runs: mine.length, failed: mine.filter(failed).length, last: mine.length ? Math.max(...mine.map((e) => at0(e.ts_ms))) : undefined };
    });
}

export const folderOf = (root: string, dir: string, where: BackendWhere, path: string): Promise<BackendFolder[]> => kids(at(root, dir, where), path);

const DOC_CHARS = 200_000;
export async function docOf(root: string, dir: string, where: BackendWhere, path: string): Promise<string> {
  const a = at(root, dir, where);
  const id = encodeURIComponent(path);
  let v: unknown;
  try {
    v = await ask<unknown>(a, 'GET', `/json-documents?identifier=${id}`);
  } catch (err) {
    // What is not JSON is XML, or was removed since it was listed.
    if (!(err instanceof Refused) || err.status !== 404) throw err;
    v = await ask<unknown>(a, 'GET', `/documents/by-id?identifier=${id}`).catch(() => {
      throw err;
    });
  }
  const text = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  return text.length > DOC_CHARS ? `${text.slice(0, DOC_CHARS)}\n… (cut: it has ${text.length} characters)` : text;
}

/** What functions were called with from here, by request: XCiteDB does not keep it, and a call can only be made again with it. */
const inputs = new Map<string, string>();
export function rememberInput(request: string, input: string): void {
  if (input.length > 20_000) return;
  inputs.set(request, input);
  if (inputs.size > 300) inputs.delete(inputs.keys().next().value!);
}
export const inputOf = (request: string): string | undefined => inputs.get(request);

const LEVELS = ['info', 'debug', 'info', 'warn', 'error'];
export const toLog = (l: Json): BackendRun['logs'][number] => {
  const fields = str(l.fields);
  return { at: at0(l.ts_ms), level: typeof l.level === 'string' ? l.level : (LEVELS[at0(l.level)] ?? 'info'), text: `${str(l.message)}${fields && fields !== '{}' ? ` ${fields}` : ''}` };
};

export async function runsOf(root: string, dir: string, where: BackendWhere, name: string): Promise<BackendRun[]> {
  const a = at(root, dir, where);
  const [r, people] = await Promise.all([ask(a, 'GET', `/functions/${encodeURIComponent(name)}/invocations?limit=30`), where === 'sandbox' ? boxAt(dir).people : ([] as Person[])]);
  return list(r.events).map((e) => ({
    at: at0(e.ts_ms),
    ok: !failed(e),
    ms: e.wall_ms === undefined ? undefined : at0(e.wall_ms),
    who: people.find((p) => p.id === e.user_id)?.name,
    whoId: str(e.user_id) || undefined,
    input: inputOf(str(e.request_id)),
    error: failed(e) ? (str(e.detail) || str(e.status) || `error ${at0(e.http_status)}`).slice(0, 2000) : undefined,
    logs: list(e.logs).map(toLog),
  }));
}

/** What a function logged while it answered one request. */
export async function logsOf(box: { url: string; secret: string }, request: string): Promise<{ fn?: string; logs: string[] }> {
  const r = await ask({ url: box.url, key: box.secret }, 'GET', '/functions/logs?scope=session&limit=200');
  const mine = list(r.events).filter((e) => e.request_id === request);
  return { fn: str(mine[0]?.function_name) || undefined, logs: mine.map(toLog).sort((x, y) => x.at - y.at).map((l) => l.text) };
}

/** Signs a test person in, for a request made as them. */
export async function signedIn(b: Box & { url: string }, name: string): Promise<At> {
  const p = b.people.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!p) throw new Error(`There is no test person called ${name}. There are ${b.people.map((x) => x.name).join(' and ')}.`);
  const r = await ask({ url: b.url, key: b.browser }, 'POST', '/app/auth/login', { email: p.email, password: p.password });
  return { url: b.url, key: b.browser, headers: { ...RULES_ON, 'X-App-User-Token': str(r.access_token) } };
}

/** Calls a function in the sandbox as the app in a browser would, with the access rules on. */
export async function tryOut(dir: string, name: string, input: string, person?: string): Promise<{ text: string; run: BackendRun }> {
  const b = boxAt(dir);
  return callAs(person ? await signedIn(b, person) : { url: b.url, key: b.browser, headers: { ...RULES_ON } }, { url: b.url, key: b.secret }, name, input, person);
}

/** Calls a function as `a`, and reads what it logged as `own`. */
export async function callAs(a: At, own: At, name: string, input: string, person?: string): Promise<{ text: string; run: BackendRun; answer?: unknown }> {
  let body: unknown;
  try {
    body = input.trim() ? JSON.parse(input) : {};
  } catch {
    throw new Error('The input is not valid JSON.');
  }
  const id = `lightshell-${randomUUID()}`;
  rememberInput(id, input);
  const from = Date.now();
  let text = '';
  let answer: unknown;
  let error: string | undefined;
  try {
    const out = await ask<unknown>({ ...a, headers: { ...a.headers, 'X-Request-Id': id } }, 'POST', `/functions/${encodeURIComponent(name)}/invoke`, body);
    answer = out;
    text = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    error = [err.message, err.fix].filter(Boolean).join('\n');
  }
  const ms = Date.now() - from;
  // The log is written just after the answer.
  await new Promise((r) => setTimeout(r, 300));
  const all = await ask(own, 'GET', '/functions/logs?scope=session&limit=200').catch((): Json => ({}));
  const logs = list(all.events).filter((e) => e.request_id === id).map(toLog).sort((x, y) => x.at - y.at);
  return { text: text.slice(0, DOC_CHARS), run: { at: from, ok: !error, ms, who: person, input, error, logs }, answer };
}

// ---------- who can do what ----------

const PROBE = 'lightshell-check';
/** Begins the id of requests that are made only to see whether they are refused, so that they are not taken for trouble. */
export const ASKING = 'lightshell-asks-';
const says = (read: boolean, write: boolean, del: boolean): string => {
  const l = [read && 'read', write && 'change', del && 'delete'].filter(Boolean) as string[];
  return l.length === 3 ? 'everything' : l.length ? l.join(', ') : 'nothing';
};

/**
 * Whether the setting that keeps people in their private space stops somebody from changing a place.
 * XCiteDB's own check only tells what the rules say, and this setting stands above them.
 */
export function walled(iso: Json, person: string, path: string): boolean {
  if (iso.enabled !== true || iso.enforce_user_spaces !== true) return false;
  const open = [(str(iso.namespace_pattern) || '/users/${user.id}').replace(/\$\{\s*user\.id\s*\}/g, person), ...(Array.isArray(iso.shared_write_paths) ? iso.shared_write_paths.map(String) : [])];
  return !open.some((o) => path === o || path.startsWith(o.endsWith('/') ? o : `${o}/`));
}

/** Asks the sandbox what a visitor and a signed-in person may do in every place that matters. */
export async function checkAccess(dir: string): Promise<BackendCheck> {
  const b = boxAt(dir);
  const own = { url: b.url, key: b.secret };
  const visitor = { url: b.url, key: b.browser, headers: { ...RULES_ON, 'X-Request-Id': `${ASKING}${randomUUID()}` } };
  const [top, policies, iso] = await Promise.all([kids(own, '/'), pages(own, '/security/policies', 'policies'), ask(own, 'GET', '/security/user-isolation')]);
  const [alice, bob] = b.people;

  const mine = policies.filter((p) => p.system_managed !== true && !p.managed_by);
  const spaces = str(iso.namespace_pattern) || '/users/${user.id}';
  const spaceRoot = spaces.split('${')[0];
  const folders = new Set<string>();
  for (const f of top) if (f.path !== '/app' && `${f.path}/` !== spaceRoot) folders.add(`${f.path}/`);
  for (const p of mine)
    for (const i of list(((p.resources ?? {}) as Json).identifiers)) {
      const start = str(i.match_start);
      if (start && start !== '/' && !start.includes('${') && !start.startsWith(spaceRoot)) folders.add(start.endsWith('/') ? start : `${start}/`);
    }
  const places = [...folders].sort().slice(0, 25).map((path) => ({ path, at: `${path}${PROBE}`, space: false }));
  if (alice) places.unshift({ path: spaces.replace(/\$\{\s*user\.id\s*\}/, '<someone else>') + '/', at: `${spaces.replace(/\$\{\s*user\.id\s*\}/, alice.id)}/${PROBE}`, space: true });

  const open = async (go: Promise<unknown>): Promise<boolean> =>
    go.then(
      () => true,
      (err: unknown) => {
        if (!(err instanceof Refused)) throw err;
        if (err.status === 401 || err.status === 403) return false;
        // Not being there is only said to those who may look.
        if (err.status === 404) return true;
        throw err;
      },
    );
  const rows: BackendCheck['rows'] = [];
  const bad: string[] = [];
  const look: string[] = [];
  for (const p of places) {
    const id = encodeURIComponent(p.at);
    // XCiteDB's own answer about visitors is what a developer may do, so they are tried for real: nothing is at that path.
    const [vr, vd] = await Promise.all([open(ask(visitor, 'GET', `/json-documents?identifier=${id}`)), open(ask(visitor, 'DELETE', `/json-documents?identifier=${id}`))]);
    const vw = await open(ask(visitor, 'POST', '/json-documents', { identifier: p.at, data: { check: true } }));
    if (vw) await ask(own, 'DELETE', `/json-documents?identifier=${id}`).catch(() => undefined);
    const may = async (action: string) => !!bob && (action === 'read' || !walled(iso, bob.id, p.at)) && (await ask(own, 'POST', '/security/check', { subject: { type: 'app_user', user_id: bob.id }, identifier: p.at, action })).effect === 'allow';
    const [or, ow, od] = await Promise.all([may('read'), may('write'), may('delete')]);
    rows.push({ path: p.path, visitor: says(vr, vw, vd), other: says(or, ow, od) });
    if (vw || vd) bad.push(`Visitors who are not signed in can ${vw && vd ? 'change and delete' : vw ? 'change' : 'delete'} what is in ${p.path}`);
    if (p.space) {
      if (vr) bad.push('Visitors who are not signed in can read what people keep in their private space.');
      if (or || ow || od) bad.push(`Signed-in people can ${ow || od ? 'change' : 'read'} what others keep in their private space.`);
    } else if (ow || od) look.push(`Any signed-in person can ${ow && od ? 'change and delete' : ow ? 'change' : 'delete'} what others put in ${p.path}`);
  }
  // What was tried is what holds; such a rule waits for the day the setting that stops it is turned off.
  if (!bad.length) for (const p of mine) if (isRisky(p)) look.push(`One rule says: “${ruleSays(p)}” Only the setting that gives everybody a private space keeps that from working. Take the rule out if it is not meant so.`);
  return { at: Date.now(), rows, bad, look };
}

/** Runs of live functions that failed in the last day. */
export async function liveErrors(root: string): Promise<{ fn: string; text: string; at: number }[]> {
  const r = await orNone(ask(at(root, root, 'live'), 'GET', '/functions/invocations?limit=200'));
  const since = Date.now() - 24 * 3600_000;
  return list(r.events)
    .filter((e) => at0(e.ts_ms) > since && at0(e.http_status) >= 500)
    .slice(0, 20)
    .map((e) => ({ fn: str(e.function_name), text: str(e.detail) || str(e.status), at: at0(e.ts_ms) }));
}
