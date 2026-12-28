// XCiteDB's access rules, triggers and bundle files in plain sentences.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { BackendChange, CpArea } from './protocol.js';
import { list, str, type Json } from './xcitebox.js';

const words = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : []);
const and = (l: string[], last = 'and'): string => (l.length < 2 ? (l[0] ?? '') : `${l.slice(0, -1).join(', ')} ${last} ${l.at(-1)}`);

function who(s: Json): string {
  const type = str(s.type);
  const base =
    type === 'app_user' ? 'signed-in people' : type === 'anonymous_app_client' ? 'visitors who are not signed in' : type === 'developer' ? 'developers' : type === 'member' ? 'project members' : type === 'any' || !type ? 'everybody' : type.replace(/_/g, ' ');
  const more: string[] = [];
  const groups = words(s.groups);
  if (groups.length) more.push(`in ${and(groups.map((g) => `“${g}”`), 'or')}`);
  if (words(s.not_groups).length) more.push(`not in ${and(words(s.not_groups).map((g) => `“${g}”`), 'or')}`);
  if (words(s.roles).length) more.push(`with the role ${and(words(s.roles).map((g) => `“${g}”`), 'or')}`);
  if (words(s.not_roles).length) more.push(`without the role ${and(words(s.not_roles).map((g) => `“${g}”`), 'or')}`);
  const ids = words(s.user_ids);
  if (ids.length) more.push(ids.length > 3 ? `among ${ids.length} named ones` : `named ${and(ids, 'or')}`);
  return [base, ...more].join(' ');
}

/** What the actions come to. Asking questions of data (`unquery`) goes without saying beside reading it. */
function what(actions: string[], no: boolean): string {
  const has = new Set(actions);
  const all = has.has('*');
  const out = [all || has.has('read') || has.has('list') ? 'read' : '', all || has.has('write') ? 'change' : '', all || has.has('delete') ? 'delete' : ''].filter(Boolean);
  const others = actions.filter((a) => !['*', 'read', 'list', 'write', 'delete', ...(out.length ? ['unquery'] : [])].includes(a)).map((a) => (a === 'unquery' ? 'query' : a));
  return and([...out, ...others], no ? 'or' : 'and');
}

function where(r: Json, no: boolean): string {
  const any = no ? 'any data' : 'all data';
  const own = (p: string) => p.replace(/\$\{\s*user\.id\s*\}/g, '<their id>');
  const at = list(r.identifiers).map((i) => {
    if (typeof i === 'string') return i as string;
    if (i.exact) return own(str(i.exact));
    if (i.match_start) return str(i.match_start) === '/' ? any : `${no ? 'anything' : 'everything'} in ${own(str(i.match_start))}`;
    if (i.match_end) return `what ends in ${own(str(i.match_end))}`;
    if (i.contains) return `what has “${own(str(i.contains))}” in its path`;
    return `what matches ${str(i.regex)}`;
  });
  // A folder and the document at its own path are one place to a person.
  const folders = new Set(list(r.identifiers).map((i) => str(i.match_start).replace(/\/$/, '')));
  const shown = at.filter((a, i) => !folders.has(str(list(r.identifiers)[i].exact)) || !str(list(r.identifiers)[i].exact));
  return shown.length ? and([...new Set(shown)]) : any;
}

export function ruleSays(p: Json): string {
  const people = who((p.subjects ?? {}) as Json);
  const cond = (p.conditions ?? {}) as Json;
  const when = [words(cond.branches).length ? `on the branch ${and(words(cond.branches), 'or')}` : '', str(cond.expression) ? `when ${str(cond.expression)}` : ''].filter(Boolean).join(', ');
  return `${people[0].toUpperCase()}${people.slice(1)} ${p.effect === 'deny' ? 'can’t' : 'can'} ${what(words(p.actions), p.effect === 'deny') || 'use'} ${where((p.resources ?? {}) as Json, p.effect === 'deny')}${when ? `, ${when}` : ''}.`;
}

/** People who are not signed in may change something by this rule. */
export function isRisky(p: Json): boolean {
  const type = str(((p.subjects ?? {}) as Json).type);
  const s = (p.subjects ?? {}) as Json;
  const all = !words(s.groups).length && !words(s.roles).length && !words(s.user_ids).length;
  return p.effect !== 'deny' && (type === 'anonymous_app_client' || ((type === 'any' || !type) && all)) && words(p.actions).some((a) => /^(write|delete|\*)$/.test(a)) && !str(((p.conditions ?? {}) as Json).expression);
}

export function jobSays(t: Json): string {
  const match = (t.match ?? {}) as Json;
  const place = str(match.identifier) || str(match.match_start) || str(match.identifier_prefix) || str(match.identifier_pattern);
  const event = { document_written: 'something is saved', document_deleted: 'something is deleted', meta_changed: 'a document changes' }[str(t.event)] ?? (str(t.event) || 'something happens');
  const does = [t.action, ...list(t.actions)].filter(Boolean).map((a) => {
    const x = a as Json;
    return x.kind === 'function' || x.function || x.type === 'function' ? `run ${str(x.function) || str(x.name) || 'a function'}` : (str(x.kind) || str(x.type) || 'do something').replace(/_/g, ' ');
  });
  return `When ${event}${place ? ` in ${place}` : ''}, ${t.phase === 'before' ? `refuse it${str(t.reject_reason) ? `: ${str(t.reject_reason)}` : ' if it does not fit'}` : and(does) || 'do something'}.${t.enabled === false ? ' (Off)' : ''}`;
}

/** What a file of the bundle holds, or undefined when it is not there or not readable. */
export function readPart(file: string): Json | undefined {
  try {
    const text = readFileSync(file, 'utf8');
    const v: unknown = /\.ya?ml$/.test(file) ? parse(text) : JSON.parse(text);
    return v && typeof v === 'object' ? (v as Json) : undefined;
  } catch {
    return undefined;
  }
}

const AREA: Record<string, CpArea> = { functions: 'function', helpers: 'helper', agents: 'agent', plugins: 'plugin', 'plugin-bindings': 'binding', policies: 'policy', triggers: 'trigger', profiles: 'profile', settings: 'setting', 'secondary-indexes': 'index', 'child-project-templates': 'child', 'api-keys': 'key' };
/** What changed files mean for the backend. The paths are from `root`. */
export function changesOf(root: string, files: { path: string; status: string }[]): BackendChange[] {
  const out = new Map<string, BackendChange>();
  for (const f of files) {
    const m = /(?:^|\/)xcitedb\/control-plane\/(?:([\w-]+)\/)?([^/]+)/.exec(f.path);
    if (!m) continue;
    const kind = m[1] ? AREA[m[1]] : /^(isolation|security|public_access)\./.test(m[2]) ? 'security' : undefined;
    const name = m[2].replace(/\.(json|ya?ml|ts|js)$/, '');
    if (!kind || /\.md$/.test(m[2])) continue;
    const gone = /^D|D$|deleted/.test(f.status);
    const fresh = /^(A|\?|U)|^added|^untracked/.test(f.status);
    const id = `${kind}/${name}`;
    const had = out.get(id);
    const how = gone ? 'removed' : fresh ? 'new' : 'changed';
    if (had) {
      // Of several files of a function, one that was changed or stays says it is not new or gone.
      if (had.how !== how) had.how = 'changed';
      if (/\/src\.|index\./.test(f.path)) had.file = f.path;
      continue;
    }
    const c: BackendChange = { kind, name, how, file: f.path };
    if (!gone) {
      const at = f.path.slice(0, m.index + m[0].length);
      const folder = kind === 'function' || kind === 'agent';
      const p = folder ? (readPart(join(root, at, 'manifest.json')) ?? readPart(join(root, at, 'manifest.yaml'))) : readPart(join(root, f.path));
      // A binding goes by what it says it binds, whatever its file is called.
      if (p && kind === 'binding' && str(p.interface_id)) c.name = `${str(p.interface_id)}.${str(p.binding_name)}`;
      if (p) c.says = kind === 'policy' ? ruleSays(p) : kind === 'trigger' ? jobSays(p) : str(p.description) || undefined;
      if (p && kind === 'policy' && isRisky(p)) c.risky = true;
    }
    out.set(id, c);
  }
  return [...out.values()];
}
