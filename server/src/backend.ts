// What a checkout's backend on XCiteDB holds and does: its data, people, functions and rules, what
// functions logged, and who can do what. Live is only ever read here; publish.ts changes it.

import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { BackendChange, BackendCheck, BackendFolder, BackendRun, BackendState, BackendView, BackendWhere } from './protocol.js';
import { ask, boxOf, isShared, list, liveOf, Refused, RULES_ON, str, type Box, type Json, type Person } from './xcitebox.js';
import { hasKeys, PACKAGE, xciteProject } from './xcitedb.js';
import { isRisky, jobSays, readPart, ruleSays, toRule } from './xciterules.js';

type At = { url: string; key: string; headers?: Record<string, string> };

export function stateOf(root: string, dir: string): BackendState {
  const project = xciteProject(dir) ?? xciteProject(root);
  const box = boxOf(dir);
  const live = liveOf(project);
  return {
    connected: hasKeys(root) || hasKeys(dir),
    project,
    server: live?.url,
    dir,
    live: !!live,
    box: box && { name: box.name, people: box.people.map(({ name, email }) => ({ name, email })), shared: isShared(dir) || undefined },
  };
}

function boxAt(dir: string): Box & { url: string } {
  const b = boxOf(dir);
  if (!b) throw new Error('This checkout has no sandbox yet.');
  return b;
}
function at(root: string, dir: string, where: BackendWhere): At {
  if (where !== 'live') {
    const b = boxAt(dir);
    return { url: b.url, key: b.secret };
  }
  const live = liveOf(xciteProject(root) ?? xciteProject(dir));
  if (!live) throw new Error('lightshell does not have the key that reads live data of this project.');
  return { url: live.url, key: live.deploy };
}

/** A part a project may not have, such as functions on a server without them. */
const orNone = async (p: Promise<Json>): Promise<Json> =>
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
    .map((c) => ({ path: str(c.full_path), name: str(c.segment), doc: c.is_identifier === true, kids: c.has_children === true }))
    .filter((c) => c.path && !/^\/_xcitedb(\/|$)/.test(c.path));
}

const at0 = (v: unknown): number => Number(v) || 0;
const failed = (e: Json): boolean => at0(e.http_status) >= 400 || (!!e.status && e.status !== 'success');

export async function viewOf(root: string, dir: string, where: BackendWhere): Promise<BackendView> {
  const a = at(root, dir, where);
  const [folders, people, fns, runs, rules, jobs] = await Promise.all([
    kids(a, '/'),
    pages(a, '/app/users', 'users'),
    orNone(ask(a, 'GET', '/functions')),
    orNone(ask(a, 'GET', '/functions/invocations?limit=200')),
    pages(a, '/security/policies', 'policies'),
    orNone(ask(a, 'GET', '/triggers')),
  ]);
  const testers = new Set(where === 'sandbox' ? boxAt(dir).people.map((p) => p.id) : []);
  const ran = list(runs.events);
  return {
    where,
    folders,
    people: people.map((u) => ({ id: str(u.user_id), name: str(u.display_name) || str(u.email), email: str(u.email), seen: str(u.last_seen_at) || undefined, test: testers.has(str(u.user_id)) || undefined })),
    // XCiteDB brings functions of its own, which are not the app's.
    functions: list(fns.functions)
      .filter((f) => f.native !== true && !/^xcite__/.test(str(f.name)))
      .map((f) => {
        const mine = ran.filter((e) => e.function_name === f.name);
        return { name: str(f.name), about: str(f.description) || undefined, version: at0(f.version) || undefined, runs: mine.length, failed: mine.filter(failed).length, last: mine.length ? Math.max(...mine.map((e) => at0(e.ts_ms))) : undefined };
      }),
    rules: rules.map(toRule).sort((x, y) => Number(!!x.builtIn) - Number(!!y.builtIn)),
    jobs: list(jobs.triggers).map((t) => ({ id: str(t.trigger_id) || str(t.name) || str(t.id), says: jobSays((t.definition as Json) ?? t) })),
  };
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

const LEVELS = ['info', 'debug', 'info', 'warn', 'error'];
const toLog = (l: Json): BackendRun['logs'][number] => {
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
async function signedIn(b: Box & { url: string }, name: string): Promise<At> {
  const p = b.people.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!p) throw new Error(`There is no test person called ${name}. There are ${b.people.map((x) => x.name).join(' and ')}.`);
  const r = await ask({ url: b.url, key: b.browser }, 'POST', '/app/auth/login', { email: p.email, password: p.password });
  return { url: b.url, key: b.browser, headers: { ...RULES_ON, 'X-App-User-Token': str(r.access_token) } };
}

/** Calls a function in the sandbox as the app in a browser would, with the access rules on. */
export async function tryOut(dir: string, name: string, input: string, person?: string): Promise<{ text: string; run: BackendRun }> {
  const b = boxAt(dir);
  let body: unknown;
  try {
    body = input.trim() ? JSON.parse(input) : {};
  } catch {
    throw new Error('The input is not valid JSON.');
  }
  const a = person ? await signedIn(b, person) : { url: b.url, key: b.browser, headers: { ...RULES_ON } };
  const id = `lightshell-${randomUUID()}`;
  const from = Date.now();
  let text = '';
  let error: string | undefined;
  try {
    const out = await ask<unknown>({ ...a, headers: { ...a.headers, 'X-Request-Id': id } }, 'POST', `/functions/${encodeURIComponent(name)}/invoke`, body);
    text = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    error = [err.message, err.fix].filter(Boolean).join('\n');
  }
  const ms = Date.now() - from;
  // The log is written just after the answer.
  await new Promise((r) => setTimeout(r, 300));
  const all = await ask({ url: b.url, key: b.secret }, 'GET', '/functions/logs?scope=session&limit=200').catch((): Json => ({}));
  const logs = list(all.events).filter((e) => e.request_id === id).map(toLog).sort((x, y) => x.at - y.at);
  return { text: text.slice(0, DOC_CHARS), run: { at: from, ok: !error, ms, who: person, error, logs } };
}

// ---------- who can do what ----------

const PROBE = 'lightshell-check';
const says = (read: boolean, write: boolean, del: boolean): string => {
  const l = [read && 'read', write && 'change', del && 'delete'].filter(Boolean) as string[];
  return l.length === 3 ? 'everything' : l.length ? l.join(', ') : 'nothing';
};

/** Asks the sandbox what a visitor and a signed-in person may do in every place that matters. */
export async function checkAccess(dir: string): Promise<BackendCheck> {
  const b = boxAt(dir);
  const own = { url: b.url, key: b.secret };
  const visitor = { url: b.url, key: b.browser, headers: { ...RULES_ON } };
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
    const may = async (action: string) => !!bob && (await ask(own, 'POST', '/security/check', { subject: { type: 'app_user', user_id: bob.id }, identifier: p.at, action })).effect === 'allow';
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

// ---------- the bundle ----------

/** XCiteDB's own program, which comes with its client: the checkout's, or the main folder's. */
export function cliOf(root: string, dir: string): string | undefined {
  return [dir, root].map((d) => join(d, 'node_modules', PACKAGE, 'dist', 'cli.js')).find((f) => existsSync(f));
}
export const hasBundle = (dir: string): boolean => existsSync(join(dir, 'xcitedb'));

/** Runs it over the checkout's bundle. The key goes in the environment, where other users of the computer do not see it. */
export function bundle(root: string, dir: string, a: { url: string; key: string }, args: string[]): Promise<Json> {
  const cli = cliOf(root, dir);
  if (!cli) return Promise.reject(new Error(`${PACKAGE} is not installed here. Run npm install in this checkout first.`));
  const env = { ...process.env, XCITEDB_URL: a.url, XCITEDB_API_KEY: a.key };
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, 'bundle', ...args, '--json'], { cwd: dir, env, timeout: 180_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      let out: Json | undefined;
      try {
        out = JSON.parse(stdout) as Json;
      } catch {
        /* it did not get as far as answering */
      }
      if (!err && out) return resolve(out);
      const inner = (out?.error && typeof out.error === 'object' ? out.error : out) as Json | undefined;
      const why = str(inner?.message) || str(inner?.detail) || str(out?.error) || stderr.trim().split('\n').slice(-6).join('\n') || err?.message || 'no answer';
      reject(new Error(why.replaceAll(a.key, '…').slice(0, 2000)));
    });
  });
}

const KINDS: Record<string, BackendChange['kind']> = { function: 'function', function_source: 'function', policy: 'rule', trigger: 'job' };
/** What a plan or an applied bundle says it does, in words. */
export function planChanges(dir: string, plan: Json): BackendChange[] {
  const out = new Map<string, BackendChange>();
  const base = join(dir, 'xcitedb', 'control-plane');
  const part = (area: string, name: string) => readPart(join(base, area, `${name}.json`)) ?? readPart(join(base, area, `${name}.yaml`));
  for (const x of list(plan.applied)) {
    const op = str(x.op);
    if (!op || op === 'noop') continue;
    const kind = KINDS[str(x.domain)] ?? 'setting';
    const name = kind === 'setting' ? (str(x.domain) || str(x.id)).replace(/^settings\./, '').replace(/_/g, ' ') : str(x.id);
    const how = /install|create/.test(op) ? 'new' : /delete|remove|uninstall|prune/.test(op) ? 'removed' : 'changed';
    // A function's code is listed beside the function itself.
    const had = out.get(`${kind} ${name}`);
    if (had) continue;
    const p = kind === 'rule' ? part('policies', name) : kind === 'job' ? part('triggers', name) : kind === 'function' ? part(`functions/${name}`, 'manifest') : undefined;
    out.set(`${kind} ${name}`, {
      kind,
      name,
      how,
      says: p && (kind === 'rule' ? ruleSays(p) : kind === 'job' ? jobSays(p) : str(p.description) || undefined),
      risky: (kind === 'rule' && how !== 'removed' && !!p && isRisky(p)) || undefined,
    });
  }
  return [...out.values()];
}

const applying = new Map<string, Promise<BackendChange[]>>();
/** Brings the checkout's functions and rules into its sandbox. */
export function applyToBox(root: string, dir: string): Promise<BackendChange[]> {
  const going = applying.get(dir);
  if (going) return going;
  const go = (async () => {
    const b = boxAt(dir);
    if (!hasBundle(dir)) throw new Error('This checkout has no ./xcitedb folder with functions or rules yet.');
    return planChanges(dir, await bundle(root, dir, { url: b.url, key: b.secret }, ['ensure']));
  })().finally(() => applying.delete(dir));
  applying.set(dir, go);
  return go;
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
