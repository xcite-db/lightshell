// GitHub, through the `gh` command line tool on the server. lightshell keeps no GitHub
// password or token of its own: whoever `gh auth login` signed in is who acts.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

import { cannotStart } from './git.js';
import type { GhAccount, GhIssue, GhIssueDetail, GhLabel, GhLineComment, GhPull, GhPullDetail, GhRun, GhRunDetail, GhWorkflow } from './protocol.js';

const MINUTE = 60_000;
const GH = process.env.LIGHTSHELL_GH || 'gh';

const NOT_INSTALLED = 'The GitHub command line tool (gh) is not installed on the server. Get it from https://cli.github.com, then run `gh auth login` in a shell tab.';
const NOT_SIGNED_IN = 'gh is not signed in to GitHub on the server. Run `gh auth login` in a shell tab.';

function gh(cwd: string, args: string[], timeout = MINUTE): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      GH,
      args,
      {
        cwd,
        timeout,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', CLICOLOR: '0', GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        if ((err as { code?: unknown }).code === 'ENOENT') return reject(cannotStart(cwd, NOT_INSTALLED));
        if ((err as { killed?: boolean }).killed) return reject(new Error('GitHub took too long to answer.'));
        const said = `${stderr}\n${stdout}`;
        if (/gh auth login|not logged in|authentication required|HTTP 401/i.test(said)) return reject(new Error(NOT_SIGNED_IN));
        const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
        reject(Object.assign(new Error(lines.slice(0, 4).join('\n') || `gh ${args[0]} failed`), { said }));
      },
    );
  });
}

let account: { at: number; value: GhAccount } | undefined;

/** Whether gh is there, and who it is signed in as. */
export async function ghAccount(cwd: string, fresh = false): Promise<GhAccount> {
  if (!fresh && account && Date.now() - account.at < 30_000) return account.value;
  let value: GhAccount;
  try {
    // Older versions print this on stderr.
    const said = await new Promise<string>((resolve, reject) => {
      execFile(GH, ['auth', 'status'], { cwd: existsSync(cwd) ? cwd : undefined, timeout: 20_000, windowsHide: true, env: { ...process.env, NO_COLOR: '1' } }, (err, stdout, stderr) => {
        if (err && (err as { code?: unknown }).code === 'ENOENT') reject(err);
        else resolve(`${stdout}\n${stderr}`);
      });
    });
    const login = /Logged in to \S+ (?:account|as) (\S+)/.exec(said)?.[1];
    // Only some of these let the user make a repository; GitHub says which when one is made.
    const orgs = login
      ? await gh(cwd, ['api', '--method', 'GET', '--paginate', 'user/orgs', '--jq', '.[].login']).then(
          (out) => out.split(/\s+/).filter((o) => /^[\w.-]+$/.test(o)),
          () => [],
        )
      : [];
    value = { installed: true, login, ...(orgs.length ? { orgs } : {}) };
  } catch {
    value = { installed: false };
  }
  account = { at: Date.now(), value };
  return value;
}

const time = (s: unknown): number => (typeof s === 'string' ? Date.parse(s) || 0 : 0);
const login = (a: unknown): string => (a && typeof a === 'object' && typeof (a as { login?: unknown }).login === 'string' ? (a as { login: string }).login : '');

interface RawIssue {
  number: number;
  title: string;
  state: string;
  author?: unknown;
  labels?: { name: string; color?: string }[];
  assignees?: unknown[];
  createdAt?: string;
  updatedAt?: string;
  url: string;
  body?: string;
  comments?: { author?: unknown; body?: string; createdAt?: string }[];
}

function issueOf(r: RawIssue): GhIssue {
  return {
    number: r.number,
    title: r.title,
    open: String(r.state).toUpperCase() === 'OPEN',
    author: login(r.author),
    labels: (r.labels ?? []).map((l): GhLabel => ({ name: l.name, color: /^[0-9a-f]{6}$/i.test(l.color ?? '') ? l.color : undefined })),
    assignees: (r.assignees ?? []).map(login).filter(Boolean),
    created: time(r.createdAt),
    updated: time(r.updatedAt),
    url: r.url,
  };
}

const ISSUE_FIELDS = 'number,title,state,author,labels,assignees,createdAt,updatedAt,url';
const number = (n: unknown): string => {
  const v = Number(n);
  if (!Number.isInteger(v) || v <= 0) throw new Error('That is not an issue number.');
  return String(v);
};

export async function ghIssues(cwd: string, open: boolean, search?: string): Promise<GhIssue[]> {
  const args = ['issue', 'list', '--state', open ? 'open' : 'closed', '--limit', '80', '--json', ISSUE_FIELDS];
  if (search?.trim()) args.push('--search', search.trim().slice(0, 200));
  return (JSON.parse(await gh(cwd, args)) as RawIssue[]).map(issueOf);
}

export async function ghIssue(cwd: string, n: number): Promise<GhIssueDetail> {
  const r = JSON.parse(await gh(cwd, ['issue', 'view', number(n), '--json', `${ISSUE_FIELDS},body,comments`])) as RawIssue;
  return {
    ...issueOf(r),
    body: r.body ?? '',
    comments: (r.comments ?? []).map((c) => ({ author: login(c.author), body: c.body ?? '', created: time(c.createdAt) })),
  };
}

/** Returns the new issue's number. */
export async function ghIssueCreate(cwd: string, title: string, body: string): Promise<{ number: number; url: string }> {
  title = title.trim();
  if (!title) throw new Error('Give the issue a title.');
  const url = (await gh(cwd, ['issue', 'create', '--title', title, '--body', body])).trim().split('\n').pop() ?? '';
  return { number: Number(/\/issues\/(\d+)/.exec(url)?.[1] ?? 0), url };
}

export async function ghIssueComment(cwd: string, n: number, body: string): Promise<void> {
  if (!body.trim()) throw new Error('Write the comment first.');
  await gh(cwd, ['issue', 'comment', number(n), '--body', body]);
}

export async function ghIssueState(cwd: string, n: number, open: boolean): Promise<void> {
  await gh(cwd, ['issue', open ? 'reopen' : 'close', number(n)]);
}

interface RawPull {
  number: number;
  title: string;
  state: string;
  isDraft?: boolean;
  url: string;
  statusCheckRollup?: { status?: string; conclusion?: string; state?: string; name?: string; context?: string; workflowName?: string; detailsUrl?: string; targetUrl?: string }[];
  author?: unknown;
  headRefName?: string;
  baseRefName?: string;
  updatedAt?: string;
  createdAt?: string;
  labels?: { name: string; color?: string }[];
  body?: string;
  comments?: { author?: unknown; body?: string; createdAt?: string }[];
  reviews?: { author?: unknown; body?: string; state?: string; submittedAt?: string }[];
  mergeable?: string;
  reviewDecision?: string;
  latestReviews?: { author?: unknown; submittedAt?: string }[];
  additions?: number;
  deletions?: number;
  changedFiles?: number;
}

const label = (l: { name: string; color?: string }): GhLabel => ({ name: l.name, color: /^[0-9a-f]{6}$/i.test(l.color ?? '') ? l.color : undefined });

function pullOf(r: RawPull): GhPull {
  const pull: GhPull = { number: r.number, title: r.title, state: r.state === 'MERGED' ? 'merged' : r.state === 'CLOSED' ? 'closed' : 'open', draft: !!r.isDraft, url: r.url };
  if (r.author) pull.author = login(r.author);
  if (r.headRefName) pull.head = r.headRefName;
  if (r.baseRefName) pull.base = r.baseRefName;
  if (r.updatedAt) pull.updated = time(r.updatedAt);
  if (r.labels?.length) pull.labels = r.labels.map(label);
  if (r.reviewDecision) pull.decision = r.reviewDecision.toLowerCase();
  const reviewed = Math.max(0, ...(r.latestReviews ?? []).filter((v) => login(v.author) !== login(r.author)).map((v) => Date.parse(v.submittedAt ?? '') || 0));
  if (reviewed) pull.reviewed = reviewed;
  const of = checksOf(r).map((c) => c.state);
  if (of.length) pull.checks = of.includes('failing') ? 'failing' : of.includes('pending') ? 'pending' : 'passing';
  return pull;
}

function checksOf(r: RawPull): NonNullable<GhPullDetail['checkRuns']> {
  return (r.statusCheckRollup ?? []).map((c) => {
    // Check runs say status and conclusion; commit statuses say state.
    const s = (c.state ?? (c.status && c.status !== 'COMPLETED' ? 'PENDING' : c.conclusion) ?? '').toUpperCase();
    const url = c.detailsUrl ?? c.targetUrl;
    return {
      name: [c.workflowName, c.name ?? c.context].filter(Boolean).join(' / ') || 'check',
      state: ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(s) ? 'failing' : ['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS', ''].includes(s) ? 'pending' : 'passing',
      url: url && /^https?:\/\//.test(url) ? url : undefined,
      run: /\/actions\/runs\/(\d+)/.exec(url ?? '')?.[1],
    };
  });
}

const PULL_FIELDS = 'number,title,state,isDraft,url,statusCheckRollup,author,headRefName,baseRefName,updatedAt,labels,reviewDecision,latestReviews';

/** The pull request of the branch checked out in `cwd`, or null when it has none. */
export async function ghPull(cwd: string): Promise<GhPull | null> {
  try {
    return pullOf(JSON.parse(await gh(cwd, ['pr', 'view', '--json', PULL_FIELDS])) as RawPull);
  } catch (err) {
    if (/no pull requests found|could not determine current branch|not on any branch/i.test((err as { said?: string }).said ?? '')) return null;
    throw err;
  }
}

export async function ghPulls(cwd: string, open: boolean): Promise<GhPull[]> {
  // "closed" on GitHub's list includes the merged ones.
  return (JSON.parse(await gh(cwd, ['pr', 'list', '--state', open ? 'open' : 'closed', '--limit', '60', '--json', PULL_FIELDS])) as RawPull[]).map(pullOf);
}

export async function ghPullView(cwd: string, n: number): Promise<GhPullDetail> {
  const r = JSON.parse(
    await gh(cwd, ['pr', 'view', number(n), '--json', `${PULL_FIELDS},body,createdAt,comments,reviews,mergeable,additions,deletions,changedFiles`]),
  ) as RawPull;
  // Comments on lines of the changes are not part of that answer.
  let lineComments: GhLineComment[] = [];
  try {
    const raw = JSON.parse(await gh(cwd, ['api', `repos/{owner}/{repo}/pulls/${number(n)}/comments?per_page=100`])) as {
      user?: unknown;
      body?: string;
      path?: string;
      line?: number | null;
      original_line?: number | null;
      created_at?: string;
      diff_hunk?: string;
    }[];
    lineComments = raw.map((c) => ({
      author: login(c.user),
      body: c.body ?? '',
      path: c.path ?? '',
      line: c.line ?? c.original_line ?? undefined,
      created: time(c.created_at),
      hunk: c.diff_hunk ? c.diff_hunk.split('\n').slice(-6).join('\n') : undefined,
    }));
  } catch {
    /* the pull request is still worth showing without them */
  }
  return {
    ...pullOf(r),
    body: r.body ?? '',
    created: time(r.createdAt),
    comments: (r.comments ?? []).map((c) => ({ author: login(c.author), body: c.body ?? '', created: time(c.createdAt) })),
    // A review without words that only carries line comments says nothing by itself.
    reviews: (r.reviews ?? [])
      .filter((v) => v.body?.trim() || (v.state && v.state !== 'COMMENTED'))
      .map((v) => ({ author: login(v.author), state: String(v.state ?? '').toLowerCase(), body: v.body ?? '', created: time(v.submittedAt) })),
    lineComments,
    mergeable: r.mergeable === 'MERGEABLE' ? 'yes' : r.mergeable === 'CONFLICTING' ? 'no' : 'unknown',
    checkRuns: checksOf(r),
    additions: r.additions,
    deletions: r.deletions,
    files: r.changedFiles,
  };
}

export async function ghPullDiff(cwd: string, n: number): Promise<{ diff: string; clipped: boolean }> {
  const diff = await gh(cwd, ['pr', 'diff', number(n)]);
  return diff.length > 400_000 ? { diff: diff.slice(0, 400_000), clipped: true } : { diff, clipped: false };
}

/** What the failing checks of a pull request printed, the end of each. */
export async function ghPullLog(cwd: string, n: number): Promise<string> {
  const r = JSON.parse(await gh(cwd, ['pr', 'view', number(n), '--json', 'statusCheckRollup'])) as RawPull;
  const failing = checksOf(r).filter((c) => c.state === 'failing');
  if (!failing.length) throw new Error('No check of this pull request is failing.');
  const runs = [...new Set(failing.map((c) => c.run).filter((x): x is string => !!x))].slice(0, 2);
  if (!runs.length) throw new Error(`The failing checks (${failing.map((c) => c.name).join(', ')}) are not GitHub Actions runs, so their logs cannot be read here.`);
  const parts: string[] = [];
  for (const run of runs) {
    const log = await gh(cwd, ['run', 'view', run, '--log-failed'], 2 * MINUTE);
    parts.push(`Run ${run}\n${log.length > 30_000 ? `…\n${log.slice(-30_000)}` : log}`);
  }
  return parts.join('\n\n');
}

// ---------- GitHub Actions ----------

const REPO = 'repos/{owner}/{repo}';

/** Asks GitHub's API for something of the repository `cwd` is a checkout of. */
async function api<T>(cwd: string, path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
  const args = ['api', '--method', 'GET', `${REPO}/${path}`];
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') args.push('-f', `${k}=${v}`);
  return JSON.parse(await gh(cwd, args)) as T;
}

const whole = (n: unknown): number => {
  if (!Number.isSafeInteger(n) || (n as number) <= 0) throw new Error('not a number');
  return n as number;
};
const statusOf = (s: unknown): GhRun['status'] => (s === 'completed' ? 'done' : s === 'in_progress' ? 'running' : 'queued');
const text = (s: unknown): string => (typeof s === 'string' ? s : '');

interface RawRun {
  id: number;
  name?: string;
  display_title?: string;
  head_branch?: string;
  head_sha?: string;
  event?: string;
  status?: string;
  conclusion?: string | null;
  created_at?: string;
  run_started_at?: string;
  updated_at?: string;
  html_url?: string;
  run_number?: number;
  run_attempt?: number;
  workflow_id?: number;
  path?: string;
  actor?: unknown;
  triggering_actor?: unknown;
}

function runOf(r: RawRun, me?: string): GhRun {
  const actor = login(r.triggering_actor) || login(r.actor);
  return {
    id: r.id,
    title: text(r.display_title) || text(r.name),
    workflow: text(r.name),
    workflowId: r.workflow_id ?? 0,
    // A file of another repository is named with @ref after it.
    path: text(r.path).split('@')[0] || undefined,
    number: r.run_number ?? 0,
    attempt: r.run_attempt ?? 1,
    branch: text(r.head_branch),
    sha: text(r.head_sha),
    event: text(r.event),
    status: statusOf(r.status),
    result: r.conclusion || undefined,
    actor: actor || undefined,
    mine: !!me && (login(r.actor) === me || login(r.triggering_actor) === me),
    created: time(r.created_at),
    started: time(r.run_started_at) || time(r.created_at),
    updated: time(r.updated_at),
    url: text(r.html_url),
  };
}

const myLogin = async (cwd: string): Promise<string | undefined> => (await ghAccount(cwd).catch(() => undefined))?.login;

/** The latest runs, newest first. */
export async function ghRuns(cwd: string, only: { branch?: string; workflow?: number } = {}): Promise<GhRun[]> {
  const path = only.workflow ? `actions/workflows/${whole(only.workflow)}/runs` : 'actions/runs';
  const [r, me] = await Promise.all([api<{ workflow_runs?: RawRun[] }>(cwd, path, { per_page: 30, branch: only.branch ? String(only.branch) : undefined }), myLogin(cwd)]);
  return (r.workflow_runs ?? []).map((x) => runOf(x, me));
}

interface RawJob {
  id: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  started_at?: string;
  completed_at?: string;
  html_url?: string;
  steps?: { number?: number; name?: string; status?: string; conclusion?: string | null; started_at?: string; completed_at?: string }[];
}

export async function ghRun(cwd: string, id: number): Promise<GhRunDetail> {
  const [run, jobs, me] = await Promise.all([
    api<RawRun>(cwd, `actions/runs/${whole(id)}`),
    api<{ jobs?: RawJob[] }>(cwd, `actions/runs/${whole(id)}/jobs`, { per_page: 100 }),
    myLogin(cwd),
  ]);
  return {
    ...runOf(run, me),
    jobs: (jobs.jobs ?? []).map((j) => ({
      id: j.id,
      name: text(j.name),
      status: statusOf(j.status),
      result: j.conclusion || undefined,
      started: time(j.started_at) || undefined,
      ended: time(j.completed_at) || undefined,
      url: text(j.html_url) || undefined,
      steps: (j.steps ?? []).map((s, n) => ({
        number: s.number ?? n + 1,
        name: text(s.name),
        status: statusOf(s.status),
        result: s.conclusion || undefined,
        started: time(s.started_at) || undefined,
        ended: time(s.completed_at) || undefined,
      })),
    })),
  };
}

/** What the failing steps of a run printed: the end of it. */
export async function ghRunLog(cwd: string, id: number, job?: number): Promise<string> {
  const args = job ? ['run', 'view', '--job', String(whole(job)), '--log-failed'] : ['run', 'view', String(whole(id)), '--log-failed'];
  const log = await gh(cwd, args, 2 * MINUTE);
  return log.length > 30_000 ? `…\n${log.slice(-30_000)}` : log;
}

export async function ghRunRerun(cwd: string, id: number, failed: boolean): Promise<void> {
  await gh(cwd, ['run', 'rerun', String(whole(id)), ...(failed ? ['--failed'] : [])]);
}

export async function ghRunCancel(cwd: string, id: number): Promise<void> {
  await gh(cwd, ['run', 'cancel', String(whole(id))]);
}

export async function ghWorkflows(cwd: string): Promise<GhWorkflow[]> {
  const r = await api<{ workflows?: { id: number; name?: string; path?: string; state?: string }[] }>(cwd, 'actions/workflows', { per_page: 100 });
  return (r.workflows ?? [])
    // GitHub's own (Dependabot, Pages) have no file in the repository.
    .filter((w) => text(w.path).startsWith('.github/'))
    .map((w) => ({ id: w.id, name: text(w.name) || text(w.path), path: text(w.path), active: w.state === 'active' }));
}

/** A workflow's file as GitHub has it on a branch; that copy decides what starting it by hand asks for. */
export async function ghWorkflowFile(cwd: string, path: string, ref?: string): Promise<string> {
  if (!/^\.github\/workflows\/[^/\\]+\.ya?ml$/.test(path) || path.includes('..')) throw new Error('not a workflow file');
  const args = ['api', '--method', 'GET', '-H', 'Accept: application/vnd.github.raw+json', `${REPO}/contents/${path.split('/').map(encodeURIComponent).join('/')}`];
  if (ref) args.push('-f', `ref=${ref}`);
  const out = await gh(cwd, args);
  if (out.length > 400_000) throw new Error('The workflow file is too long to read here.');
  return out;
}

export async function ghWorkflowRun(cwd: string, workflow: number, ref: string, inputs: Record<string, string> = {}): Promise<void> {
  if (!ref || ref.startsWith('-')) throw new Error('Pick the branch to run it on.');
  const args = ['workflow', 'run', String(whole(workflow)), '--ref', ref];
  for (const [k, v] of Object.entries(inputs)) {
    if (!/^[\w-]+$/.test(k)) throw new Error(`“${k}” is not the name of an input.`);
    args.push('-f', `${k}=${String(v)}`);
  }
  await gh(cwd, args);
}

export async function ghPullComment(cwd: string, n: number, body: string): Promise<void> {
  if (!body.trim()) throw new Error('Write the comment first.');
  await gh(cwd, ['pr', 'comment', number(n), '--body', body]);
}

/** Merges a pull request on GitHub. Nothing changes here until the next pull. */
export async function ghPullMerge(cwd: string, n: number, how: 'merge' | 'squash' | 'rebase'): Promise<void> {
  if (!['merge', 'squash', 'rebase'].includes(how)) throw new Error('unknown way to merge');
  await gh(cwd, ['pr', 'merge', number(n), `--${how}`], 2 * MINUTE);
}

export async function ghPullCheckout(cwd: string, n: number): Promise<void> {
  await gh(cwd, ['pr', 'checkout', number(n)], 5 * MINUTE);
}

/** Opens a pull request for the branch in `cwd`, which must be pushed. Returns its address. */
export async function ghPullCreate(cwd: string, draft = false, closes?: number): Promise<string> {
  // The title comes from the commits; naming the issue makes GitHub close it when this is merged.
  const out = await gh(cwd, ['pr', 'create', '--fill', ...(closes ? ['--body', `Closes #${closes}`] : []), ...(draft ? ['--draft'] : [])], 2 * MINUTE);
  return /https?:\/\/\S+/.exec(out)?.[0] ?? out.trim();
}

/**
 * Makes a repository on GitHub for the one in `root` and connects the two as `origin`.
 * With `push`, what is committed is pushed there. Returns the new repository's address.
 */
export async function ghPublish(root: string, name: string, priv: boolean, push: boolean): Promise<string> {
  name = name.trim();
  if (!/^([\w.-]+\/)?[\w.-]+$/.test(name) || name.startsWith('-')) throw new Error('A repository name has letters, digits, dots, dashes and underscores, as in my-app or my-org/my-app.');
  const out = await gh(root, ['repo', 'create', name, priv ? '--private' : '--public', '--source', '.', '--remote', 'origin', ...(push ? ['--push'] : [])], 5 * MINUTE);
  return /https?:\/\/\S+/.exec(out)?.[0] ?? '';
}

/** Copies `owner/name` from GitHub into `dir`, the way gh is set up to reach it (SSH or HTTPS). */
export async function ghClone(repo: string, dir: string, cwd: string): Promise<void> {
  await gh(cwd, ['repo', 'clone', repo, dir, '--', '--quiet'], 15 * MINUTE);
}

/** Every issue of the repository, open or closed, by number: whether it is open, and its title. */
export async function ghIssueStates(cwd: string): Promise<Map<number, { open: boolean; title: string }>> {
  const list = JSON.parse(await gh(cwd, ['issue', 'list', '--state', 'all', '--limit', '1000', '--json', 'number,state,title'])) as { number: number; state: string; title: string }[];
  return new Map(list.map((i) => [i.number, { open: i.state.toUpperCase() === 'OPEN', title: i.title }]));
}

export async function ghIssueEdit(cwd: string, n: number, title: string, body: string): Promise<void> {
  await gh(cwd, ['issue', 'edit', number(n), '--title', title, '--body', body]);
}
