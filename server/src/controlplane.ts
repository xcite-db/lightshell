// The control plane of a project on XCiteDB: functions, access rules, settings and the rest, which
// are files under xcitedb/control-plane. This compares a checkout's files with its sandbox and with
// live, shows and changes single elements, and deploys.
//
// Files are what counts. Whatever is changed here is changed in them, where git and an agent see it
// too, and gets to a server by a deploy. Only the values of secrets go to a server directly.
//
// Reading the files into what XCiteDB is sent is left to its client, as the project has it installed:
// that decides what a deploy from this project really does. Its own command for a plan sends secrets
// along, though, so a small program of ours asks for the plan and changes nothing.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { stringify } from 'yaml';
import { at, type At } from './backend.js';
import { readValue, setValue } from './jsontext.js';
import type { BackendChange, BackendVersion, BackendWhere, CpArea, CpDiff, CpItem, CpPart, CpSecret, CpStand, CpTarget, CpView } from './protocol.js';
import { ask, boxOf, list, Refused, str, type Json } from './xcitebox.js';
import { envOf, excludeQuietly, liveFor, PACKAGE, run } from './xcitedb.js';
import { isRisky, jobSays, ruleSays } from './xciterules.js';

const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const sha = (t: string | Buffer): string => createHash('sha256').update(t).digest('hex');
const DOC = ['.json', '.yaml', '.yml'];
const isYaml = (f: string): boolean => /\.ya?ml$/.test(f);

// ---------- what there is ----------

/** Where each kind is kept, and what XCiteDB calls it in a plan. */
const AREAS: { area: CpArea; dir: string; domain: string; shape: 'doc' | 'folder' | 'code' }[] = [
  { area: 'function', dir: 'functions', domain: 'function', shape: 'folder' },
  { area: 'helper', dir: 'helpers', domain: 'helper', shape: 'code' },
  { area: 'agent', dir: 'agents', domain: 'agent', shape: 'folder' },
  { area: 'plugin', dir: 'plugins', domain: 'plugin', shape: 'doc' },
  { area: 'binding', dir: 'plugin-bindings', domain: 'plugin_binding', shape: 'doc' },
  { area: 'policy', dir: 'policies', domain: 'policy', shape: 'doc' },
  { area: 'trigger', dir: 'triggers', domain: 'trigger', shape: 'doc' },
  { area: 'profile', dir: 'profiles', domain: 'profile', shape: 'doc' },
  { area: 'setting', dir: 'settings', domain: 'settings', shape: 'doc' },
  { area: 'index', dir: 'secondary-indexes', domain: 'secondary_index', shape: 'doc' },
  { area: 'child', dir: 'child-project-templates', domain: 'child_project_template', shape: 'doc' },
  { area: 'key', dir: 'api-keys', domain: 'api_key', shape: 'doc' },
];
const SECURITY = ['isolation', 'security', 'public_access'];
/** Settings that can be made a file of, for those a project has not set yet. */
const SETTINGS: Record<string, string> = {
  cors: 'Which websites may use this backend',
  app_auth: 'Signing up and signing in',
  email_provider: 'How mail is sent',
  rate_limits: 'How many requests a minute are let through',
  search: 'Searching data',
  log_config: 'What is logged, and for how long',
  notification_config: 'Who is told when something happens',
  user_id_generator: 'What the ids of new people look like',
  asset_storage: 'Where files are kept',
  backup: 'Backups',
  doc_conf: 'How documents are read',
};
const SECURITY_SAYS: Record<string, string> = {
  isolation: 'Everybody’s private space',
  security: 'What is allowed when no rule says anything',
  public_access: 'What visitors who are not signed in may reach',
};
/** Rules that XCiteDB makes by itself out of the security settings. */
const BUILT_IN = /^_(user_isolation|app_namespace)_/;

/** The checkout's `xcitedb` folder: in its own folder, or one of those below, as in a monorepo. */
export function bundleOf(dir: string): string | undefined {
  const here = (d: string) => existsSync(join(d, 'xcitedb', 'control-plane'));
  if (here(dir)) return join(dir, 'xcitedb');
  let level = [dir];
  for (let depth = 0; depth < 3; depth++) {
    const next: string[] = [];
    for (const d of level) {
      try {
        for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') next.push(join(d, e.name));
      } catch {
        /* a folder we may not read */
      }
    }
    if (next.length > 500) break;
    const found = next.sort().find(here);
    if (found) return join(found, 'xcitedb');
    level = next;
  }
  // Without anything in it yet, it is still where things go.
  return existsSync(join(dir, 'xcitedb')) ? join(dir, 'xcitedb') : undefined;
}
export const hasBundle = (dir: string): boolean => !!bundleOf(dir);

interface Part {
  item: CpItem;
  /** All its files, the main one first. */
  files: string[];
  /** What its main file holds, of those that are JSON or YAML. */
  body?: Json;
}
const filesIn = (d: string): string[] => {
  try {
    return readdirSync(d, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
};
const docIn = (d: string, stem: string): string | undefined => DOC.map((e) => join(d, stem + e)).find((f) => existsSync(f));

function describe(area: CpArea, name: string, b: Json): string | undefined {
  switch (area) {
    case 'policy':
      return ruleSays(b);
    case 'trigger':
      return jobSays(b);
    case 'plugin':
      return b.enabled === false ? 'off' : undefined;
    case 'binding':
      return [str(b.model), str(b.plugin_id)].filter(Boolean).join(' from ') || undefined;
    case 'agent':
      return str(b.description) || str(b.model) || undefined;
    case 'key':
      return `${str(b.key_type) || 'an API'} key, written to ${str(b.output_env_var) || 'the keys file'}`;
    case 'setting':
      return SETTINGS[name];
    case 'security':
      return SECURITY_SAYS[name];
    default:
      return str(b.description) || undefined;
  }
}

/** Every element there is a file for. */
function partsOf(dir: string, base = bundleOf(dir)): Part[] {
  if (!base) return [];
  const cp = join(base, 'control-plane');
  const out: Part[] = [];
  const add = (area: CpArea, stem: string, files: string[]) => {
    const doc = DOC.includes(extname(files[0])) ? files[0] : undefined;
    let body: Json | undefined;
    let problem: string | undefined;
    if (doc) {
      try {
        body = obj(readValue(readFileSync(doc, 'utf8'), isYaml(doc)));
      } catch (err) {
        problem = `${basename(doc)} cannot be read: ${err instanceof Error ? err.message.split('\n')[0] : err}`;
      }
    }
    const name = area === 'binding' && body && str(body.interface_id) ? `${str(body.interface_id)}.${str(body.binding_name)}` : stem;
    const says = body && describe(area, name, body);
    out.push({ files, body, item: { id: `${area}/${name}`, area, name, file: relative(dir, files[0]), says, risky: (area === 'policy' && !!body && isRisky(body)) || undefined, problem } });
  };
  for (const { area, dir: sub, shape } of AREAS) {
    const d = join(cp, sub);
    if (shape === 'folder') {
      let names: string[] = [];
      try {
        names = readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
      } catch {
        /* none of these */
      }
      for (const n of names) {
        const main = docIn(join(d, n), 'manifest');
        const more = area === 'agent' ? filesIn(join(d, n, 'prompts')).map((f) => join(d, n, 'prompts', f)) : ['src.ts', 'src.js'].map((f) => join(d, n, f)).filter((f) => existsSync(f)).slice(0, 1);
        if (main) add(area, n, [main, ...more]);
      }
    } else {
      const ends = shape === 'code' ? ['.ts', '.js'] : DOC;
      for (const f of filesIn(d)) if (ends.includes(extname(f))) add(area, basename(f, extname(f)), [join(d, f)]);
    }
  }
  for (const n of SECURITY) {
    const f = docIn(cp, n);
    if (f) add('security', n, [f]);
  }
  return out;
}

// ---------- asking XCiteDB ----------

/** The client the project has: beside the bundle or above it, or the main checkout's. */
function clientOf(root: string, dir: string): string | undefined {
  const base = bundleOf(dir) ?? dir;
  const from = (start: string, stop: string): string[] => {
    const out: string[] = [];
    for (let d = start; ; d = dirname(d)) {
      out.push(d);
      if (d === stop || dirname(d) === d || !d.startsWith(stop)) return out;
    }
  };
  // In a repository of packages, the client is often at the top of it.
  const top = (d: string): string => {
    for (let at = d; dirname(at) !== at; at = dirname(at)) if (existsSync(join(at, '.git'))) return at;
    return d;
  };
  const other = join(root, relative(dir, base));
  return [...from(base, top(dir)), ...from(other, top(root))].map((d) => join(d, 'node_modules', PACKAGE)).find((d) => existsSync(join(d, 'package.json')));
}
const versionOf = (client: string): string => {
  try {
    return str((JSON.parse(readFileSync(join(client, 'package.json'), 'utf8')) as Json).version);
  } catch {
    return '';
  }
};

/** Stands for a secret there is no value for, so that the files can be read without it. */
const NO_VALUE = 'lightshell-has-no-value-for-this';
const RUNNER = `
let raw = '';
process.stdin.on('data', (d) => (raw += d)).on('end', async () => {
  console.log = console.info = console.debug = console.warn = () => undefined;
  const q = JSON.parse(raw);
  const out = {};
  const call = async (t, method, path, body) => {
    let r;
    try {
      r = await fetch(t.url + '/api/v1' + path, { method, redirect: 'error', headers: { 'X-API-Key': t.key, 'Content-Type': 'application/json', ...t.headers }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(150000) });
    } catch (e) {
      return { status: 0, body: { message: t.url + ' could not be reached.' } };
    }
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  try {
    const x = require(q.client);
    if (typeof x.readBundle !== 'function') throw new Error('The installed version of ${PACKAGE} is too old to read ./xcitedb. Update it.');
    const { body, sharedSecrets = [], pluginDeployEnvSecrets = [] } = await x.readBundle(q.root);
    body.fast_path = false;
    const cp = body.control_plane || {};
    out.has = Object.fromEntries(Object.entries(cp).map(([k, v]) => [k, Object.keys(v || {})]));
    const held = typeof x.readHeldApiKeys === 'function' && x.readHeldApiKeys(q.root, cp.api_keys);
    if (held) body.held_api_keys = held;
    if (q.does === 'plan') {
      out.plans = Object.fromEntries(await Promise.all(Object.entries(q.targets).map(async ([k, t]) => [k, await call(t, 'POST', '/admin/migrate/plan', body)])));
    } else {
      out.unset = [];
      if (q.secrets)
        for (const s of [...pluginDeployEnvSecrets.map((p) => ({ name: p.canonical, value: p.value })), ...sharedSecrets.map((r) => ({ name: r.name, value: process.env[r.envVar] }))]) {
          // Plugins are not installed without their secrets, and a test must not have the real ones.
          if (q.secrets === 'pretend') s.value = 'lightshell-pretends';
          if (!s.value || s.value === ${JSON.stringify(NO_VALUE)}) { out.unset.push(s.name); continue; }
          const r = await call(q.target, 'PUT', '/app/secrets/' + encodeURIComponent(s.name), { value: s.value });
          if (r.status >= 300 || !r.status) throw new Error('The secret ' + s.name + ' could not be set: ' + (r.body.message || r.status));
        }
      if (q.planHash) body.plan_hash = q.planHash;
      if (q.prune) body.auto_apply = { ...body.auto_apply, prune: true };
      out.done = await call(q.target, 'POST', '/admin/migrate', body);
    }
  } catch (e) {
    out.error = String((e && e.message) || e).slice(0, 2000);
  }
  process.stdout.write(JSON.stringify(out));
});
`;
interface Ran {
  error?: string;
  has?: Record<string, string[]>;
  plans?: Record<string, { status: number; body: Json }>;
  done?: { status: number; body: Json };
  unset?: string[];
}

/** The variables that files of the control plane take secrets from, and their values where this checkout has them. */
function deployEnv(dir: string, base: string): Map<string, string | undefined> {
  const names = new Set<string>();
  for (const p of partsOf(dir, base)) for (const m of JSON.stringify(p.body ?? {}).matchAll(/deploy-env:([A-Za-z_]\w*)/g)) names.add(m[1]);
  for (const s of sharedOf(base)) if (s.from) names.add(s.from);
  const files = [join(base, '.xcitedb.secrets'), join(dir, '.xcitedb.secrets'), join(dir, '.env.local'), join(dir, '.env')].map(envOf);
  return new Map([...names].map((n) => [n, files.map((f) => f.get(n)).find(Boolean) || process.env[n] || undefined]));
}
function sharedOf(base: string): { name: string; from?: string }[] {
  const f = docIn(join(base, 'control-plane'), 'shared-secrets');
  try {
    return f ? list(readValue(readFileSync(f, 'utf8'), isYaml(f))).map((s) => ({ name: str(s.name), from: /^deploy-env:(\w+)$/.exec(str(s.from))?.[1] })) : [];
  } catch {
    return [];
  }
}

function runner(root: string, dir: string, base: string, q: { does: 'plan'; targets: Record<string, At> } | { does: 'deploy'; target: At; planHash?: string; prune?: boolean; secrets?: boolean | 'pretend' }): Promise<Ran> {
  const client = clientOf(root, dir);
  if (!client) return Promise.reject(new Error(`${PACKAGE} is not installed here, and it is what reads these files for XCiteDB. Run npm install in this checkout first.`));
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of deployEnv(dir, base)) env[k] = v ?? NO_VALUE;
  return new Promise((done, fail) => {
    const p = execFile(process.execPath, ['-e', RUNNER], { cwd: dir, env, timeout: 180_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      try {
        done(JSON.parse(stdout) as Ran);
      } catch {
        fail(new Error(stderr.trim().split('\n').slice(-4).join('\n').slice(0, 1500) || err?.message || 'The files could not be read.'));
      }
    });
    // The keys go in here, where other users of the computer do not see them.
    p.stdin!.on('error', () => undefined);
    p.stdin!.end(JSON.stringify({ ...q, client, root: base }));
  });
}

/** The area and name that a plan means. */
function idOf(x: Json): string | undefined {
  const domain = str(x.domain).replace(/^function_source$/, 'function');
  const target = str(x.target);
  const name = str(x.id) || target.slice(target.indexOf('/') + 1);
  if (domain.startsWith('settings.')) return `setting/${domain.slice(9)}`;
  if (SECURITY.includes(domain)) return `security/${domain}`;
  if (domain === 'secret') return `secret/${name}`;
  const a = AREAS.find((y) => y.domain === domain);
  return a && `${a.area}/${name}`;
}
const own = (x: Json): boolean => !x.managed_by && !(x.domain === 'policy' && BUILT_IN.test(str(x.id)));
const noteOf = (x: Json): string | undefined => {
  const said = list(x.warnings).map((w) => [str(w.reason) || str(w.message), str(w.fix)].filter(Boolean).join(' '));
  if (str(x.verdict) === 'YELLOW') said.unshift(str(x.remediation) || str(x.code));
  return said.filter(Boolean).join('\n') || undefined;
};

/** How everything a plan speaks of stands. */
function standsOf(plan: Json): Map<string, CpStand> {
  const out = new Map<string, CpStand>();
  const rank = ['same', 'changed', 'theirs', 'new', 'gone', 'only', 'blocked'];
  const put = (x: Json, s: CpStand) => {
    const id = idOf(x);
    if (!id) return;
    const had = out.get(id);
    // A function and its code come as two: what is worse, or more telling, stands for both.
    if (!had || rank.indexOf(s.is) > rank.indexOf(had.is)) out.set(id, { ...s, note: s.note ?? had?.note });
    else if (s.note && !had.note) had.note = s.note;
  };
  for (const x of list(plan.converged)) put(x, { is: 'same', note: noteOf(x) });
  for (const x of list(plan.applied)) {
    const op = str(x.op);
    put(x, { is: op === 'noop' ? 'same' : /install|create/.test(op) ? 'new' : op === 'drift_revert' || x.kind === 'drift_revert' ? 'theirs' : /prune|delete|remove/.test(op) ? 'gone' : 'changed', note: noteOf(x) });
  }
  for (const x of list(plan.foreign)) if (own(x)) put(x, { is: 'only' });
  for (const x of list(plan.surfaced_red)) {
    if (/prune|delete|remove/.test(`${str(x.op)} ${str(x.kind)}`)) put(x, { is: 'gone' });
    else put(x, { is: 'blocked', why: str(x.code).replace(/_/g, ' ') || undefined, fix: str(x.remediation) || undefined });
  }
  return out;
}

const HAS: Partial<Record<CpArea, string>> = { function: 'functions', helper: 'helpers', agent: 'agents', plugin: 'plugins', policy: 'policies', trigger: 'triggers', profile: 'profiles', setting: 'settings', index: 'secondary_indexes', child: 'child_project_templates', key: 'api_keys' };

/** The project's own way of deploying: a script that says so and has to do with XCiteDB. */
function scriptOf(dir: string): string | undefined {
  let scripts: Json;
  try {
    scripts = obj(obj(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))).scripts);
  } catch {
    return undefined;
  }
  const about = (cmd: string): boolean =>
    /xcitedb/i.test(cmd) ||
    cmd.split(/\s+/).some((w) => {
      const f = join(dir, w);
      return /\.(m?[jt]s|cjs|sh)$/.test(w) && existsSync(f) && /xcitedb/i.test(readFileSync(f, 'utf8'));
    });
  const names = Object.keys(scripts).filter((n) => /deploy/i.test(n) && !/plan|dry|check|key/i.test(n) && about(`${n} ${str(scripts[n])}`));
  const name = names.sort((a, b) => Number(/xcitedb/.test(b)) - Number(/xcitedb/.test(a)))[0];
  const pm = existsSync(join(dir, 'pnpm-lock.yaml')) ? 'pnpm run' : existsSync(join(dir, 'yarn.lock')) ? 'yarn run' : existsSync(join(dir, 'bun.lock')) || existsSync(join(dir, 'bun.lockb')) ? 'bun run' : 'npm run';
  return name && `${pm} ${name}`;
}

const targetsOf = (root: string, dir: string): Partial<Record<BackendWhere, At>> => ({
  ...(boxOf(dir) ? { sandbox: at(root, dir, 'sandbox') } : {}),
  ...(liveFor(root, dir) ? { live: at(root, dir, 'live') } : {}),
});

const comparing = new Map<string, Promise<CpView>>();
/** The control plane, and how each server stands against it. Several that ask at once share the answer. */
export function compare(root: string, dir: string): Promise<CpView> {
  let going = comparing.get(dir);
  if (!going) {
    going = compareNow(root, dir).finally(() => comparing.delete(dir));
    comparing.set(dir, going);
  }
  return going;
}
async function compareNow(root: string, dir: string): Promise<CpView> {
  const base = bundleOf(dir);
  const parts = partsOf(dir, base);
  const targets = targetsOf(root, dir);
  const view: CpView = { base: base && relative(dir, base), items: parts.map((p) => p.item), script: scriptOf(dir) };
  // Those there is no file for yet, so that they are found by whoever looks for them.
  for (const [area, says] of [['security', SECURITY_SAYS], ['setting', SETTINGS]] as const)
    for (const [name, what] of Object.entries(says)) if (!parts.some((p) => p.item.id === `${area}/${name}`)) view.items.push({ id: `${area}/${name}`, area, name, says: what });
  const byId = new Map(view.items.map((i) => [i.id, i]));
  const wheres = Object.keys(targets) as BackendWhere[];
  let ran: Ran = {};
  if (wheres.length && base) {
    const broken = view.items.filter((i) => i.problem);
    if (broken.length) view.problem = `Nothing can be compared or deployed until this is put right: ${broken.map((i) => i.problem).join(' ')}`;
    else
      await runner(root, dir, base, { does: 'plan', targets: targets as Record<string, At> }).then(
        (r) => {
          ran = r;
          view.problem = r.error;
        },
        (err: Error) => (view.problem = err.message),
      );
  }
  const client = clientOf(root, dir);
  await Promise.all(
    wheres.map(async (where) => {
      const t: CpTarget = (view[where] = {});
      const a = targets[where]!;
      const plan = ran.plans?.[where];
      // Without files to plan from, or when they do not read, what is on the server can still be shown.
      const stands = plan ? standsOf(plan.body) : new Map<string, CpStand>();
      if (plan && !Array.isArray(plan.body.applied)) {
        t.error = str(plan.body.detail) || str(plan.body.message) || `XCiteDB answered with an error (${plan.status}).`;
        return;
      }
      t.planHash = str(plan?.body.plan_hash) || undefined;
      if (!plan) {
        if (view.problem) return;
        try {
          for (const id of (await exported(a)).keys()) if (!/^(setting|security)\//.test(id)) stands.set(id, { is: 'only' });
        } catch (err) {
          t.error = err instanceof Error ? err.message : String(err);
        }
      }
      // A function that uses helpers can be called changed on the server when only XCiteDB's own notes
      // on it are. A warning that never goes away is soon not read, so those are looked into.
      const doubt = [...stands].filter(([id, s]) => s.is === 'theirs' && id.startsWith('function/'));
      if (doubt.length) {
        const has = await exported(a).catch(() => undefined);
        await Promise.all(
          doubt.map(async ([id, s]) => {
            const mine = parts.find((p) => p.item.id === id);
            const there = has?.get(id)?.get('main');
            if (!mine?.body || !there || JSON.stringify(likeFile(obj(there), mine.body, FILLED.function)) !== JSON.stringify(mine.body)) return;
            if (mine.files[1] && (await codeHash(a, mine.item.name)) !== sha(readFileSync(mine.files[1]))) return;
            s.is = 'same';
          }),
        );
      }
      const status = plan && (await ask(a, 'GET', '/admin/migrate/status').catch(() => undefined));
      for (const [k, e] of Object.entries(obj(status?.elements))) {
        const when = Number(obj(e).last_applied) * 1000 || undefined;
        if (when) t.at = Math.max(t.at ?? 0, when);
        const s = stands.get(idOf({ domain: obj(e).domain, target: k }) ?? '');
        if (s && when) s.at = Math.max(s.at ?? 0, when);
      }
      for (const [id, s] of stands) {
        let i = byId.get(id);
        if (!i) {
          const [area, name] = [id.slice(0, id.indexOf('/')) as CpArea, id.slice(id.indexOf('/') + 1)];
          i = { id, area, name, says: describe(area, name, {}) };
          if (area === 'policy' || area === 'trigger') i.says = undefined;
          byId.set(id, i);
          view.items.push(i);
        }
        i[where] = s;
      }
      if (!plan) return;
      for (const { item: i, body } of parts) {
        if (i[where]) continue;
        const sent = ran.has?.[HAS[i.area] ?? ''] ?? [];
        const inIt = i.area === 'security' ? !!ran.has?.[i.name] : i.area === 'binding' ? !!ran.has?.plugin_bindings?.includes(str(body?.interface_id)) : sent.includes(i.name);
        i[where] = inIt
          ? { is: 'unused', why: i.id === 'setting/email' ? 'XCiteDB does not read mail settings from email.json.' : 'XCiteDB does nothing with this file.', fix: i.id === 'setting/email' ? 'Rename the file to email_provider.json.' : undefined }
          : { is: 'unused', why: `The installed ${PACKAGE}${client ? ` (${versionOf(client)})` : ''} does not deploy this.`, fix: `Update it: npm install ${PACKAGE}@latest` };
      }
    }),
  );
  return view;
}

// ---------- what a server has ----------

/** A server's control plane by element: what each of its files holds. */
async function exported(a: At): Promise<Map<string, Map<string, unknown>>> {
  const out = new Map<string, Map<string, unknown>>();
  const files = obj((await ask(a, 'GET', '/admin/migrate/export')).files);
  for (const [path, body] of Object.entries(files)) {
    const m = /^control-plane\/([^/]+)(?:\/(.+))?$/.exec(path);
    if (!m) continue;
    const single = m[1].replace(/\.json$/, '');
    let id: string | undefined;
    let file = 'main';
    if (!m[2]) id = SECURITY.includes(single) ? `security/${single}` : undefined;
    else {
      const ar = AREAS.find((x) => x.dir === m[1]);
      const [head, ...rest] = m[2].split('/');
      const name = head.replace(/\.json$/, '');
      if (ar) id = `${ar.area}/${ar.area === 'binding' ? `${str(obj(body).interface_id)}.${str(obj(body).binding_name)}` : name}`;
      if (ar?.area === 'policy' && BUILT_IN.test(name)) continue;
      if (rest.length && !/^manifest\.json$/.test(rest.join('/'))) file = rest.join('/');
    }
    if (!id) continue;
    if (!out.has(id)) out.set(id, new Map());
    out.get(id)!.set(file, body);
  }
  return out;
}

const empty = (v: unknown): boolean => v === null || v === undefined || v === '' || (typeof v === 'object' && Object.values(v as object).every(empty));
/** Filled in by XCiteDB, and of no meaning beside a file that does not name it. */
const FILLED: Partial<Record<CpArea, string[]>> = { function: ['name', 'version', 'wasm_size', 'imports', 'linked_helpers', 'entrypoint', 'wasm_b64'], agent: ['name'], policy: ['policy_id', 'enabled'], setting: ['max_age'] };
/** What XCiteDB takes for what a file leaves out. */
const USUAL: Json = { invoke_visibility: 'public', fuel: 100_000_000, wall_ms: 30_000, mem_mb: 0, stream_wall_ms: 0, developer_bypass: true };
/** What the server has, in the order of the file and without what it filled in, so that only what differs shows. */
function likeFile(server: Json, file: Json, skip: string[] = []): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(file)) {
    if (skip.includes(k)) out[k] = v;
    else if (!(k in server)) {
      if (empty(v) || k === 'secrets') out[k] = v;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = likeFile(obj(server[k]), v as Json);
    else out[k] = empty(v) && empty(server[k]) ? v : server[k];
  }
  for (const [k, v] of Object.entries(server)) if (!(k in file) && !empty(v) && !skip.includes(k) && !(k in USUAL && USUAL[k] === v)) {
      const more = v && typeof v === 'object' && !Array.isArray(v) ? likeFile(v as Json, {}) : v;
      if (!empty(more)) out[k] = more;
    }
  return out;
}
const written = (v: unknown, yaml: boolean): string => (yaml ? stringify(v, { lineWidth: 0 }) : `${JSON.stringify(v, null, 2)}\n`);

/** Two texts, as git tells them apart. */
async function diffText(old: string, now: string): Promise<string> {
  if (old === now) return '';
  const d = mkdtempSync(join(tmpdir(), 'lightshell-diff-'));
  try {
    writeFileSync(join(d, 'a'), old, { mode: 0o600 });
    writeFileSync(join(d, 'b'), now, { mode: 0o600 });
    const r = await run(d, 'git', ['diff', '--no-index', '--no-color', '--no-ext-diff', 'a', 'b']);
    const from = r.said.indexOf('@@ ');
    return from < 0 ? '' : r.said.slice(from);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

let kept = '';
/** Where the code of what was deployed from here is kept, by what it hashes to: XCiteDB does not give it back. */
export function openSources(dataDir: string): void {
  kept = join(dataDir, 'xcitedb-code');
}
function keepCode(parts: Part[]): void {
  if (!kept) return;
  mkdirSync(kept, { recursive: true, mode: 0o700 });
  for (const p of parts) {
    const src = p.item.area === 'function' ? p.files[1] : p.item.area === 'helper' ? p.files[0] : undefined;
    if (!src) continue;
    const text = readFileSync(src);
    const f = join(kept, sha(text));
    if (!existsSync(f)) writeFileSync(f, text, { mode: 0o600 });
  }
}
/** Code by what it hashes to: from what was kept, or from the history of its file. */
async function codeBy(hash: string, file: string): Promise<string | undefined> {
  if (kept && /^[0-9a-f]{64}$/.test(hash) && existsSync(join(kept, hash))) return readFileSync(join(kept, hash), 'utf8');
  // Its folder may be gone with it.
  let d = dirname(file);
  while (!existsSync(d)) d = dirname(d);
  const log = await run(d, 'git', ['log', '--all', '-n', '300', '--format=', '--raw', '--no-abbrev', '--no-renames', '--', relative(d, file).split(sep).join('/')]);
  const blobs = [...new Set([...log.said.matchAll(/^:\d+ \d+ \w+ (\w+) /gm)].map((m) => m[1]))].filter((b) => !/^0+$/.test(b));
  for (const b of blobs) {
    const text = await new Promise<Buffer | undefined>((done) => execFile('git', ['cat-file', 'blob', b], { cwd: d, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out) => done(err ? undefined : out)));
    if (text && sha(text) === hash) return text.toString('utf8');
  }
  return undefined;
}

/** What the code of a function hashes to as it runs there. */
const codeHash = async (a: At, name: string): Promise<string> => str((await ask(a, 'GET', `/functions/${encodeURIComponent(name)}/versions`).catch((): Json => ({}))).active_source_sha256);

const partOf = (dir: string, id: string): Part | undefined => partsOf(dir).find((p) => p.item.id === id);
/** Where a file for an element would go. */
function placeFor(dir: string, id: string, ext = '.json'): string {
  const [area, name] = [id.slice(0, id.indexOf('/')), id.slice(id.indexOf('/') + 1)];
  if (!/^[\w.-]+$/.test(name) || name.startsWith('.')) throw new Error('That name cannot be a file.');
  const cp = join(bundleOf(dir) ?? join(dir, 'xcitedb'), 'control-plane');
  if (area === 'security') return join(cp, name + ext);
  const a = AREAS.find((x) => x.area === area);
  if (!a) throw new Error('There is no file for this.');
  return join(cp, a.dir, a.shape === 'folder' ? `${name}/manifest${ext}` : name + (a.shape === 'code' ? '.ts' : ext));
}

export async function part(root: string, dir: string, id: string): Promise<CpPart> {
  const p = partOf(dir, id);
  if (p) return { files: p.files.map((f) => ({ path: relative(dir, f), text: readFileSync(f, 'utf8'), hash: sha(readFileSync(f)) })) };
  const out: CpPart = { files: [], at: relative(dir, placeFor(dir, id)) };
  await Promise.all(
    (Object.entries(targetsOf(root, dir)) as [BackendWhere, At][]).map(async ([where, a]) => {
      out[where] = await exported(a).then(
        (e) => e.get(id)?.get('main'),
        () => undefined,
      );
    }),
  );
  return out;
}

/** What a server has of an element, as it would be in files. */
async function theirs(root: string, dir: string, id: string, where: BackendWhere): Promise<{ files: { file: string; had?: string; text: string }[]; note?: string }> {
  const a = at(root, dir, where);
  const p = partOf(dir, id);
  const area = id.slice(0, id.indexOf('/')) as CpArea;
  const name = id.slice(id.indexOf('/') + 1);
  const files: { file: string; had?: string; text: string }[] = [];
  let note: string | undefined;
  if (area === 'helper') return { files, note: 'XCiteDB does not give back the code of helpers, so what is there cannot be shown.' };
  if (area === 'key' || area === 'secret') return { files, note: 'XCiteDB does not give this back.' };
  const has = (await exported(a)).get(id);
  const main = p?.files[0] ?? placeFor(dir, id);
  if (has) {
    const y = isYaml(main);
    for (const [k, v] of has) {
      if (k === 'main') files.push({ file: main, had: p && written(p.body, y), text: written(likeFile(obj(v), p?.body ?? {}, FILLED[area]?.filter((x) => p || x !== 'enabled')), y) });
      else {
        const f = join(dirname(main), k);
        files.push({ file: f, had: existsSync(f) ? readFileSync(f, 'utf8') : undefined, text: typeof v === 'string' ? v : written(v, isYaml(k)) });
      }
    }
  }
  if (area === 'function' && has) {
    const src = p?.files[1] ?? join(dirname(main), 'src.ts');
    const hash = await codeHash(a, name);
    const mine = existsSync(src) ? readFileSync(src) : undefined;
    if (hash && (!mine || sha(mine) !== hash)) {
      const code = await codeBy(hash, src);
      if (code !== undefined) files.push({ file: src, had: mine?.toString('utf8'), text: code });
      else note = 'The code differs too. XCiteDB does not give code back, and what is deployed there was found neither in this repository’s history nor among what was deployed from here.';
    }
  }
  return { files, note };
}

export async function diff(root: string, dir: string, id: string, where: BackendWhere): Promise<CpDiff> {
  const got = await theirs(root, dir, id, where);
  const p = partOf(dir, id);
  const out: CpDiff = { files: [], note: got.note, take: got.files.some((f) => f.had !== f.text) };
  for (const f of got.files) {
    const d = await diffText(f.text, f.had ?? '');
    if (d) out.files.push({ name: relative(dir, f.file), diff: d });
  }
  // Not there at all: everything in the files is new to it.
  if (!got.files.length && !got.note && p)
    for (const f of p.files) out.files.push({ name: relative(dir, f), diff: await diffText('', readFileSync(f, 'utf8')) });
  if (!out.files.length && !out.note) out.note = 'What both hold is the same.';
  return out;
}

/** Brings what a server has into the files, changing no more of them than differs. */
export async function take(root: string, dir: string, id: string, where: BackendWhere): Promise<string[]> {
  const got = await theirs(root, dir, id, where);
  const p = partOf(dir, id);
  const done: string[] = [];
  for (const f of got.files) {
    if (f.had === f.text) continue;
    mkdirSync(dirname(f.file), { recursive: true });
    if (p?.body && f.file === p.files[0]) {
      const y = isYaml(f.file);
      const now = obj(readValue(f.text, y));
      let text = readFileSync(f.file, 'utf8');
      const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
      for (const k of new Set([...Object.keys(p.body), ...Object.keys(now)])) if (!same(p.body[k], now[k])) text = setValue(text, [k], now[k], y);
      writeFileSync(f.file, text);
    } else writeFileSync(f.file, f.text);
    done.push(relative(dir, f.file));
  }
  if (!done.length) throw new Error(got.note ?? 'There is nothing to bring: both hold the same.');
  return done;
}

/** Writes a file of the control plane, if it is still what was read, and if what it says can be read. */
export function savePart(dir: string, path: string, text: string, hash: string): void {
  const cp = join(bundleOf(dir) ?? join(dir, 'xcitedb'), 'control-plane');
  const file = resolve(dir, path);
  const inside = (f: string, d: string) => f.startsWith(d + sep);
  if (!inside(file, cp) || !/\.(json|ya?ml|md|txt|ts|js)$/.test(file)) throw new Error('That is not a file of the control plane.');
  // A link must not lead it elsewhere.
  let up = dirname(file);
  while (!existsSync(up)) up = dirname(up);
  if (existsSync(cp) && !`${realpathSync(up)}${sep}`.startsWith(realpathSync(cp) + sep)) throw new Error('That file is not in the control plane’s own folder.');
  const had = existsSync(file) ? sha(readFileSync(file)) : '';
  if (had !== hash) throw new Error(had ? 'The file was changed meanwhile, by an agent or in another tab. Look at it again before saving.' : 'The file is not there any more.');
  if (DOC.includes(extname(file))) {
    try {
      readValue(text, isYaml(file));
    } catch (err) {
      throw new Error(`Not saved, as it would not read: ${err instanceof Error ? err.message.split('\n')[0] : err}`);
    }
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(existsSync(file) ? realpathSync(file) : file, text);
}

// ---------- deploying ----------

/** What a plan or a deploy says it does, in words. */
function changesIn(dir: string, plan: Json): BackendChange[] {
  const parts = new Map(partsOf(dir).map((p) => [p.item.id, p.item]));
  const out: BackendChange[] = [];
  for (const [id, s] of standsOf({ applied: plan.applied })) {
    if (s.is === 'same') continue;
    const i = parts.get(id);
    out.push({ kind: id.slice(0, id.indexOf('/')) as CpArea, name: id.slice(id.indexOf('/') + 1), how: s.is === 'new' ? 'new' : s.is === 'gone' ? 'removed' : 'changed', says: i?.says, risky: (s.is !== 'gone' && i?.risky) || undefined, file: i?.file });
  }
  return out;
}

/** What a deploy did, and what XCiteDB would not take of it. */
export interface Deployed {
  changes: BackendChange[];
  refused: string[];
}
const deploying = new Map<string, Promise<Deployed>>();
/** Brings a checkout's files to its sandbox, or to live as it was looked at. */
export function deploy(root: string, dir: string, where: BackendWhere, o: { planHash?: string; prune?: boolean; secrets?: boolean } = {}): Promise<Deployed> {
  if (where === 'live' && !o.planHash) return Promise.reject(new Error('Look at what would change on live first.'));
  // Live is one for all checkouts.
  const key = where === 'live' ? `live ${root}` : dir;
  const going = deploying.get(key);
  if (going) return where === 'live' ? Promise.reject(new Error('A deploy to live is under way already.')) : going;
  const go = (async () => {
    const target = at(root, dir, where);
    const base = bundleOf(dir);
    if (!base) throw new Error('This checkout has no ./xcitedb folder with functions, rules or settings yet.');
    const parts = partsOf(dir, base);
    // XCiteDB gives a key it makes only once: it has to be written down, and not where git takes it in.
    if (parts.some((p) => p.item.area === 'key') && !(await excludeQuietly(base))) throw new Error(`XCiteDB may make keys, which are written to ${relative(dir, join(base, '.env.local'))}, and git would take that file in. Add .env.local to .gitignore first.`);
    const r = await runner(root, dir, base, { does: 'deploy', target, planHash: o.planHash, prune: o.prune, secrets: o.secrets });
    if (r.error || !r.done) throw new Error(r.error ?? 'XCiteDB did not answer.');
    writeKeys(base, r.done.body, where);
    const refused = list(r.done.body.surfaced_red)
      .filter((x) => !/prune/.test(`${str(x.op)} ${str(x.kind)}`))
      .map((x) => {
        const secret = /^plugin_secret_unresolved:(.+)$/.exec(str(x.code))?.[1];
        return `${idOf(x)?.replace('/', ' ') ?? str(x.target)}: ${secret ? `its secret ${secret} has no value there. Set it under Secrets, then deploy again.` : str(x.remediation) || str(x.code)}`;
      });
    const changes = changesIn(dir, r.done.body);
    // What fits is deployed even when something else is refused; what does not read stops it all.
    const partly = str(r.done.body.error) === 'apply_failed' && refused.length > 0;
    if (r.done.status === 0 || (r.done.status >= 400 && !partly)) {
      const why = refused;
      const said = str(r.done.body.detail) || str(r.done.body.message) || str(r.done.body.error).replace(/_/g, ' ') || `error ${r.done.status}`;
      const moved = /plan/.test(`${str(r.done.body.error)} ${str(r.done.body.reason)}`) && r.done.status === 409;
      throw new Error((moved ? 'Nothing was deployed: the files or the server changed since you looked. Look again.' : why.length ? `XCiteDB refused this:\n${why.join('\n')}` : `XCiteDB refused this: ${said}`).replaceAll(target.key, '…').slice(0, 2000));
    }
    keepCode(parts);
    return { changes, refused };
  })().finally(() => deploying.delete(key));
  deploying.set(key, go);
  return go;
}
/** The keys XCiteDB made. The sandbox's do not take the place of ones that are there: those may be live's. */
function writeKeys(base: string, body: Json, where: BackendWhere): void {
  const file = join(base, '.env.local');
  for (const k of list(obj(body.outputs).api_key)) {
    const [name, value] = [str(k.output_env_var), str(k.api_key)];
    if (!/^[A-Za-z_]\w*$/.test(name) || !/^[\w.-]+$/.test(value)) continue;
    const lines = existsSync(file) ? readFileSync(file, 'utf8').replace(/\n$/, '').split('\n') : [];
    const n = lines.findIndex((l) => new RegExp(`^\\s*${name}\\s*=`).test(l));
    if (n >= 0 && where === 'sandbox') continue;
    if (n >= 0) lines[n] = `${name}=${value}`;
    else lines.push(`${name}=${value}`);
    writeFileSync(file, `${lines.filter((l, i) => l || i).join('\n')}\n`, { mode: 0o600 });
  }
}

/** Brings the files to the checkout's sandbox, which then has what they have and no more. */
export const applyToBox = (root: string, dir: string): Promise<Deployed> => deploy(root, dir, 'sandbox', { prune: true, secrets: true });

/** What a deploy to live would do, as Publish lists it. */
export function livePlan(v: CpView): { changes: BackendChange[]; planHash?: string; error?: string } {
  const t = v.live;
  const changes = v.items
    .filter((i) => i.live && ['new', 'changed', 'theirs'].includes(i.live.is))
    .map((i): BackendChange => ({ kind: i.area, name: i.name, how: i.live!.is === 'new' ? 'new' : 'changed', says: i.live!.is === 'theirs' ? 'was changed on the server; what the files say takes its place' : i.says, risky: i.risky, file: i.file }));
  const red = v.items.filter((i) => i.live?.is === 'blocked');
  return { changes, planHash: changes.length ? t?.planHash : undefined, error: v.problem ?? t?.error ?? (red.length ? `XCiteDB would refuse ${red.map((i) => i.name).join(', ')}. The Backend tab says why.` : undefined) };
}

/** Brings the files into a test session. What XCiteDB would not take is answered, in words. */
export async function intoSession(root: string, dir: string, target: At, secrets: 'pretend' | 'real' | 'none'): Promise<string[]> {
  const base = bundleOf(dir);
  if (!base) throw new Error('This checkout has no ./xcitedb folder with functions, rules or settings yet.');
  const r = await runner(root, dir, base, { does: 'deploy', target, secrets: secrets === 'pretend' ? 'pretend' : secrets === 'real' });
  if (r.error || !r.done) throw new Error(r.error ?? 'XCiteDB did not answer.');
  // A session has no use for keys, and XCiteDB makes none in it.
  const refused = list(r.done.body.surfaced_red).filter((x) => x.domain !== 'api_key' && !/prune/.test(`${str(x.op)} ${str(x.kind)}`)).map((x) => `${idOf(x)?.replace('/', ' ') ?? str(x.target)}: ${str(x.remediation) || str(x.code)}`);
  if (r.done.status === 0 || (r.done.status >= 400 && !refused.length && str(r.done.body.error) !== 'apply_failed')) throw new Error(str(r.done.body.detail) || str(r.done.body.message) || `XCiteDB answered with an error (${r.done.status}).`);
  if (str(r.done.body.error) === 'manifest_invalid') throw new Error(`XCiteDB refuses the files, so nothing was run:\n${refused.join('\n')}`);
  return refused;
}

// ---------- versions of a function ----------

async function versionsAt(a: At, name: string): Promise<{ active: number; hashes: Map<number, string> }> {
  const r = await ask(a, 'GET', `/functions/${encodeURIComponent(name)}/versions`);
  const hashes = obj(r.source_sha256);
  return { active: Number(r.active_version) || 0, hashes: new Map((Array.isArray(r.versions) ? r.versions : []).map((n) => [Number(n), str(hashes[String(n)])])) };
}
const sourceOf = (dir: string, name: string): { file: string; there: boolean } => {
  const p = partOf(dir, `function/${name}`);
  return p?.files[1] ? { file: p.files[1], there: true } : { file: join(dirname(placeFor(dir, `function/${name}`)), 'src.ts'), there: false };
};

/** The versions a server keeps of a function's code, the newest first. */
export async function versions(root: string, dir: string, where: BackendWhere, name: string): Promise<BackendVersion[]> {
  const { active, hashes } = await versionsAt(at(root, dir, where), name);
  const src = sourceOf(dir, name);
  const mine = src.there ? sha(readFileSync(src.file)) : '';
  return [...hashes].sort((a, b) => b[0] - a[0]).map(([n, h]) => {
    const f = kept && /^[0-9a-f]{64}$/.test(h) ? join(kept, h) : '';
    return { n, active: n === active, mine: !!mine && h === mine, at: f && existsSync(f) ? Math.round(statSync(f).mtimeMs) : undefined };
  });
}

/** What going back to a version would change in the code that runs. */
export async function versionDiff(root: string, dir: string, where: BackendWhere, name: string, n: number): Promise<CpDiff> {
  const { active, hashes } = await versionsAt(at(root, dir, where), name);
  const { file: src, there } = sourceOf(dir, name);
  const mine = there ? readFileSync(src, 'utf8') : '';
  const [now, then] = await Promise.all([active, n].map((v) => (there && hashes.get(v) === sha(mine) ? mine : codeBy(hashes.get(v) ?? '', src))));
  if (now === undefined || then === undefined) return { files: [], take: false, note: `XCiteDB does not give code back, and that of version ${then === undefined ? n : active} was found neither in this repository’s history nor among what was deployed from here.` };
  const d = await diffText(now, then);
  return { files: d ? [{ name: relative(dir, src), diff: d }] : [], take: false, note: d ? undefined : 'Its code is the same as what runs now.' };
}

export async function goBack(root: string, dir: string, where: BackendWhere, name: string, n: number): Promise<void> {
  if (!Number.isInteger(n) || n < 1) throw new Error('That is not a version.');
  const a = at(root, dir, where);
  if (!(await versionsAt(a, name)).hashes.has(n)) throw new Error('XCiteDB does not keep that version any more.');
  await ask(a, 'POST', `/functions/${encodeURIComponent(name)}/activate?version=${n}`);
}

// ---------- answers for other services ----------

/** What of the files tests go by: the profiles, the hosts functions may reach, and the plugins. */
export function forTests(dir: string): { profiles: { name: string; body: Json }[]; hosts: string[]; plugins: string[] } {
  const parts = partsOf(dir);
  const of = (a: CpArea) => parts.filter((p) => p.item.area === a && p.body);
  const hosts = of('function').flatMap((p) => {
    const named = [p.body!.egress_allowlist, p.body!.outbound_hosts].flatMap((l) => (Array.isArray(l) ? l.map(String) : []));
    // XCiteDB finds the hosts in the code by itself, so they need not be named.
    const code = p.files[1] ? readFileSync(p.files[1], 'utf8') : '';
    return /xcite\.(fetch|callAsync)/.test(code) ? [...named, ...[...code.matchAll(/https:\/\/([a-z0-9][a-z0-9.-]+\.[a-z]{2,})/gi)].map((m) => m[1].toLowerCase())] : named;
  });
  return { profiles: of('profile').map((p) => ({ name: p.item.name, body: p.body! })), hosts: [...new Set(hosts)].sort(), plugins: of('plugin').filter((p) => p.body!.enabled !== false).map((p) => p.item.name) };
}
/** Whether live has a profile as the files have it. */
export async function profilesOn(a: At, mine: { name: string; body: Json }[]): Promise<Map<string, 'same' | 'other' | 'none'>> {
  const out = new Map<string, 'same' | 'other' | 'none'>();
  await Promise.all(
    mine.map(async (p) => {
      const there = await ask(a, 'GET', `/app/profiles/${encodeURIComponent(p.name)}`).catch((err: unknown) => {
        if (err instanceof Refused && err.status === 404) return undefined;
        throw err;
      });
      const plain = (v: Json) => JSON.stringify(likeFile(there!, v, ['name', 'created_at', 'updated_at', 'system']));
      out.set(p.name, !there ? 'none' : plain(p.body) === JSON.stringify(p.body) ? 'same' : 'other');
    }),
  );
  return out;
}
export async function putProfile(root: string, dir: string, name: string): Promise<void> {
  const p = forTests(dir).profiles.find((x) => x.name === name);
  if (!p) throw new Error('There is no such profile in the files.');
  await ask(at(root, dir, 'live'), 'PUT', `/app/profiles/${encodeURIComponent(name)}`, p.body);
}

// ---------- secrets ----------

const NAME = (s: unknown): string => (typeof s === 'string' ? s : str(obj(s).name));

/** The secrets this control plane knows of, and where each is set. */
export async function secrets(root: string, dir: string): Promise<CpSecret[]> {
  const base = bundleOf(dir);
  const parts = partsOf(dir, base);
  const env = base ? deployEnv(dir, base) : new Map<string, string | undefined>();
  const shared = base ? sharedOf(base) : [];
  const out = new Map<string, CpSecret>();
  const add = (s: CpSecret) => out.set(s.id, { ...out.get(s.id), ...s, have: s.from ? !!env.get(s.from) : undefined });
  for (const p of parts) {
    const names = Array.isArray(p.body?.secrets) ? p.body!.secrets : [];
    for (const s of names) {
      const n = NAME(s);
      const from = /^deploy-env:(\w+)$/.exec(str(obj(s).from))?.[1];
      if (n && p.item.area === 'function') add({ id: `function:${p.item.name}:${n}`, label: n, used: `the function ${p.item.name}`, from });
      if (n && p.item.area === 'plugin') add({ id: `plugin.${p.item.name}.${n}`, label: n, used: `the plugin ${p.item.name}`, from });
    }
  }
  for (const s of shared) add({ id: s.name, label: s.name, used: 'named in shared-secrets', from: s.from });
  await Promise.all(
    (Object.entries(targetsOf(root, dir)) as [BackendWhere, At][]).map(async ([where, a]) => {
      const known = list((await ask(a, 'GET', '/app/secrets').catch((): Json => ({}))).secrets);
      for (const k of known) {
        const id = str(k.name);
        const had = out.get(id);
        out.set(id, { ...(had ?? { id, used: str(k.used_by) }), label: str(k.label) || id, used: str(k.used_by) || had?.used || '', [where]: k.set === true });
      }
      // A plugin's secret is listed once it is set.
      if (known.length) for (const x of out.values()) if (x.id.startsWith('plugin.')) x[where] ??= false;
      await Promise.all(
        parts.map(async (p) => {
          const mine = [...out.values()].filter((x) => x.id.startsWith(`function:${p.item.name}:`));
          if (p.item.area !== 'function' || !mine.length) return;
          const r = await ask(a, 'GET', `/functions/${encodeURIComponent(p.item.name)}/secrets`).catch(() => undefined);
          const rows = Array.isArray(r?.secrets) ? r.secrets : [];
          for (const x of mine) {
            const row = rows.map(obj).find((y) => str(y.name) === x.label || str(y.key) === x.label);
            if (r) x[where] = row?.set === true;
          }
        }),
      );
    }),
  );
  return [...out.values()];
}

export async function setSecret(root: string, dir: string, where: BackendWhere, id: string, value: string | null): Promise<void> {
  const a = at(root, dir, where);
  const fn = /^function:([^:]+):(.+)$/.exec(id);
  if (value !== null && !value) throw new Error('A secret cannot be empty.');
  try {
    if (fn) await (value === null ? ask(a, 'DELETE', `/functions/${encodeURIComponent(fn[1])}/secrets/${encodeURIComponent(fn[2])}`) : ask(a, 'PUT', `/functions/${encodeURIComponent(fn[1])}/secrets`, { [fn[2]]: value }));
    else await (value === null ? ask(a, 'DELETE', `/app/secrets/${encodeURIComponent(id)}`) : ask(a, 'PUT', `/app/secrets/${encodeURIComponent(id)}`, { value }));
  } catch (err) {
    if (err instanceof Refused && err.status === 404) throw new Error('What this secret is for is not deployed there yet. Deploy first.');
    throw err;
  }
}
