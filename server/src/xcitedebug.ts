// Finding out why something went wrong in a backend on XCiteDB: what failed and what was refused
// lately, which rule decides, and calling a function again in a throwaway copy of live.
//
// Such a copy is a test session of XCiteDB laid over live. It reads what live has, keeps what is
// written to itself, sends nothing to anybody, and is gone when the call is over.

import { randomBytes, randomUUID } from 'node:crypto';
import { ASKING, at, at0, callAs, failed, inputOf, orNone, signedIn, toLog, walled, type At } from './backend.js';
import { intoSession } from './controlplane.js';
import type { BackendAct, BackendRun, BackendWhere, BackendWhy, BackendWrong } from './protocol.js';
import { ask, boxOf, list, Refused, RULES_ON, str, type Json } from './xcitebox.js';
import { liveFor } from './xcitedb.js';
import { ruleSays } from './xciterules.js';

const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

// ---------- sessions ----------

export interface Session {
  /** With the project's secret key. */
  own: At;
  /** As an app in a browser is, by somebody not signed in; unset when lightshell does not know the public key. */
  visitor?: At;
  /** Signs somebody in. */
  as(email: string, password: string): Promise<At>;
}

/** Makes a test session, has something done in it, and takes it away again. */
export async function inSession<T>(root: string, dir: string, how: Json, go: (s: Session) => Promise<T>): Promise<T> {
  const live = liveFor(root, dir);
  if (!live) throw new Error('lightshell needs a live secret key of this project for this, as XCiteDB makes test sessions with it. You can give it one under “What is deployed”.');
  const plain = { url: live.url, key: live.deploy };
  let token = '';
  try {
    token = str((await ask(plain, 'POST', '/test/sessions', { ...how, ...(live.browser ? { additional_keys: [live.browser] } : {}) })).session_token);
  } catch (err) {
    if (err instanceof Refused && err.status === 429) throw new Error('XCiteDB has no room for another test session of this project now. Those of a test run that was cut off go by themselves after two hours.');
    throw err;
  }
  if (!token) throw new Error('XCiteDB made no test session.');
  const headers = { 'X-Test-Session': token };
  const own: At = { ...plain, headers };
  const browser = live.browser ?? live.deploy;
  try {
    // If anything on the way took this header off, all that follows would be done to live itself.
    if (str((await ask(own, 'GET', '/test/sessions/current')).session_token) !== token) throw new Error('XCiteDB does not say that this is the test session, so nothing was run.');
    return await go({
      own,
      visitor: live.browser ? { ...plain, key: live.browser, headers: { ...headers, ...RULES_ON } } : undefined,
      as: async (email, password) => ({ ...plain, key: browser, headers: { ...headers, ...RULES_ON, 'X-App-User-Token': str((await ask({ ...plain, key: browser, headers }, 'POST', '/app/auth/login', { email, password })).access_token) } }),
    });
  } finally {
    await ask(plain, 'DELETE', `/test/sessions/${token}`).catch(() => undefined);
  }
}

/** Nothing leaves such a session, and what plugins would have to be asked for is not made up either. */
export const SHUT: Json = { effects_policy: 'log', plugin_replay_mode: 'replay-strict' };
export const STOPPED = /outbound_fetch_clamped|effects_policy|plugin_replay_strict_miss|plugin_(test_)?credential/;

interface Somebody {
  id: string;
  email: string;
  name: string;
  groups: string[];
}
const somebody = (u: Json): Somebody => ({ id: str(u.user_id), email: str(u.email), name: str(u.display_name) || str(u.email) || str(u.user_id), groups: Array.isArray(u.groups) ? u.groups.map(String) : [] });
/** A person of a backend, by id or email address. */
async function find(a: At, who: string): Promise<Somebody> {
  if (!who.includes('@')) {
    const u = await ask(a, 'GET', `/app/users/${encodeURIComponent(who)}`).catch((err: unknown) => {
      if (err instanceof Refused && err.status === 404) return undefined;
      throw err;
    });
    if (u) return somebody(u);
  }
  for (let cursor = '', n = 0; n < 25; n++) {
    const r = await ask(a, 'GET', `/app/users?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    const u = list(r.users).find((x) => str(x.email).toLowerCase() === who.toLowerCase());
    if (u) return somebody(u);
    cursor = str(r.next_cursor);
    if (!cursor) break;
  }
  throw new Error(`Nobody here is called ${who}. Give the email address they signed up with.`);
}

/** Calls a function in a throwaway copy of live, with the code that is live or with this checkout's. */
export async function tryCopy(root: string, dir: string, name: string, input: string, person: string | undefined, code: 'live' | 'files'): Promise<{ text: string; run: BackendRun; note?: string }> {
  const who = person ? await find(at(root, dir, 'live'), person) : undefined;
  return inSession(root, dir, { overlay: true, ...SHUT }, async (s) => {
    const refused = code === 'files' ? await intoSession(root, dir, s.own, 'pretend') : [];
    let a = s.visitor;
    if (who) {
      // A password for the copy alone, which is how they can be signed in without knowing theirs.
      const password = `Try-${randomBytes(12).toString('hex')}`;
      await ask(s.own, 'PUT', `/app/users/${encodeURIComponent(who.id)}/password`, { new_password: password });
      a = await s.as(who.email, password);
    }
    if (!a) throw new Error('lightshell does not know the public key of this project, which is what an app calls with for somebody who is not signed in. Give the person to call it as.');
    const got = await callAs(a, s.own, name, input, who?.name);
    const said = `${got.run.error ?? ''}\n${got.run.logs.map((l) => l.text).join('\n')}\n${got.text}`;
    const notes = [
      STOPPED.test(said) ? 'In a copy of live nothing is sent to other services, and it wanted to. What came after that says little about how it does live.' : '',
      refused.length ? `XCiteDB would not take all of your files, so the copy has some of it as it is live:\n${refused.join('\n')}` : '',
    ].filter(Boolean);
    return { ...got, note: notes.join('\n') || undefined };
  });
}

// ---------- what went wrong ----------

const DAYS = 7;
const ACTS: Record<string, BackendAct> = { GET: 'read', POST: 'write', PUT: 'write', PATCH: 'write', DELETE: 'delete' };
/** The same trouble in other words: ids, numbers and times left out. */
const alike = (t: string): string => t.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|\b\w*\d\w*\b/gi, '#').slice(0, 300);
/** Told without the wrapping that every error of a function has. */
export const plainError = (t: string): string => t.replace(/^function error: /, '').trim();

/** What failed and what was refused in the last days, the latest first. */
export async function wrongOf(root: string, dir: string, where: BackendWhere): Promise<BackendWrong[]> {
  const a = at(root, dir, where);
  const since = Date.now() - DAYS * 24 * 3600_000;
  const scope = where === 'live' ? 'live' : 'session';
  const [traces, ring, refusals, errors, logs] = await Promise.all([
    orNone(ask(a, 'GET', `/functions/traces?scope=${scope}&outcome=failure&since_ms=${since}&limit=200`)),
    orNone(ask(a, 'GET', '/functions/invocations?limit=200')),
    orNone(ask(a, 'GET', `/project/logs?category=api&level=warning&since=${since}&limit=200`)),
    orNone(ask(a, 'GET', `/project/logs?category=api&level=error&since=${since}&limit=200`)),
    orNone(ask(a, 'GET', `/functions/logs?scope=${scope}&limit=2000`)),
  ]);
  const said = new Map<string, BackendRun['logs']>();
  for (const l of list(logs.events)) {
    const k = str(l.request_id);
    if (k) said.set(k, [...(said.get(k) ?? []), toLog(l)]);
  }
  const all: BackendWrong[] = [];
  const seen = new Set<string>();
  // The traces are kept for long; what just ran may only be among the latest runs yet.
  for (const e of [...list(traces.traces), ...list(ring.events).filter((x) => failed(x) && at0(x.ts_ms) > since)]) {
    const id = str(e.invocation_id) || `${str(e.function_name)} ${at0(e.ts_ms)}`;
    if (seen.has(id) || (e.outcome === 'success' && !failed(e))) continue;
    seen.add(id);
    const fn = str(e.function_name);
    const text = plainError(str(e.detail) || str(e.status) || `error ${at0(e.http_status)}`).slice(0, 2000);
    all.push({ key: `run ${fn} ${alike(text)}`, kind: 'run', at: at0(e.ts_ms), count: 1, what: fn, fn, text, whoId: str(e.user_id) || undefined, input: inputOf(str(e.request_id)), logs: (said.get(str(e.request_id)) ?? []).sort((x, y) => x.at - y.at) });
  }
  for (const { entry } of [...list(refusals.items), ...list(errors.items)] as { entry?: Json }[]) {
    const e = obj(entry);
    const status = at0(e.status);
    const path = str(e.path).replace(/^\/api\/v1/, '');
    // A function that failed is there already. Not found and not signed in yet are nothing wrong by themselves.
    if ((status !== 403 && status < 500) || (status >= 500 && /^\/functions\/[^/]+\/invoke/.test(path))) continue;
    let b: Json = {};
    try {
      b = obj(JSON.parse(str(e.error_body)));
    } catch {
      /* it did not say why */
    }
    const on = new URLSearchParams(str(e.query)).get('identifier') ?? undefined;
    // What lightshell tries by itself to tell who can do what is no trouble of the app.
    if (str(e.client_request_id).startsWith(ASKING)) continue;
    const act = ACTS[str(e.method)] ?? 'read';
    const reason = str(b.reason) || undefined;
    const fn = /^\/functions\/([^/]+)\/invoke/.exec(path)?.[1];
    const said = str(b.detail) || str(b.message);
    const text = said && said !== 'Forbidden' ? said : status === 403 ? 'The access rules did not allow it.' : `error ${status}`;
    all.push({
      key: `${status} ${str(e.method)} ${path} ${alike(on ?? '')} ${reason ?? alike(text)}`,
      kind: status === 403 ? 'refused' : 'error',
      at: at0(e.ts),
      count: 1,
      what: fn ? `calling ${decodeURIComponent(fn)}` : on ? `${act === 'read' ? 'reading' : act === 'delete' ? 'deleting' : 'writing'} ${on}` : /^\/(json-)?documents/.test(path) ? (act === 'read' ? 'reading data' : act === 'delete' ? 'deleting data' : 'writing data') : `${str(e.method)} ${path}`,
      fn: fn && decodeURIComponent(fn),
      text,
      reason,
      fix: str(b.fix) || undefined,
      whoId: /^app_user/.test(str(e.auth_method)) || b.subject_class === 'app_user' ? str(e.user_id) || undefined : undefined,
      path: on,
      action: act,
      logs: [],
    });
  }
  const one = new Map<string, BackendWrong>();
  for (const w of all.sort((x, y) => y.at - x.at)) {
    const had = one.get(w.key);
    if (!had) one.set(w.key, w);
    else {
      had.count++;
      // The latest one stands for all, with what another of them knows better.
      had.input ??= w.input;
      had.whoId ??= w.whoId;
      if (!had.logs.length) had.logs = w.logs;
    }
  }
  const out = [...one.values()].slice(0, 100);
  const people = new Map<string, string>((where === 'sandbox' ? (boxOf(dir)?.people ?? []) : []).map((p) => [p.id, p.name]));
  const ids = [...new Set(out.map((w) => w.whoId))].filter((i): i is string => !!i && !people.has(i)).slice(0, 25);
  // A request with one of the project's own keys is told with an id too, which is nobody's.
  await Promise.all(ids.map(async (id) => ask(a, 'GET', `/app/users/${encodeURIComponent(id)}`).then((u) => obj(u.attributes).bootstrap_admin !== true && people.set(id, somebody(u).email || somebody(u).name), () => undefined)));
  for (const w of out) {
    w.who = w.whoId && people.get(w.whoId);
    if (!w.who) w.whoId = undefined;
  }
  return out;
}

// ---------- why ----------

const DOING: Record<BackendAct, string> = { read: 'read', write: 'change', delete: 'delete', list: 'list' };

/** Which rule decides whether somebody may do something, in words. `reason` is what XCiteDB said when it happened. */
export async function whyOf(root: string, dir: string, where: BackendWhere, o: { person?: string; path: string; action: BackendAct; reason?: string }): Promise<BackendWhy> {
  if (!o.path.startsWith('/')) throw new Error('Give the place of the data, beginning with /, such as /posts/1.');
  const a = at(root, dir, where);
  const [rules, iso] = await Promise.all([orNone(ask(a, 'GET', '/security/policies?limit=500')), orNone(ask(a, 'GET', '/security/user-isolation'))]);
  const box = where === 'sandbox' ? boxOf(dir) : undefined;
  const made = o.person ? box?.people.find((p) => p.name.toLowerCase() === o.person!.toLowerCase()) : undefined;
  const who = o.person ? await find(a, made?.id ?? o.person) : undefined;
  let allowed: boolean;
  let by = '';
  /** A rule that would allow it, if something else did not stand above it. */
  let but = '';
  let reason = o.reason ?? '';
  if (who) {
    const r = await ask(a, 'POST', '/security/check', { subject: { type: 'app_user', user_id: who.id, email: who.email, groups: who.groups }, identifier: o.path, action: o.action });
    allowed = r.effect === 'allow';
    by = str(r.matched_policy_id);
    reason ||= str(r.reason);
    // A rule does not help against this one.
    if ((o.action === 'write' || o.action === 'delete') && walled(iso, who.id, o.path)) {
      if (allowed) but = by;
      allowed = false;
      by = reason = 'strict_mode';
    }
    // Reading can be tried for real, and that is what counts.
    if (made && box && o.action === 'read') {
      const got = await tried(await signedIn({ ...box, url: a.url }, made.name), 'read', o.path);
      if (!got.allowed) by = got.by || by;
      if (allowed !== got.allowed) reason = got.reason;
      allowed = got.allowed;
    }
  } else if (box && (o.action === 'read' || o.action === 'list')) {
    const got = await tried({ url: a.url, key: box.browser, headers: { ...RULES_ON } }, 'read', o.path);
    ({ allowed, by } = got);
    reason ||= got.reason;
  } else {
    // XCiteDB does not tell by itself what visitors may do. In a throwaway session it is tried: over a copy of live, or with the sandbox's rules.
    const got = await inSession(root, dir, { ...(where === 'live' ? { overlay: true } : {}), ...SHUT }, async (s) => {
      if (!s.visitor) throw new Error('lightshell does not know the public key of this project, so it cannot tell what somebody who is not signed in may do.');
      if (where === 'sandbox') {
        await ask(s.own, 'PUT', '/security/config', await ask(a, 'GET', '/security/config'));
        if (iso.enabled === true) await ask(s.own, 'PUT', '/security/user-isolation', Object.fromEntries(['enabled', 'namespace_pattern', 'enforce_user_spaces', 'shared_read_paths', 'shared_write_paths', 'shared_write_groups'].filter((k) => iso[k] !== undefined).map((k) => [k, iso[k]])));
        for (const p of list(rules.policies)) if (p.system_managed !== true && !p.managed_by) await ask(s.own, 'POST', '/security/policies', (({ policy_id, ...policy }) => ({ policy_id, policy }))(p));
      }
      return tried(s.visitor, o.action, o.path);
    });
    ({ allowed, by } = got);
    reason ||= got.reason;
  }
  const rule = list(rules.policies).find((p) => str(p.policy_id) === by && p.system_managed !== true && !p.managed_by && !by.startsWith('_'));
  const them = who ? who.name : 'Somebody who is not signed in';
  const may = `${them} ${allowed ? 'may' : 'may not'} ${DOING[o.action]} ${o.path}`;
  if (rule) return { allowed, says: `${may}. A rule ${allowed ? 'allows' : 'refuses'} it.`, id: `policy/${by}`, name: by, rule: ruleSays(rule) };
  const space = str(iso.namespace_pattern);
  const isolation = { id: 'security/isolation', name: 'isolation' };
  if (allowed && /isolation|namespace/.test(by)) return { allowed, says: `${may}. It is in ${/shared/.test(by) ? 'a place that is shared with everybody' : 'their own private space'}.`, ...isolation };
  if (allowed) return { allowed, says: `${may}. No rule speaks of it, and what no rule speaks of is allowed.`, id: 'security/security', name: 'security' };
  if (!who && (/^strict_mode/.test(reason) || by === 'strict_mode')) return { allowed, says: `${may}. Only people who are signed in can change things here, in their own private space. Let them sign in first, or have a function do it with the rights of the app.`, ...isolation };
  if (/^strict_mode/.test(reason) || by === 'strict_mode') return { allowed, says: `${may}. People change nothing outside their private space${space ? `, ${space}` : ''}. ${but && !but.startsWith('_') ? `The rule ${but} would allow it, but this setting stands above the rules. ` : ''}Put the data there, or add the place to what all may change.`, ...isolation };
  if (/isolation|namespace/.test(by)) return { allowed, says: `${may}. It is in somebody’s private space${space ? `, ${space}` : ''}, which is theirs alone.`, ...isolation };
  if (reason === 'tenant_security_unconfigured') return { allowed, says: `${may}. This backend has no rules at all yet, and then nothing is allowed.` };
  if (/default_deny|abac_denied/.test(`${reason} ${by}`)) return { allowed, says: `${may}. No rule allows it, and what no rule speaks of is refused.` };
  return { allowed, says: `${may}.${reason ? ` XCiteDB’s reason: ${reason.replace(/_/g, ' ')}.` : ''}` };
}

/** Does it, where that does no harm, and tells what came of it. */
async function tried(a: At, action: BackendAct, path: string): Promise<{ allowed: boolean; by: string; reason: string }> {
  const id = encodeURIComponent(path);
  // Marked, so that it is not listed among what went wrong.
  a = { ...a, headers: { ...a.headers, 'X-Request-Id': `${ASKING}${randomUUID()}` } };
  try {
    await (action === 'write' ? ask(a, 'POST', '/json-documents', { identifier: path, data: { check: true } }) : ask(a, action === 'delete' ? 'DELETE' : 'GET', `/json-documents?identifier=${id}`));
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    if (err.status === 401 || err.status === 403) return { allowed: false, by: err.rule, reason: err.reason };
    // Not being there is only said to those who may look.
    if (err.status !== 404) throw err;
  }
  return { allowed: true, by: '', reason: '' };
}
