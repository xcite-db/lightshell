// Publishing a project: its functions and rules go to live XCiteDB, its site to a host.
//
// The order matters. The tests and the build come first, as they change nothing; then the backend,
// which the old site goes on working with in most cases; then the site; then a look at the result.
// The host gets the public key of the live backend and never the one that can change it.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, cpSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { checkAccess, liveErrors } from './backend.js';
import { compare, deploy, hasBundle, livePlan } from './controlplane.js';
import { gitSummary } from './git.js';
import type { PublishLook, PublishRecord, PublishRun } from './protocol.js';
import { ask, boxOf } from './xcitebox.js';
import { hasCalls, runCalls } from './xcitetests.js';
import { hasKeys, liveFor, run as runQuiet, secretsOf, siteEnv } from './xcitedb.js';

const TAIL = 4000;
const plainText = (s: string): string => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[^\n]*\r(?!\n)/g, '');
const why = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface Ran {
  code?: number;
  out: string;
  all: string;
}
/** Runs a program in a folder. What it prints is passed on as it comes. */
function exec(cwd: string, file: string, args: string[], opts: { env?: Record<string, string>; shell?: boolean; minutes?: number; said?: (all: string) => void } = {}): Promise<Ran> {
  // With this set to production, npm would leave out what builds the site.
  const { NODE_ENV: _, ...env } = process.env;
  return new Promise((done) => {
    let out = '';
    let all = '';
    const child = spawn(file, args, { cwd, env: { ...env, CI: '1', NO_COLOR: '1', ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: opts.shell ?? process.platform === 'win32' });
    const timer = setTimeout(() => child.kill(), (opts.minutes ?? 15) * 60_000);
    const take = (d: Buffer, main: boolean) => {
      const t = d.toString();
      if (main) out = (out + t).slice(-1_000_000);
      all = (all + t).slice(-200_000);
      opts.said?.(plainText(all).slice(-TAIL));
    };
    child.stdout.on('data', (d: Buffer) => take(d, true));
    child.stderr.on('data', (d: Buffer) => take(d, false));
    child.on('error', () => (clearTimeout(timer), done({ out, all })));
    child.on('close', (code) => (clearTimeout(timer), done({ code: code ?? 1, out: plainText(out), all: plainText(all) })));
  });
}

// ---------- hosts ----------

/** Somewhere a site can be put. */
interface Host {
  name: string;
  /** Who is signed in, or what has to be done first. */
  account(dir: string): Promise<{ who: string } | { why: string; command?: string }>;
  /** The project the folder belongs to there. */
  linked(dir: string): string | undefined;
  /** Makes one of that name; refuses when there is one already. */
  link(dir: string, name: string): Promise<void>;
  deploy(dir: string, env: Record<string, string>, said: (all: string) => void): Promise<{ url: string; deployment: string }>;
  rollback(dir: string, deployment: string): Promise<void>;
  /** Shows a deployment to visitors, which after going back does not happen by itself. */
  promote(dir: string, deployment: string): Promise<void>;
}

const VERCEL = process.env.LIGHTSHELL_VERCEL || 'vercel';
const LINK = join('.vercel', 'project.json');
const last = (r: Ran, n = 8): string => r.all.trim().split('\n').slice(-n).join('\n').slice(-1500);

const vercel: Host = {
  name: 'Vercel',
  async account(dir) {
    const r = await exec(dir, VERCEL, ['whoami'], { minutes: 1 });
    if (r.code === undefined || r.code === 127) return { why: 'Vercel’s command line is not installed on this computer.', command: 'npm install -g vercel' };
    const who = r.out.trim().split('\n').at(-1)?.trim();
    if (r.code !== 0 || !who) return /could not|network|ENOTFOUND|fetch failed/i.test(r.all) ? { why: `Vercel could not be reached: ${last(r, 2)}` } : { why: 'You are not signed in to Vercel on this computer.', command: 'vercel login' };
    return { who };
  },
  linked(dir) {
    try {
      const v = JSON.parse(readFileSync(join(dir, LINK), 'utf8')) as { projectName?: string; projectId?: string };
      return v.projectId ? v.projectName || basename(dir) : undefined;
    } catch {
      return undefined;
    }
  },
  async link(dir, name) {
    // Deploying to a project that is there would take the place of whatever it shows.
    const have = await exec(dir, VERCEL, ['project', 'inspect', name], { minutes: 2 });
    if (have.code === 0) throw new Error(`You have a project called ${name} on Vercel already. Pick another name, or run “vercel link” in a shell tab if it is this one.`);
    // Linking also writes the host's variables over .env.local, so it is done beside the project, with what the host needs to see which kind of site it is.
    const beside = mkdtempSync(join(tmpdir(), 'lightshell-link-'));
    const at = join(beside, name);
    try {
      mkdirSync(at);
      for (const f of readdirSync(dir)) if (/^(package\.json|index\.html|vercel\.json|[\w.-]+\.config\.(js|cjs|mjs|ts|mts|json))$/.test(f)) copyFileSync(join(dir, f), join(at, f));
      const r = await exec(at, VERCEL, ['link', '--yes', '--project', name], { minutes: 3 });
      if (r.code !== 0 || !existsSync(join(at, LINK))) throw new Error(`Vercel did not make the project: ${last(r)}`);
      mkdirSync(join(dir, '.vercel'), { recursive: true });
      cpSync(join(at, LINK), join(dir, LINK));
    } finally {
      rmSync(beside, { recursive: true, force: true });
    }
  },
  async deploy(dir, env, said) {
    const vars = Object.entries(env).flatMap(([k, v]) => ['--build-env', `${k}=${v}`, '--env', `${k}=${v}`]);
    const r = await exec(dir, VERCEL, ['deploy', '--prod', '--yes', ...vars], { minutes: 30, said });
    if (r.code !== 0) throw new Error(`Vercel did not take the site:\n${last(r, 15)}`);
    const deployment = /https?:\/\/[^\s"]+/.exec(r.out)?.[0] ?? /https:\/\/[\w.-]+\.vercel\.app/.exec(r.all)?.[0];
    if (!deployment) throw new Error(`Vercel did not say where the site is:\n${last(r)}`);
    // Each deployment has an address of its own; people want the one that stays.
    const i = await exec(dir, VERCEL, ['inspect', deployment], { minutes: 2 });
    const part = i.all.slice(Math.max(0, i.all.search(/^\s*Aliases/m)));
    const names = [...new Set((/^\s*Aliases/m.test(i.all) ? part : '').match(/https?:\/\/[\w.:-]+/g) ?? [])].filter((u) => u !== deployment);
    const own = names.filter((u) => !u.endsWith('.vercel.app'));
    return { url: (own.length ? own : names).sort((a, b) => a.length - b.length)[0] ?? deployment, deployment };
  },
  async rollback(dir, deployment) {
    const r = await exec(dir, VERCEL, ['rollback', deployment, '--yes'], { minutes: 10 });
    if (r.code !== 0) throw new Error(`Vercel could not go back: ${last(r)}`);
  },
  async promote(dir, deployment) {
    const r = await exec(dir, VERCEL, ['promote', deployment, '--yes'], { minutes: 10 });
    if (r.code !== 0 && !/already|current production/i.test(r.all)) throw new Error(`The site was uploaded, but Vercel still shows the earlier version: ${last(r)}`);
  },
};
const host: Host = vercel;

// ---------- what was published ----------

let file = '';
let kept: Record<string, PublishRecord[]> = {};
export function openPublished(dataDir: string): void {
  file = join(dataDir, 'published.json');
  try {
    if (existsSync(file)) kept = JSON.parse(readFileSync(file, 'utf8')) as typeof kept;
  } catch {
    /* only the undo of older ones is lost */
  }
}
function keep(root: string, records: PublishRecord[]): void {
  kept[root] = records.slice(-20);
  if (file) writeFileSync(file, JSON.stringify(kept, null, 1), { mode: 0o600 });
}
export const publishedOf = (root: string): PublishRecord | undefined => kept[resolve(root)]?.at(-1);

// ---------- the site ----------

interface Pack {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}
function pack(dir: string): Pack | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Pack;
  } catch {
    return undefined;
  }
}
const FRAMEWORKS = /^(vite|next|astro|nuxt|@sveltejs\/kit|@remix-run\/.*|@react-router\/dev|react-scripts|@angular\/core|gatsby|@vue\/cli-service|parcel|@11ty\/eleventy|@docusaurus\/core|solid-start|@builder\.io\/qwik)$/;
const builds = (p: Pack | undefined): boolean => !!p?.scripts?.build && Object.keys({ ...p.dependencies, ...p.devDependencies }).some((d) => FRAMEWORKS.test(d));
/** Whether there is a site here to publish. */
export const isSite = (dir: string): boolean => builds(pack(dir)) || existsSync(join(dir, 'index.html'));

const siteName = (v: string): string => v.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'app';

/** Looks for keys in what was built: everybody who opens the site gets those files. */
export function leaks(dir: string, secrets: string[]): string | undefined {
  let left = 5000;
  const search = (at: string): string | undefined => {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      const f = join(at, e.name);
      if (e.isDirectory()) {
        const found = search(f);
        if (found) return found;
      } else if (/\.(js|mjs|html|css|json|map|txt|xml|svg)$/.test(e.name) && left-- > 0 && statSync(f).size < 20_000_000) {
        const t = readFileSync(f, 'utf8');
        if (/\bsk_(live|test)_\w{8,}/.test(t) || secrets.some((s) => t.includes(s))) return f;
      }
    }
    return undefined;
  };
  return search(dir);
}

/** What the published app's files on the host must not show, for a site without a build: there, every file is served. */
const NOT_SERVED = ['xcitedb', '.lightshell', 'CLAUDE.md', 'AGENTS.md', 'node_modules'];

// ---------- publishing ----------

const runs = new Map<string, PublishRun>();
export const publishRun = (root: string): PublishRun | null => runs.get(resolve(root)) ?? null;

export async function look(root: string, dir: string, test: string | undefined): Promise<PublishLook> {
  root = resolve(root);
  const before = kept[root] ?? [];
  const lastOne = before.at(-1);
  const live = liveFor(root, dir);
  const [account, git, backend, check] = await Promise.all([
    host.account(dir),
    gitSummary(dir).catch(() => undefined),
    (async (): Promise<PublishLook['backend']> => {
      if (!hasBundle(dir)) return hasKeys(root) && !live ? { changes: [], error: 'lightshell does not have the live key of this project. Open the Backend tab first.' } : undefined;
      if (!live) return hasKeys(root) ? { changes: [], error: 'lightshell does not have the live key of this project. Open the Backend tab first.' } : undefined;
      try {
        return livePlan(await compare(root, dir));
      } catch (err) {
        return { changes: [], error: why(err) };
      }
    })(),
    boxOf(dir) ? checkAccess(dir).catch(() => undefined) : undefined,
  ]);
  const count = lastOne?.commit ? await runQuiet(dir, 'git', ['rev-list', '--count', `${lastOne.commit}..HEAD`]) : undefined;
  return {
    host: host.name,
    ...('who' in account ? { account: account.who } : { blocked: account }),
    name: host.linked(dir) ?? host.linked(root) ?? siteName(pack(dir)?.name ?? basename(root)),
    linked: !!(host.linked(dir) ?? host.linked(root)),
    dirty: git?.files.length ?? 0,
    branch: git?.branch || undefined,
    commits: count?.code === 0 ? Number(count.said.trim()) || 0 : undefined,
    backend,
    check,
    test,
    last: lastOne,
    undo: before.length > 1 || undefined,
  };
}

/** Starts publishing; how it goes is asked of publishRun. */
export function publish(root: string, dir: string, o: { name: string; planHash?: string; test?: string }): PublishRun {
  root = resolve(root);
  const going = runs.get(root);
  if (going?.state === 'going') throw new Error('This project is being published already.');
  const live = liveFor(root, dir);
  if (hasKeys(root) && !live) throw new Error('lightshell does not have the live key of this project. Open the Backend tab first.');
  const p = pack(dir);
  const built = builds(p);
  const name = siteName(o.name);
  // Next keeps what it builds where a running "next dev" works, so it is built by the host alone.
  const next = !!{ ...p?.dependencies, ...p?.devDependencies }.next;
  const run: PublishRun = { since: Date.now(), state: 'going', tail: '', steps: [] };
  const todo: { id: string; label: string; skip?: string; go: (said: (t: string) => void) => Promise<string | undefined> }[] = [];
  let at: { url: string; deployment: string } | undefined;
  let held = publishedOf(root)?.held;
  const env = siteEnv(dir);

  if (o.test)
    todo.push({
      id: 'test',
      label: 'Run the tests',
      go: async (said) => {
        const r = await exec(dir, o.test!, [], { shell: true, said });
        if (r.code !== 0) throw new Error('The tests fail, so nothing was published.');
        return undefined;
      },
    });
  if (live && hasCalls(dir))
    todo.push({
      id: 'calls',
      label: 'Run the calls kept as tests',
      go: async (said) => {
        const r = await runCalls(root, dir, { done: (n, of) => said(`${n} of ${of}`) });
        const bad = r.filter((x) => !x.ok);
        if (bad.length) throw new Error(`${bad.length} of the calls kept as tests ${bad.length === 1 ? 'does' : 'do'} not give what is expected, so nothing was published:\n${bad.slice(0, 5).map((x) => `${x.id.replace('/', ': ')}. ${x.why}`).join('\n')}`);
        return `${r.length} worked`;
      },
    });
  if (built)
    todo.push({
      id: 'build',
      label: 'Build the site',
      skip: next ? `${host.name} builds it` : undefined,
      go: async (said) => {
        const pm = existsSync(join(dir, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(dir, 'yarn.lock')) ? 'yarn' : existsSync(join(dir, 'bun.lock')) ? 'bun' : 'npm';
        const r = await exec(dir, pm, ['run', 'build'], { env, said });
        if (r.code !== 0) throw new Error('The site could not be built, so nothing was published.');
        const secrets = [...secretsOf(root), ...secretsOf(dir), ...(live ? [live.deploy] : [])];
        for (const out of ['dist', 'build', 'out', '_site', 'public'].map((d) => join(dir, d))) {
          const f = existsSync(out) && statSync(out).isDirectory() ? leaks(out, secrets) : undefined;
          if (f) throw new Error(`A secret key would be in the site, where everybody can read it: ${f}. Nothing was published. The app may only use the public key.`);
        }
        return undefined;
      },
    });
  if (live && hasBundle(dir))
    todo.push({
      id: 'backend',
      label: 'Update the live backend',
      skip: o.planHash ? undefined : 'nothing to change',
      go: async () => {
        // Bound to what the user looked at: XCiteDB refuses if live, or the files, changed since.
        const got = await deploy(root, dir, 'live', { planHash: o.planHash });
        if (got.refused.length) throw new Error(`XCiteDB refused some of the backend, so the site was not published:\n${got.refused.join('\n')}`);
        const n = got.changes.length;
        return n ? `${n} change${n === 1 ? '' : 's'}` : 'nothing to change';
      },
    });
  todo.push({
    id: 'site',
    label: `Put the site on ${host.name}`,
    go: async (said) => {
      if (!host.linked(dir)) {
        // A worktree is the same site as the main folder.
        if (host.linked(root)) {
          mkdirSync(join(dir, '.vercel'), { recursive: true });
          cpSync(join(root, LINK), join(dir, LINK));
        } else {
          if (!name) throw new Error('Name the site.');
          await host.link(dir, name);
          if (dir !== root && !existsSync(join(root, LINK))) {
            mkdirSync(join(root, '.vercel'), { recursive: true });
            cpSync(join(dir, LINK), join(root, LINK));
          }
        }
        for (const d of new Set([dir, root])) await ignoreLink(d);
      }
      if (!built && !existsSync(join(dir, '.vercelignore'))) writeFileSync(join(dir, '.vercelignore'), `${NOT_SERVED.join('\n')}\n`);
      at = await host.deploy(dir, env, said);
      if (held) await host.promote(dir, at.deployment);
      held = undefined;
      return undefined;
    },
  });
  if (live)
    todo.push({
      id: 'allow',
      label: 'Let the site use the backend',
      go: async () => {
        await ask({ url: live.url, key: live.deploy }, 'PUT', '/project/settings/cors', { add_origins: [...new Set([at!.url, at!.deployment])].map((u) => new URL(u).origin) });
        return undefined;
      },
    });
  todo.push({
    id: 'check',
    label: 'Open it and look',
    go: async () => {
      const seen = await checkSite(at!.url, live);
      if (seen) throw new Error(seen);
      return undefined;
    },
  });

  run.steps = todo.map(({ id, label }) => ({ id, label, state: 'todo' }));
  runs.set(root, run);
  void (async () => {
    for (const [i, t] of todo.entries()) {
      const step = run.steps[i];
      if (t.skip) {
        step.state = 'skipped';
        step.note = t.skip;
        continue;
      }
      step.state = 'doing';
      run.tail = '';
      try {
        step.note = await t.go((tail) => (run.tail = tail));
        step.state = 'done';
      } catch (err) {
        step.state = 'failed';
        run.state = 'failed';
        run.error = why(err);
        // The site is up, even if something about it is not right.
        if (at) await record();
        return;
      }
      if (t.id === 'site') await record();
    }
    run.tail = '';
    run.state = 'done';
  })();
  async function record(): Promise<void> {
    if (!at || run.url) return;
    run.url = at.url;
    const head = await runQuiet(dir, 'git', ['rev-parse', 'HEAD']);
    keep(root, [...(kept[root] ?? []), { at: Date.now(), ...at, commit: head.code === 0 ? head.said.trim() : undefined, held }]);
  }
  return run;
}

/** Keeps the link to the host out of git, without a change to the project's files. */
async function ignoreLink(dir: string): Promise<void> {
  if ((await runQuiet(dir, 'git', ['check-ignore', '-q', LINK])).code !== 1) return;
  const f = (await runQuiet(dir, 'git', ['rev-parse', '--git-path', 'info/exclude'])).said.trim();
  const to = resolve(dir, f);
  try {
    writeFileSync(to, `${existsSync(to) ? readFileSync(to, 'utf8').replace(/\n*$/, '\n') : ''}.vercel\n`);
  } catch {
    /* git shows the folder as new: harmless, there is no secret in it */
  }
}

/** Opens the site as a stranger would. Answers what is wrong with it. */
async function checkSite(url: string, live?: { url: string; browser?: string }): Promise<string | undefined> {
  let res: Response | undefined;
  for (let i = 0; i < 5; i++) {
    res = await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
    if (res && res.status < 500 && res.status !== 404) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (!res) return `${url} does not answer.`;
  if (res.status === 401 || res.status === 403) return `${url} asks visitors to sign in to ${host.name}. Turn off “Deployment Protection” in the project's settings there.`;
  if (!res.ok) return `${url} answers with an error (${res.status}).`;
  if (!live?.browser) return undefined;
  const origin = new URL(url).origin;
  const api = await fetch(`${live.url}/api/v1/json-documents?identifier=/`, { headers: { Origin: origin, 'X-API-Key': live.browser }, signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
  if (!api) return 'The site is up, but its backend does not answer.';
  const allowed = api.headers.get('access-control-allow-origin');
  return allowed === '*' || allowed === origin ? undefined : 'The site is up, but the backend does not take requests from its address.';
}

/** Shows the site as it was before the last time. The backend stays as it is: data may depend on it. */
export async function undo(root: string): Promise<PublishRecord> {
  root = resolve(root);
  const all = kept[root] ?? [];
  const to = all.at(-2);
  if (!to) throw new Error('There is nothing earlier to go back to.');
  if (runs.get(root)?.state === 'going') throw new Error('This project is being published. Wait until that is over.');
  await host.rollback(root, to.deployment);
  keep(root, [...all.slice(0, -2), { ...to, held: true }]);
  return to;
}

export async function health(root: string): Promise<{ up: boolean; note: string; errors: { fn: string; text: string; at: number }[] }> {
  const it = publishedOf(root);
  if (!it) return { up: false, note: 'Not published yet.', errors: [] };
  const [bad, errors] = await Promise.all([checkSite(it.url), liveFor(root, root) ? liveErrors(root).catch(() => []) : []]);
  return { up: !bad, note: bad ?? (errors.length ? `${errors.length} failed call${errors.length === 1 ? '' : 's'} in the last day` : 'Working'), errors };
}
