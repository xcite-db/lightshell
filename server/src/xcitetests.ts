// Calls of functions that are kept as tests, in xcitedb/calls beside the control plane, a file for
// each function. Git has them, and an agent can write them as well as the Backend tab can.
//
// Each call is run in a test session of its own, which begins empty: it gets live's strictness, what
// the files say, Alice and Bob, and the data the call names. So no call sees what another one left,
// and nothing reaches the sandbox or live.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { at, callAs, type At } from './backend.js';
import { bundleOf, forTests, intoSession, profilesOn } from './controlplane.js';
import type { BackendCall, BackendCallResult, BackendCalls } from './protocol.js';
import { ask, boxOf, likeLive, makePeople, Refused, str, type Json, type Person } from './xcitebox.js';
import { liveFor } from './xcitedb.js';
import { inSession, plainError, SHUT, STOPPED } from './xcitedebug.js';

const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const why = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const PEOPLE = ['Alice', 'Bob'];
/** Stands for something that is another each time. */
const ANY = '{{any}}';

/** A call as it is written in its file. */
interface Kept {
  name: string;
  /** Alice or Bob; left out for somebody who is not signed in. */
  as?: string | null;
  input?: unknown;
  /** Data that is there before, by its path. */
  before?: Json;
  /** The profile that says what other services do. Without one, nothing is sent out. */
  outside?: string;
  /** What its answer has, at least; or what its error says. Neither: it works. */
  expect?: { answer?: unknown; error?: string };
  /** What the data is afterwards, at least; null for what must not be there. */
  data?: Json;
}
interface One {
  call: BackendCall;
  it: Kept;
}

// ---------- the files ----------

const folder = (dir: string): string => join(bundleOf(dir) ?? join(dir, 'xcitedb'), 'calls');
function readFile(file: string): Kept[] {
  const v = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  const calls = obj(v).calls;
  if (!Array.isArray(calls)) throw new Error('it has no list called “calls”');
  return calls as Kept[];
}
const short = (v: unknown, n = 160): string => {
  const t = typeof v === 'string' ? v : (JSON.stringify(v) ?? '');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
function expects(c: Kept): string {
  const e = obj(c.expect);
  const what = e.error !== undefined ? `fails${e.error ? ` with “${short(e.error)}”` : ''}` : e.answer !== undefined ? `answers ${short(e.answer)}` : 'works';
  const n = Object.keys(obj(c.data)).length;
  return `${what}${n ? `, and leaves the right data in ${n === 1 ? Object.keys(c.data!)[0] : `${n} places`}` : ''}`;
}
/** What is wrong with a call as it is written. */
function faulty(c: Kept, profiles: string[]): string | undefined {
  if (!isObj(c)) return 'It is not an object.';
  if (!str(c.name).trim()) return 'It has no name.';
  if (c.as && !PEOPLE.includes(c.as)) return `“as” is ${short(c.as)}. The people of a test are Alice and Bob.`;
  if (c.outside && !c.outside.startsWith('system:') && !profiles.includes(c.outside)) return `There is no profile called ${c.outside} in the files.`;
  for (const k of ['before', 'data', 'expect'] as const) if (c[k] !== undefined && !isObj(c[k])) return `“${k}” is not an object.`;
  const bad = [...Object.keys(obj(c.before)), ...Object.keys(obj(c.data))].find((p) => !p.startsWith('/'));
  return bad === undefined ? undefined : `The place of data begins with /, and ${short(bad)} does not.`;
}
function all(dir: string, profiles = forTests(dir).profiles.map((p) => p.name)): One[] {
  const at = folder(dir);
  if (!existsSync(at)) return [];
  const out: One[] = [];
  for (const f of readdirSync(at).filter((n) => n.endsWith('.json')).sort()) {
    const fn = basename(f, '.json');
    const file = relative(dir, join(at, f));
    let calls: Kept[];
    try {
      calls = readFile(join(at, f));
    } catch (err) {
      out.push({ it: { name: '' }, call: { id: `${fn}/`, file, name: f, fn, input: '', expects: '', problem: `The file cannot be read: ${why(err).split('\n')[0]}` } });
      continue;
    }
    const names = new Set<string>();
    calls.forEach((c, i) => {
      const name = str(obj(c).name).trim() || `Call ${i + 1}`;
      const problem = faulty(c, profiles) ?? (names.has(name) ? 'Another call in this file has the same name.' : undefined);
      const id = names.has(name) ? `${fn}/${name} (${i + 1})` : `${fn}/${name}`;
      names.add(name);
      out.push({ it: c, call: { id, file, name, fn, as: str(obj(c).as) || undefined, input: JSON.stringify(obj(c).input ?? {}, null, 2), expects: problem ? '' : expects(c), outside: str(obj(c).outside) || undefined, problem } });
    });
  }
  return out;
}
export const hasCalls = (dir: string): boolean => !!bundleOf(dir) && all(dir, []).length > 0;

export async function callsOf(root: string, dir: string): Promise<BackendCalls> {
  const t = forTests(dir);
  const live = liveFor(root, dir) ? at(root, dir, 'live') : undefined;
  const [on, recorded] = await Promise.all([
    live && t.profiles.length ? profilesOn(live, t.profiles).catch(() => undefined) : undefined,
    live ? Promise.all(t.plugins.map(async (plugin) => ({ plugin, count: await ask(live, 'GET', `/admin/plugins/${encodeURIComponent(plugin)}/replay-cache`).then((r) => Number(r.count) || 0, () => 0) }))) : [],
  ]);
  return { calls: all(dir, t.profiles.map((p) => p.name)).map((o) => o.call), profiles: t.profiles.map((p) => ({ name: p.name, live: on?.get(p.name) ?? 'unknown' })), hosts: t.hosts, recorded };
}

// ---------- comparing ----------

/** Where `got` is not what was wanted, in words. What it has besides does not matter. */
export function unlike(want: unknown, got: unknown, where: string): string | undefined {
  if (want === ANY) return got === undefined ? `${where} is missing` : undefined;
  if (Array.isArray(want)) {
    if (!Array.isArray(got)) return `${where} is ${short(got) || 'missing'} instead of a list`;
    if (got.length !== want.length) return `${where} has ${got.length} instead of ${want.length}`;
    for (const [i, w] of want.entries()) {
      const no = unlike(w, got[i], `${where}[${i}]`);
      if (no) return no;
    }
    return undefined;
  }
  if (isObj(want)) {
    if (!isObj(got)) return got === undefined ? `${where} is missing` : `${where} is ${short(got)} instead of ${short(want)}`;
    for (const [k, w] of Object.entries(want)) {
      const no = unlike(w, got[k], `${where}.${k}`);
      if (no) return no;
    }
    return undefined;
  }
  return want === got ? undefined : got === undefined ? `${where} is missing` : `${where} is ${short(got) || '""'} instead of ${short(want) || '""'}`;
}

/** Whether a value has to do with when it was made. */
function dated(v: unknown): boolean {
  const day = 26 * 3600_000;
  if (typeof v === 'number') return [v, v * 1000].some((t) => Math.abs(t - Date.now()) < day);
  if (typeof v !== 'string') return false;
  return [...v.matchAll(/\d{4}-\d{2}-\d{2}/g)].some(([d]) => Math.abs(Date.parse(d) - Date.now()) < 2 * day) || (/^\d{10,13}$/.test(v) && dated(Number(v)));
}
/** What two answers to the same call have in common: that is what can be counted on. */
export function common(a: unknown, b: unknown): unknown {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length ? a.map((x, i) => common(x, b[i])) : ANY;
  if (isObj(a) && isObj(b)) return Object.fromEntries(Object.keys(a).filter((k) => k in b).map((k): [string, unknown] => [k, common(a[k], b[k])]).filter(([, v]) => v !== ANY));
  return a === b && !dated(a) ? a : ANY;
}

// ---------- running ----------

const swap = <T>(v: T, by: [string, string][]): T => {
  if (v === undefined) return v;
  let t = JSON.stringify(v);
  for (const [from, to] of by) if (from) t = t.split(from).join(to);
  return JSON.parse(t) as T;
};
const named = (people: { id: string; name: string }[]): [string, string][] => people.map((p) => [`{{${p.name}}}`, p.id]);
const back = (people: { id: string; name: string }[]): [string, string][] => named(people).map(([a, b]) => [b, a]);

interface Came {
  ok: boolean;
  answer?: unknown;
  text: string;
  error?: string;
  ms: number;
  logs: BackendCallResult['logs'];
  people: Person[];
  /** The data at the places asked for; undefined where there is none. */
  data: Map<string, unknown>;
}
const docAt = async (a: At, path: string): Promise<Json | undefined> => {
  const v = await ask<unknown>(a, 'GET', `/json-documents?identifier=${encodeURIComponent(path)}`).catch((err: unknown) => {
    if (err instanceof Refused && err.status === 404) return undefined;
    throw err;
  });
  // A place that was only written to in passing answers with an empty list. A document is an object.
  return isObj(v) ? v : undefined;
};

async function runOne(root: string, dir: string, fn: string, c: Kept, record?: boolean): Promise<Came> {
  const live = liveFor(root, dir)!;
  const body = c.outside ? forTests(dir).profiles.find((p) => p.name === c.outside)?.body : undefined;
  // Secrets are only the real ones where the profile says so.
  const real = record || Object.values(obj(body?.secrets)).includes('real');
  const how: Json = record ? { inherit_secrets: true, plugin_replay_mode: 'record', ...(c.outside ? { profile: c.outside } : {}) } : c.outside ? { profile: c.outside, plugin_replay_mode: 'replay-strict', ...(real ? { inherit_secrets: true } : {}) } : SHUT;
  return inSession(root, dir, how, async (s) => {
    await likeLive(live, s.own);
    const refused = await intoSession(root, dir, s.own, real ? 'none' : 'pretend');
    // Whatever other services are let through, no mail goes to anybody.
    if (how !== SHUT) await ask(s.own, 'PUT', '/app/email/config', { delivery_mode: 'none' });
    const people = await makePeople(s.own);
    const by = named(people);
    for (const [path, data] of Object.entries(swap(obj(c.before), by))) await ask(s.own, 'POST', '/json-documents', { identifier: path, data });
    const who = people.find((p) => p.name === c.as);
    const as = who ? await s.as(who.email, who.password) : s.visitor;
    if (!as) throw new Error('lightshell does not know the public key of this project, which is what somebody who is not signed in calls with. Say who calls it.');
    const got = await callAs(as, s.own, fn, JSON.stringify(swap(c.input ?? {}, by)));
    const data = new Map<string, unknown>();
    for (const path of Object.keys(obj(c.data))) data.set(path, await docAt(s.own, swap(path, by)));
    // A function that XCiteDB did not take fails for that reason, which is the one to tell.
    const own = refused.find((r) => r.startsWith(`function ${fn}:`));
    return { ok: got.run.ok, answer: got.answer, text: got.text, error: own ? `XCiteDB does not take it: ${own}` : got.run.error && plainError(got.run.error), ms: got.run.ms ?? 0, logs: got.run.logs, people, data };
  });
}

function judge(c: Kept, came: Came): string | undefined {
  const e = obj(c.expect);
  const by = named(came.people);
  if (e.error !== undefined) {
    if (came.ok) return 'It worked, and it should fail.';
    const want = swap(str(e.error), by);
    if (!came.error?.includes(want)) return `It failed with “${short(came.error?.split('\n')[0])}” instead of “${short(want)}”.`;
  } else if (!came.ok) return `It failed: ${came.error}`;
  else if (e.answer !== undefined) {
    const no = unlike(swap(e.answer, by), came.answer, 'The answer');
    if (no) return `${no}.`;
  }
  for (const [path, want] of Object.entries(obj(c.data))) {
    const got = came.data.get(path);
    const no = want === null ? (got === undefined ? undefined : `${path} is there, and should not be`) : unlike(swap(want, by), got, path);
    if (no) return `${no}.`;
  }
  return undefined;
}

/** Does something for each, a few at a time: XCiteDB lets a project have few test sessions at once. */
async function few<A, B>(items: A[], go: (a: A) => Promise<B>): Promise<B[]> {
  const out: B[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(3, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await go(items[i]);
      }
    }),
  );
  return out;
}

/** Runs the calls given, or all. With `record`, plugins are really asked, and what they answer is kept for later runs. */
export async function runCalls(root: string, dir: string, o: { ids?: string[]; record?: boolean; done?: (n: number, of: number) => void } = {}): Promise<BackendCallResult[]> {
  const mine = all(dir).filter((x) => !o.ids || o.ids.includes(x.call.id));
  if (!mine.length) throw new Error(o.ids ? 'These calls are not in the files any more.' : 'No calls are kept as tests yet.');
  if (!liveFor(root, dir)) throw new Error('lightshell needs a live secret key of this project to run them, as XCiteDB makes test sessions with it. You can give it one under “What is deployed”.');
  const profiles = await profilesOn(at(root, dir, 'live'), forTests(dir).profiles.filter((p) => mine.some((x) => x.it.outside === p.name)));
  let n = 0;
  return few(mine, async ({ call, it }): Promise<BackendCallResult> => {
    const no = (text: string): BackendCallResult => ({ id: call.id, ok: false, why: text, got: '', ms: 0, logs: [] });
    try {
      if (call.problem) return no(call.problem);
      const p = it.outside && profiles.get(it.outside);
      if (p && p !== 'same') return no(`The answers it needs, ${it.outside}, are ${p === 'none' ? 'not on live yet' : 'not on live as they are in the files'}, and XCiteDB takes them from there. Put them there under Tests; nothing uses them but tests.`);
      const came = await runOne(root, dir, call.fn, it, o.record);
      return { id: call.id, ok: !judge(it, came), why: judge(it, came), got: came.ok ? came.text : (came.error ?? ''), ms: came.ms, logs: came.logs };
    } catch (err) {
      return no(why(err));
    } finally {
      o.done?.(++n, mine.length);
    }
  });
}

// ---------- keeping ----------

const FUNCTION = /^[\w.-]{1,100}$/;

/** Keeps a call as a test, with what comes of it in a fresh session. `needs` is data of the sandbox that it has to find there. */
export async function keepCall(root: string, dir: string, o: { name: string; fn: string; person?: string; input: string; needs: string[]; outside?: string; expect: 'answer' | 'works' | 'fails' }): Promise<string> {
  if (!FUNCTION.test(o.fn) || o.fn.startsWith('.')) throw new Error('There is no such function.');
  if (!bundleOf(dir)) throw new Error('This checkout has no ./xcitedb folder yet.');
  const name = o.name.trim();
  if (!name) throw new Error('Give it a name that says what should happen.');
  let input: unknown;
  try {
    input = o.input.trim() ? JSON.parse(o.input) : {};
  } catch {
    throw new Error('The input is not valid JSON.');
  }
  const file = join(folder(dir), `${o.fn}.json`);
  const had = existsSync(file) ? readFile(file) : [];
  if (had.some((c) => c.name === name)) throw new Error('A call of this function is kept under that name already.');
  const people = boxOf(dir)?.people ?? [];
  const before: Json = {};
  for (const path of o.needs.map((p) => p.trim()).filter(Boolean)) {
    const doc = await docAt(at(root, dir, 'sandbox'), path);
    if (!doc) throw new Error(`There is no data at ${path} in the sandbox.`);
    before[path] = doc;
  }
  const c: Kept = swap({ name, ...(o.person ? { as: o.person } : {}), input, ...(Object.keys(before).length ? { before } : {}), ...(o.outside ? { outside: o.outside } : {}) }, back(people));
  const wrong = faulty(c, forTests(dir).profiles.map((p) => p.name));
  if (wrong) throw new Error(wrong);
  // Twice, as only what is the same both times can be expected of it.
  const [a, b] = await Promise.all([runOne(root, dir, o.fn, c), runOne(root, dir, o.fn, c)]);
  const shut = [a, b].find((r) => !r.ok && STOPPED.test(`${r.error} ${r.logs.map((l) => l.text).join(' ')}`));
  if (shut) throw new Error('It wants something of another service, and nothing is sent to those in a test. Choose made-up answers for them, or record what a plugin answers.');
  if (o.expect === 'fails') {
    if (a.ok || b.ok) throw new Error('In a fresh session it works, so it cannot be kept as a call that fails.');
    const [x, y] = [a, b].map((r) => swap((r.error ?? '').split('\n')[0], back(r.people)));
    c.expect = { error: x === y ? x : '' };
  } else {
    const bad = [a, b].find((r) => !r.ok);
    if (bad) throw new Error(`In a fresh session it fails: ${bad.error}\n${o.needs.length ? '' : 'It may need data that is in the sandbox and not there. Name that data below.'}`.trim());
    const same = common(swap(a.answer, back(a.people)), swap(b.answer, back(b.people)));
    c.expect = o.expect === 'answer' && same !== ANY && same !== undefined ? { answer: same } : {};
  }
  mkdirSync(dirname(file), { recursive: true });
  // It took a while: an agent may have written there meanwhile.
  writeFileSync(file, `${JSON.stringify({ calls: [...(existsSync(file) ? readFile(file) : []), c] }, null, 2)}\n`);
  return expects(c);
}

export function dropCall(dir: string, id: string): void {
  const one = all(dir).find((x) => x.call.id === id);
  if (!one || !one.it.name) throw new Error('This call is not in the files any more.');
  const file = join(dir, one.call.file);
  // `all` and this read the same file in the same order.
  const calls = readFile(file);
  const at = all(dir).filter((x) => x.call.file === one.call.file).findIndex((x) => x.call.id === id);
  calls.splice(at, 1);
  if (calls.length) writeFileSync(file, `${JSON.stringify({ calls }, null, 2)}\n`);
  else rmSync(file);
}

/** Drops the recorded answers of the plugins, so that they are recorded anew. */
export async function forgetAnswers(root: string, dir: string): Promise<void> {
  const live = at(root, dir, 'live');
  for (const p of forTests(dir).plugins) await ask(live, 'DELETE', `/admin/plugins/${encodeURIComponent(p)}/replay-cache`);
}
