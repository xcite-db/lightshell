// GitHub, through the `gh` command line tool on the server. lightshell keeps no GitHub
// password or token of its own: whoever `gh auth login` signed in is who acts.

import { execFile } from 'node:child_process';

import type { GhAccount, GhIssue, GhIssueDetail, GhLabel, GhLineComment, GhPull, GhPullDetail } from './protocol.js';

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
        if ((err as { code?: unknown }).code === 'ENOENT') return reject(new Error(NOT_INSTALLED));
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
      execFile(GH, ['auth', 'status'], { cwd, timeout: 20_000, windowsHide: true, env: { ...process.env, NO_COLOR: '1' } }, (err, stdout, stderr) => {
        if (err && (err as { code?: unknown }).code === 'ENOENT') reject(err);
        else resolve(`${stdout}\n${stderr}`);
      });
    });
    value = { installed: true, login: /Logged in to \S+ (?:account|as) (\S+)/.exec(said)?.[1] };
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
