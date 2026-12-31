// What git says about a project's repository, and the things a Changes tab can do to it:
// commit, push, pull, switch and make branches, merge.

import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import type { BranchWork, CheckoutState, GitBranch, GitCommit, GitFile, LooseBranch, RepoStatus, Worktree } from './protocol.js';

export interface GitSummary extends RepoStatus {
  root: string;
  branch: string;
  ahead: number;
  behind: number;
  /** The folder all worktrees of the repository share; one fetch serves them all. */
  common: string;
}

const DIFF_CAP = 400_000;
const MINUTE = 60_000;

/** A git command that failed, with what it printed. */
export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    readonly stdout: string,
  ) {
    super(message);
  }
}

interface RunOpts {
  okCodes?: number[];
  /** Stop the command after this long. */
  timeout?: number;
  /** Talks to a remote: never stop to ask for a password, there is nobody to answer. */
  net?: boolean;
  /** Paths are names, not patterns. */
  literal?: boolean;
  /** Report all git said when it fails, not only the first line. */
  full?: boolean;
  env?: Record<string, string>;
}

/** What is worth showing of a failed command's output. */
function complaint(stderr: string, full: boolean): string {
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('hint:'));
  if (!full) return lines[0] ?? '';
  const loud = lines.filter((l) => /^(error|fatal):|\[rejected\]|CONFLICT/.test(l));
  return (loud.length ? loud : lines).slice(0, 6).join('\n');
}

/** Why a program could not be started: a folder to run it in that is gone fails just as a missing program does. */
export const cannotStart = (cwd: string, missing: string): Error => new Error(existsSync(cwd) ? missing : `This folder no longer exists: ${cwd}`);

function git(cwd: string, args: string[], opts: RunOpts | number[] = {}): Promise<string> {
  const o: RunOpts = Array.isArray(opts) ? { okCodes: opts } : opts;
  const okCodes = o.okCodes ?? [0];
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', '-c', 'color.ui=never', ...args],
      {
        cwd,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        timeout: o.timeout,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          LC_ALL: 'C',
          ...(o.literal ? { GIT_LITERAL_PATHSPECS: '1' } : {}),
          ...o.env,
          ...(o.net ? { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' } : {}),
        },
      },
      (err, stdout, stderr) => {
        const code = err ? ((err as { code?: number | string }).code ?? 1) : 0;
        if (code === 'ENOENT') return reject(cannotStart(cwd, 'git is not installed on the server.'));
        if (typeof code === 'number' && okCodes.includes(code)) return resolve(stdout);
        if (err && (err as { killed?: boolean }).killed) return reject(new GitError(`git ${args[0]} took too long and was stopped.`, stderr, stdout));
        reject(new GitError(complaint(stderr, !!o.full) || complaint(stdout, !!o.full) || `git ${args[0]} failed`, stderr, stdout));
      },
    );
  });
}

const notARepo = (err: unknown): Error => {
  const text = err instanceof Error ? err.message : String(err);
  return Object.assign(new Error(/not a git repository/i.test(text) ? 'This folder is not in a git repository.' : text), {
    noRepo: /not a git repository/i.test(text),
  });
};

/** `owner/name` of a GitHub address, in any of the forms git accepts. */
export function githubSlug(url: string): string | undefined {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/]|git:\/\/github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** The remote that is pushed to: the upstream's, else origin, else the only one there is. */
async function remoteOf(root: string, upstream?: string): Promise<string | undefined> {
  const names = (await git(root, ['remote'])).split('\n').map((l) => l.trim()).filter(Boolean);
  if (!names.length) return undefined;
  const fromUp = upstream && names.filter((n) => upstream.startsWith(`${n}/`)).sort((a, b) => b.length - a.length)[0];
  return fromUp || (names.includes('origin') ? 'origin' : names[0]);
}

const hasRef = async (root: string, ref: string): Promise<boolean> => (await git(root, ['rev-parse', '--verify', '-q', ref], [0, 1])).trim() !== '';

/** The branch work is merged into. */
async function defaultBranch(root: string, remote: string | undefined, current: string): Promise<string | undefined> {
  if (remote) {
    const head = (await git(root, ['symbolic-ref', '-q', '--short', `refs/remotes/${remote}/HEAD`], [0, 1, 128])).trim();
    if (head.startsWith(`${remote}/`)) return head.slice(remote.length + 1);
  }
  for (const name of ['main', 'master']) {
    if (await hasRef(root, `refs/heads/${name}`)) return name;
    if (remote && (await hasRef(root, `refs/remotes/${remote}/${name}`))) return name;
  }
  // A repository without commits has no branch yet, only the name of the one to come.
  return current || undefined;
}

/** What `git status` says: the branch, how it stands to the one it follows, and the changed files. */
async function readStatus(root: string): Promise<{ branch: string; ahead: number; behind: number; upstream?: string; gone: boolean; unborn: boolean; files: GitFile[] }> {
  const out = await git(root, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all']);
  const parts = out.split('\0');
  let branch = '';
  let ahead = 0;
  let behind = 0;
  let upstream: string | undefined;
  let gone = false;
  let unborn = false;
  const files: GitFile[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith('## ')) {
      const head = p.slice(3);
      unborn = head.startsWith('No commits yet on ');
      const names = (unborn ? head.slice(18) : head).replace(/ \[[^\]]*\]$/, '');
      branch = names.split('...')[0];
      upstream = names.split('...')[1];
      if (branch === 'HEAD (no branch)') branch = '';
      ahead = Number(/ahead (\d+)/.exec(head)?.[1] ?? 0);
      behind = Number(/behind (\d+)/.exec(head)?.[1] ?? 0);
      gone = / \[gone\]$/.test(head);
      continue;
    }
    const x = p[0];
    const y = p[1];
    const path = p.slice(3);
    // A worktree kept inside the repository is a checkout of its own, not a new file of this one.
    if (x === '?' && path.startsWith(`${WORKTREE_DIR}/`) && path.endsWith('/')) continue;
    const file: GitFile = { path, status: 'M' };
    if (x === '?' ) file.status = '?';
    else if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) file.status = 'U';
    else if (x === 'R' || x === 'C') {
      file.status = 'R';
      file.from = parts[++i];
    } else if (x === 'A') file.status = 'A';
    else if (x === 'D' || y === 'D') file.status = 'D';
    files.push(file);
  }
  return { branch, ahead, behind, upstream, gone, unborn, files };
}

export async function gitSummary(cwd: string): Promise<GitSummary> {
  let root: string;
  let gitDir: string;
  let common: string;
  try {
    const where = (await git(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'])).split(/\r?\n/);
    root = where[0];
    gitDir = where[1];
    common = resolve(cwd, where[2]);
  } catch (err) {
    throw notARepo(err);
  }
  const { branch, ahead, behind, upstream, gone, unborn, files } = await readStatus(root);
  const sum: GitSummary = { root, common, branch, ahead, behind, files };
  if (upstream) sum.upstream = upstream;
  if (gone) sum.gone = true;
  if (unborn) sum.unborn = true;
  if (!branch && !unborn) sum.head = (await git(root, ['rev-parse', '--short', 'HEAD'], [0, 128])).trim() || undefined;
  if (existsSync(join(gitDir, 'MERGE_HEAD'))) sum.merging = true;
  const stashes = Number((await git(root, ['rev-list', '--walk-reflogs', '--count', 'refs/stash'], [0, 128, 129]).catch(() => '0')).trim());
  if (stashes) sum.stashes = stashes;
  sum.remote = await remoteOf(root, upstream);
  if (sum.remote) {
    sum.remoteUrl = (await git(root, ['remote', 'get-url', sum.remote], [0, 2, 128])).trim() || undefined;
    sum.github = sum.remoteUrl && githubSlug(sum.remoteUrl);
  }
  sum.defaultBranch = await defaultBranch(root, sum.remote, branch);
  const news = fetches.get(common);
  if (news?.at) sum.fetched = news.at;
  if (news?.error) sum.fetchError = news.error;
  return sum;
}

// ---------- news from the remote ----------

/** How often a repository that is being looked at asks its remote for news. */
const FETCH_EVERY = 3 * MINUTE;
const fetches = new Map<string, { at?: number; tried: number; running?: Promise<void>; error?: string }>();

/** Asks the remote what is new there, so "behind" is true. Changes no branch and no file. */
export function gitFetch(sum: { root: string; common: string }): Promise<void> {
  const state = fetches.get(sum.common) ?? { tried: 0 };
  fetches.set(sum.common, state);
  if (state.running) return state.running;
  state.tried = Date.now();
  state.running = git(sum.root, ['fetch', '--quiet'], { net: true, timeout: 2 * MINUTE, full: true })
    .then(
      () => {
        state.at = Date.now();
        state.error = undefined;
      },
      (err: unknown) => {
        state.error = err instanceof Error ? err.message : String(err);
        throw err;
      },
    )
    .finally(() => {
      state.running = undefined;
    });
  return state.running;
}

function fetchedNow(common: string): void {
  fetches.set(common, { ...fetches.get(common), at: Date.now(), tried: Date.now(), error: undefined });
}

/** The same, but only when it was not done lately, and without waiting for it. */
export function gitFetchSoon(sum: GitSummary): void {
  if (!sum.remote || process.env.LIGHTSHELL_NO_FETCH) return;
  const state = fetches.get(sum.common);
  if (state && (state.running || Date.now() - state.tried < FETCH_EVERY)) return;
  gitFetch(sum).catch(() => undefined);
}

// ---------- what a Changes tab can do ----------

export interface GitResult {
  text: string;
  diverged?: boolean;
  conflicts?: string[];
}

/** An operation that did not work, with what the client needs to offer a way on. */
export class GitRefusal extends Error {
  constructor(
    message: string,
    readonly more: { diverged?: boolean; conflicts?: string[]; unmerged?: boolean } = {},
  ) {
    super(message);
  }
}

const SLOW = { timeout: 5 * MINUTE, full: true } as const;
const NET = { ...SLOW, net: true } as const;

async function branchName(cwd: string, name: string): Promise<string> {
  name = name.trim();
  if (!name) throw new Error('Give the branch a name.');
  if (name.startsWith('-') || (await git(cwd, ['check-ref-format', '--branch', name], [0, 1, 128]).catch(() => '')).trim() === '') {
    throw new Error(`“${name}” cannot be used as a branch name.`);
  }
  return name;
}

const conflicted = async (root: string): Promise<string[]> =>
  (await git(root, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);

export async function gitInit(cwd: string): Promise<GitResult> {
  await git(cwd, ['init', '--quiet'], { full: true });
  return { text: 'Started a git repository here.' };
}

export async function gitBranches(cwd: string): Promise<GitBranch[]> {
  const sum = await gitSummary(cwd);
  const fmt = ['%(refname)', '%(HEAD)', '%(upstream:short)', '%(upstream:track,nobracket)', '%(committerdate:unix)', '%(worktreepath)', '%(subject)'].join('%00');
  const out = await git(sum.root, ['for-each-ref', '--sort=-committerdate', `--format=${fmt}`, 'refs/heads', 'refs/remotes']);
  const local: GitBranch[] = [];
  const far: GitBranch[] = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [ref, head, upstream, track, date, tree, subject] = line.split('\0');
    if (ref.startsWith('refs/heads/')) {
      const b: GitBranch = { name: ref.slice(11), date: Number(date) * 1000 || undefined, subject: subject || undefined };
      if (head === '*') b.current = true;
      else if (tree && resolve(tree) !== resolve(sum.root)) b.worktree = resolve(tree);
      if (upstream) b.upstream = upstream;
      if (track === 'gone') b.gone = true;
      b.ahead = Number(/ahead (\d+)/.exec(track)?.[1] ?? 0) || undefined;
      b.behind = Number(/behind (\d+)/.exec(track)?.[1] ?? 0) || undefined;
      local.push(b);
    } else {
      const rest = ref.slice('refs/remotes/'.length);
      const at = rest.indexOf('/');
      if (at < 0 || rest.slice(at + 1) === 'HEAD') continue;
      far.push({ name: rest.slice(at + 1), remote: rest.slice(0, at), date: Number(date) * 1000 || undefined, subject: subject || undefined });
    }
  }
  // A repository without commits has its branch in name only.
  if (sum.unborn && sum.branch) local.unshift({ name: sum.branch, current: true });
  const have = new Set(local.map((b) => b.name));
  const main = sum.defaultBranch;
  if (main && have.has(main) && !sum.unborn) {
    const done = new Set((await git(sum.root, ['branch', '--format=%(refname:short)', '--merged', main])).split('\n').filter(Boolean));
    for (const b of local) if (b.name !== main && done.has(b.name)) b.merged = true;
  }
  return [...local, ...far.filter((b) => !have.has(b.name))];
}

/** How far two commits went apart: kept, as two commits always give the same answer. */
const apart = new Map<string, Promise<[number, number]>>();

/** Every checkout and every local branch, with the work in each that is not committed or not in the default branch. */
export async function gitOverview(cwd: string): Promise<{ defaultBranch?: string; checkouts: Omit<CheckoutState, 'users'>[]; branches: LooseBranch[] }> {
  const trees = await listWorktrees(cwd);
  const root = trees[0].path;
  const fmt = ['%(refname)', '%(objectname)', '%(committerdate:unix)', '%(subject)'].join('%00');
  const [states, refs, remote] = await Promise.all([
    Promise.all(trees.map((w) => (w.missing ? undefined : readStatus(w.path).catch(() => undefined)))),
    git(root, ['for-each-ref', '--sort=-committerdate', `--format=${fmt}`, 'refs/heads']),
    remoteOf(root),
  ]);
  const main = await defaultBranch(root, remote, trees[0].branch ?? '');
  const heads = refs
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [ref, sha, date, subject] = line.split('\0');
      return { name: ref.slice(11), sha, date: Number(date) * 1000 || undefined, subject: subject || undefined };
    });
  const base = heads.find((b) => b.name === main)?.sha;
  const work = async (b: (typeof heads)[number] | undefined): Promise<BranchWork> => {
    if (!b) return {};
    const said: BranchWork = { date: b.date, subject: b.subject };
    if (!base || b.name === main) return said;
    const k = `${base} ${b.sha}`;
    let count = apart.get(k);
    if (!count) {
      count = git(root, ['rev-list', '--left-right', '--count', `${base}...${b.sha}`]).then((o) => o.trim().split(/\s+/).map(Number) as [number, number]);
      count.catch(() => apart.delete(k));
      if (apart.size > 2000) apart.clear();
      apart.set(k, count);
    }
    const [lacks, own] = await count.catch(() => [0, 0]);
    return { ...said, own: own || undefined, lacks: lacks || undefined, merged: !own || undefined };
  };
  const checkouts = await Promise.all(
    trees.map(async (w, i) => {
      const st = states[i];
      const merging = !!st && existsSync(join(w.main ? join(w.path, '.git') : (await git(w.path, ['rev-parse', '--absolute-git-dir']).catch(() => '')).trim(), 'MERGE_HEAD'));
      return { ...w, ...(await work(heads.find((b) => b.name === w.branch))), files: st?.files.length ?? 0, ahead: st?.ahead || undefined, behind: st?.behind || undefined, merging: merging || undefined };
    }),
  );
  // One by one would be slow with many branches, all at once heavy: what is old and long is left out.
  const out = new Set(trees.map((w) => w.branch));
  const branches: LooseBranch[] = [];
  const loose = heads.filter((b) => !out.has(b.name)).slice(0, 60);
  for (let i = 0; i < loose.length; i += 8) branches.push(...(await Promise.all(loose.slice(i, i + 8).map(async (b) => ({ name: b.name, ...(await work(b)) })))));
  return { defaultBranch: main, checkouts, branches };
}

/** What a branch adds to the default branch, since the two went apart. */
export async function gitBranchWork(cwd: string, branch: string): Promise<{ from: string; to: string; files: GitFile[]; commits: GitCommit[] }> {
  const root = (await listWorktrees(cwd))[0].path;
  const to = (await git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], [0, 1])).trim();
  if (!to) throw new Error(`There is no branch ${branch}.`);
  const remote = await remoteOf(root);
  const main = await defaultBranch(root, remote, '');
  if (!main) throw new Error('This repository has no default branch to compare with.');
  const ref = (await hasRef(root, `refs/heads/${main}`)) ? `refs/heads/${main}` : `refs/remotes/${remote}/${main}`;
  const from = (await git(root, ['merge-base', ref, to], [0, 1])).trim();
  if (!from) throw new Error(`${branch} has no commit in common with ${main}.`);
  const fmt = ['%H', '%h', '%an', '%at', '%s'].join('%x00');
  const out = await git(root, ['log', `--format=${fmt}`, '-n', '200', `${ref}..${to}`]);
  const commits = out.split('\n').filter(Boolean).map((line): GitCommit => {
    const [hash, short, author, at, subject] = line.split('\0');
    return { hash, short, author, date: Number(at) * 1000, subject: subject ?? '' };
  });
  return { from, to, files: await gitRange(root, from, to), commits };
}

export async function gitSwitch(cwd: string, name: string, remote?: string): Promise<GitResult> {
  name = await branchName(cwd, name);
  if (remote) {
    if (!/^[\w.-]+$/.test(remote)) throw new Error('That is not the name of a remote.');
    await git(cwd, ['switch', '-c', name, '--track', `${remote}/${name}`], { full: true });
  } else await git(cwd, ['switch', name], { full: true });
  return { text: `Now on ${name}.` };
}

export async function gitNewBranch(cwd: string, name: string): Promise<GitResult> {
  name = await branchName(cwd, name);
  await git(cwd, ['switch', '-c', name], { full: true });
  return { text: `Made the branch ${name} and switched to it.` };
}

export async function gitCommit(cwd: string, message: string, paths?: string[]): Promise<GitResult> {
  const sum = await gitSummary(cwd);
  message = message.trim();
  if (!message) throw new Error('Write a commit message first.');
  if (!sum.files.length) throw new Error('There is nothing to commit.');
  if (paths) {
    paths = [...new Set(paths.map(String))];
    if (!paths.length) throw new Error('Pick at least one file to commit.');
    if (paths.some((p) => !p || p.includes('\0'))) throw new Error('That is not a file name.');
    // A renamed file is committed with the name it had, or the old one would stay behind.
    for (const f of sum.files) if (f.from && paths.includes(f.path) && !paths.includes(f.from)) paths.push(f.from);
  }
  // A merge is committed whole.
  const some = paths && !sum.merging && sum.files.some((f) => !paths!.includes(f.path)) ? paths : undefined;
  const still = sum.merging ? await conflicted(sum.root) : [];
  if (sum.merging) {
    // Conflict markers left in a file would be committed as they are.
    const marked: string[] = [];
    for (const f of still) {
      const text = await readFile(join(sum.root, f), 'utf8').catch(() => '');
      if (/^<{7} /m.test(text) && /^>{7} /m.test(text)) marked.push(f);
    }
    if (marked.length) throw new GitRefusal(`These files still have conflict markers (<<<<<<<): ${marked.join(', ')}. Settle them first.`, { conflicts: marked });
  }
  if (some) {
    await git(sum.root, ['add', '-A', '--', ...some], { ...SLOW, literal: true });
    await git(sum.root, ['commit', '--quiet', '-m', message, '--', ...some], { ...SLOW, literal: true });
  } else {
    await git(sum.root, ['add', '-A'], SLOW);
    await git(sum.root, ['commit', '--quiet', '-m', message], SLOW);
  }
  const n = some ? some.length : sum.files.length;
  return { text: `Committed ${n} ${n === 1 ? 'file' : 'files'}.` };
}

export async function gitPush(cwd: string): Promise<GitResult> {
  const sum = await gitSummary(cwd);
  if (!sum.remote) throw new Error('This repository is not connected to GitHub or another remote yet.');
  if (!sum.branch) throw new Error('No branch is checked out, so there is nothing to push to.');
  if (sum.unborn) throw new Error('There is no commit to push yet.');
  try {
    // A branch that is not on the remote yet is put there under its own name.
    await git(sum.root, sum.upstream && !sum.gone ? ['push'] : ['push', '--set-upstream', sum.remote, 'HEAD'], NET);
  } catch (err) {
    const said = err instanceof GitError ? err.stderr : '';
    if (/\[rejected\]|fetch first|non-fast-forward/.test(said)) {
      void gitFetch(sum).catch(() => undefined);
      throw new Error(`${sum.remote} has commits on ${sum.branch} that are not here. Pull first, then push again.`);
    }
    throw err;
  }
  void gitFetch(sum).catch(() => undefined);
  return { text: sum.upstream && !sum.gone ? `Pushed ${sum.branch}.` : `Pushed ${sum.branch} to ${sum.remote} for the first time.` };
}

export async function gitPull(cwd: string, how?: 'merge' | 'rebase'): Promise<GitResult> {
  const sum = await gitSummary(cwd);
  if (!sum.upstream || sum.gone) throw new Error(`${sum.branch || 'This checkout'} has no branch on a remote to pull from. Push it first.`);
  if (sum.merging) throw new Error('A merge is under way here. Finish or abort it first.');
  const before = (await git(sum.root, ['rev-parse', 'HEAD'], [0, 128])).trim();
  try {
    await git(sum.root, ['pull', '--no-edit', ...(how === 'rebase' ? ['--rebase'] : how === 'merge' ? ['--no-rebase'] : [])], NET);
  } catch (err) {
    const said = err instanceof GitError ? `${err.stderr}\n${err.stdout}` : '';
    if (/divergent branches|Not possible to fast-forward/i.test(said)) {
      throw new GitRefusal(`Both this computer and ${sum.remote} have new commits on ${sum.branch}. Choose how to join them.`, { diverged: true });
    }
    if (/CONFLICT|could not apply|Automatic merge failed/i.test(said)) {
      const files = await conflicted(sum.root);
      fetchedNow(sum.common);
      // A merge that stopped is left for the user to settle; a rebase that stopped is taken back.
      if ((await gitSummary(cwd)).merging) {
        throw new GitRefusal('The pull stopped at conflicts. Settle them in the files marked Conflict, then commit; or abort the merge.', { conflicts: files });
      }
      await git(sum.root, ['rebase', '--abort'], [0, 1, 128]).catch(() => undefined);
      throw new GitRefusal(`Your commits and the ones on ${sum.remote} change the same lines, so nothing was pulled. Pull with a merge to settle them here.`, { conflicts: files, diverged: true });
    }
    throw err;
  }
  fetchedNow(sum.common);
  const after = (await git(sum.root, ['rev-parse', 'HEAD'], [0, 128])).trim();
  if (before === after) return { text: 'Already up to date.' };
  const n = before ? Number((await git(sum.root, ['rev-list', '--count', `${before}..${after}`], [0, 128])).trim()) : 0;
  return { text: n ? `Pulled ${n} ${n === 1 ? 'commit' : 'commits'}.` : 'Pulled.' };
}

/** Merges `from` into the branch checked out in `root`. Conflicts are left for the user unless `undo`. */
async function mergeIn(root: string, from: string, into: string, undo: boolean): Promise<void> {
  try {
    await git(root, ['merge', '--no-edit', from], SLOW);
  } catch (err) {
    const files = await conflicted(root).catch(() => []);
    if (!files.length) throw err;
    if (!undo) throw new GitRefusal(`${from} and ${into} change the same lines. Settle the files marked Conflict, then commit; or abort the merge.`, { conflicts: files });
    await git(root, ['merge', '--abort'], SLOW);
    throw new GitRefusal(`${into} and ${from} change the same lines, so nothing was merged. Merge ${into} into ${from} first and settle the conflicts there.`, { conflicts: files });
  }
}

/** Merges the current branch into the default branch, wherever that one is checked out. */
export async function gitMergeToMain(cwd: string): Promise<GitResult> {
  const sum = await gitSummary(cwd);
  const main = sum.defaultBranch;
  if (!sum.branch) throw new Error('No branch is checked out here.');
  if (!main || sum.unborn) throw new Error('There is nothing to merge yet.');
  if (sum.branch === main) throw new Error(`This is ${main} already.`);
  if (sum.merging) throw new Error('A merge is under way here. Finish or abort it first.');
  if (sum.files.some((f) => f.status !== '?')) throw new Error('Commit your changes first: only commits are merged.');
  if (!(await hasRef(sum.root, `refs/heads/${main}`))) {
    if (!sum.remote || !(await hasRef(sum.root, `refs/remotes/${sum.remote}/${main}`))) throw new Error(`There is no branch ${main} to merge into.`);
    await git(sum.root, ['branch', '--track', main, `${sum.remote}/${main}`], { full: true });
  }
  const home = (await listWorktrees(sum.root)).find((w) => w.branch === main && !w.missing);
  if (home) {
    await mergeIn(home.path, sum.branch, main, true);
    return { text: `Merged ${sum.branch} into ${main}, in ${home.path}.` };
  }
  // The only checkout: go to the default branch, and come back if the merge does not work.
  await git(sum.root, ['switch', main], { full: true });
  try {
    await mergeIn(sum.root, sum.branch, main, true);
  } catch (err) {
    await git(sum.root, ['switch', sum.branch], { full: true }).catch(() => undefined);
    throw err;
  }
  return { text: `Merged ${sum.branch} into ${main}. You are on ${main} now.` };
}

/** Brings the default branch's commits into the current branch. */
export async function gitMergeFromMain(cwd: string): Promise<GitResult> {
  const sum = await gitSummary(cwd);
  const main = sum.defaultBranch;
  if (!sum.branch || !main || sum.unborn) throw new Error('There is nothing to merge yet.');
  if (sum.branch === main) throw new Error(`This is ${main} already.`);
  if (sum.merging) throw new Error('A merge is under way here. Finish or abort it first.');
  const from = (await hasRef(sum.root, `refs/heads/${main}`)) ? main : `${sum.remote}/${main}`;
  await mergeIn(sum.root, from, sum.branch, false);
  return { text: `Merged ${from} into ${sum.branch}.` };
}

export async function gitMergeAbort(cwd: string): Promise<GitResult> {
  await git(cwd, ['merge', '--abort'], SLOW);
  return { text: 'The merge was aborted; the files are as they were before it.' };
}

/** Throws away the uncommitted changes to some files. A file git does not know yet is deleted. */
export async function gitDiscard(cwd: string, paths: string[]): Promise<GitResult> {
  const sum = await gitSummary(cwd);
  const files = sum.files.filter((f) => paths.includes(f.path));
  if (!files.length) throw new Error('Those files have no changes to discard.');
  for (const f of files) {
    // (git names the folder with forward slashes, also on Windows.)
    const full = resolve(sum.root, f.path);
    if (!full.startsWith(resolve(sum.root) + sep)) throw new Error('That is not a file of this repository.');
    if (f.status === '?') await rm(full, { force: true });
    else if (f.status === 'A') await git(sum.root, ['rm', '-f', '--quiet', '--', f.path], { full: true, literal: true });
    else if (f.status === 'R' && f.from) {
      // A rename goes back to the old name with the old content.
      await git(sum.root, ['rm', '-f', '--quiet', '--', f.path], { full: true, literal: true });
      await git(sum.root, ['restore', '--source=HEAD', '--staged', '--worktree', '--', f.from], { full: true, literal: true });
    } else await git(sum.root, ['restore', '--source=HEAD', '--staged', '--worktree', '--', f.path], { full: true, literal: true });
  }
  return { text: files.length === 1 ? `Discarded the changes to ${files[0].path}.` : `Discarded the changes to ${files.length} files.` };
}

export async function gitStash(cwd: string): Promise<GitResult> {
  const sum = await gitSummary(cwd);
  if (!sum.files.length) throw new Error('There are no changes to put aside.');
  if (sum.unborn) throw new Error('Changes can be put aside once there is a first commit.');
  if (sum.merging) throw new Error('A merge is under way here. Finish or abort it first.');
  await git(sum.root, ['stash', 'push', '--include-untracked', '--quiet'], SLOW);
  return { text: `Put the changes to ${sum.files.length} ${sum.files.length === 1 ? 'file' : 'files'} aside. Unstash brings them back.` };
}

export async function gitStashPop(cwd: string): Promise<GitResult> {
  const sum = await gitSummary(cwd);
  if (!sum.stashes) throw new Error('Nothing is put aside.');
  try {
    await git(sum.root, ['stash', 'pop', '--quiet'], SLOW);
  } catch (err) {
    const files = await conflicted(sum.root).catch(() => []);
    if (files.length) throw new GitRefusal('What was put aside conflicts with what changed since. Settle the files marked Conflict; the stash is kept until you drop it with `git stash drop`.', { conflicts: files });
    throw err;
  }
  return { text: 'Brought back the changes that were put aside.' };
}

/** Deletes a branch here, and with `remote` on the remote too. */
export async function gitDeleteBranch(cwd: string, name: string, force = false, remote = false): Promise<GitResult> {
  name = await branchName(cwd, name);
  const sum = await gitSummary(cwd);
  if (name === sum.branch) throw new Error('You are on that branch. Switch to another one first.');
  if (name === sum.defaultBranch) throw new Error(`${name} is the default branch.`);
  const b = (await gitBranches(cwd)).find((x) => x.name === name && !x.remote);
  if (!b) throw new Error(`There is no branch ${name}.`);
  if (b.worktree) throw new Error(`${name} is checked out in the worktree ${b.worktree}. Remove that worktree first.`);
  // git -d only looks at the upstream or the current branch; what counts here is the default branch.
  if (!force && !b.merged) {
    throw new GitRefusal(`${name} has commits that are not in ${sum.defaultBranch ?? 'the default branch'}. Deleting it loses them.`, { unmerged: true });
  }
  await git(sum.root, ['branch', '-D', name], { full: true });
  if (remote && b.upstream && !b.gone && sum.remote && b.upstream === `${sum.remote}/${name}`) {
    try {
      await git(sum.root, ['push', sum.remote, '--delete', name], NET);
    } catch (err) {
      return { text: `Deleted ${name} here, but not on ${sum.remote}: ${err instanceof Error ? err.message : String(err)}` };
    }
    return { text: `Deleted ${name} here and on ${sum.remote}.` };
  }
  return { text: `Deleted the branch ${name}.` };
}

// ---------- history ----------

const LOG_PAGE = 60;

export async function gitLog(cwd: string, skip = 0, path?: string): Promise<{ commits: GitCommit[]; more: boolean }> {
  const sum = await gitSummary(cwd);
  if (sum.unborn) return { commits: [], more: false };
  skip = Math.max(0, Math.floor(Number(skip)) || 0);
  const fmt = ['%H', '%h', '%an', '%at', '%D', '%s'].join('%x00');
  const only = path ? ['--follow', '--', repoPath(sum.root, path)] : [];
  const out = await git(sum.root, ['log', `--format=${fmt}`, '-n', String(LOG_PAGE + 1), `--skip=${skip}`, ...only], { literal: true });
  const mine = new Set(
    sum.upstream && !sum.gone
      ? (await git(sum.root, ['rev-list', '-n', '500', `${sum.upstream}..HEAD`], [0, 128])).split('\n').filter(Boolean)
      : [],
  );
  const commits = out
    .split('\n')
    .filter(Boolean)
    .map((line): GitCommit => {
      const [hash, short, author, at, refs, subject] = line.split('\0');
      const c: GitCommit = { hash, short, author, date: Number(at) * 1000, subject: subject ?? '' };
      const names = (refs ?? '').split(', ').map((r) => r.replace(/^HEAD -> /, '')).filter((r) => r && r !== 'HEAD' && !r.endsWith('/HEAD'));
      if (names.length) c.refs = names;
      // Without a branch on the remote, nothing is pushed.
      if (mine.has(hash) || (sum.remote && (!sum.upstream || sum.gone))) c.unpushed = true;
      return c;
    });
  return { commits: commits.slice(0, LOG_PAGE), more: commits.length > LOG_PAGE };
}

/**
 * A path in the one form a folder has. On Windows the same folder has several: git says
 * C:/Users/someone/x where the system's temporary folder is C:\Users\SOMEON~1\x, and comparing
 * the two as text says they differ. A file that is gone is named through the folder that is left.
 */
export function canon(path: string): string {
  if (process.platform !== 'win32') return path;
  const full = resolve(path);
  try {
    return realpathSync.native(full);
  } catch {
    const up = dirname(full);
    return up === full ? full : join(canon(up), basename(full));
  }
}

/** Where a file is inside a repository's folder, with forward slashes; undefined when it is not in it. */
export function gitRel(root: string, path: string): string | undefined {
  const rel = relative(canon(root), canon(path));
  return !rel || rel.startsWith('..') || isAbsolute(rel) ? undefined : rel.split(sep).join('/');
}

/** A path as git names it: relative to the repository's folder, with forward slashes. */
function repoPath(root: string, path: string): string {
  if (!path || path.includes('\0')) throw new Error('no file given');
  const rel = isAbsolute(path) ? gitRel(root, path) : path.split(sep).join('/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('That file is not in this repository.');
  return rel;
}

// ---------- snapshots: what a Claude turn changed ----------

const TREE = /^[0-9a-f]{40,64}$/;

/**
 * Records the checkout as it is on disk, new files included, as a git tree. Neither the files nor
 * what is staged are touched: the tree is built in an index of its own.
 */
export async function gitSnapshot(cwd: string): Promise<{ root: string; tree: string } | undefined> {
  let root: string;
  let gitDir: string;
  try {
    [root, gitDir] = (await git(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir'])).split(/\r?\n/);
  } catch {
    return undefined;
  }
  const index = join(tmpdir(), `lightshell-index-${randomBytes(8).toString('hex')}`);
  try {
    // Starting from the real index, only changed files are read again.
    await copyFile(join(gitDir, 'index'), index).catch(() => undefined);
    const env = { GIT_INDEX_FILE: index };
    await git(root, ['add', '-A', '--', '.', `:(exclude)${WORKTREE_DIR}`], { env, timeout: 2 * MINUTE });
    return { root, tree: (await git(root, ['write-tree'], { env })).trim() };
  } catch {
    return undefined;
  } finally {
    await rm(index, { force: true });
    await rm(`${index}.lock`, { force: true });
  }
}

/** The files that differ between two snapshots. */
/** A commit or tree as a tree without one folder, so two of them can be compared leaving that folder out. */
export async function gitTreeWithout(root: string, treeish: string, folder: string): Promise<string> {
  if (!TREE.test(treeish)) throw new Error('That is not a snapshot.');
  const index = join(tmpdir(), `lightshell-index-${randomBytes(8).toString('hex')}`);
  try {
    const env = { GIT_INDEX_FILE: index };
    await git(root, ['read-tree', treeish], { env });
    await git(root, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', folder], { env });
    return (await git(root, ['write-tree'], { env })).trim();
  } finally {
    await rm(index, { force: true });
    await rm(`${index}.lock`, { force: true });
  }
}

export async function gitRange(cwd: string, from: string, to: string): Promise<GitFile[]> {
  if (!TREE.test(from) || !TREE.test(to)) throw new Error('That is not a snapshot.');
  const parts = (await git(cwd, ['diff', '--name-status', '-M', '-z', from, to])).split('\0');
  const files: GitFile[] = [];
  for (let i = 0; i + 1 < parts.length; i++) {
    const st = parts[i][0];
    if (st === 'R' || st === 'C') {
      files.push({ path: parts[i + 2], status: 'R', from: parts[i + 1] });
      i += 2;
    } else files.push({ path: parts[++i], status: st === 'A' ? 'A' : st === 'D' ? 'D' : 'M' });
  }
  return files;
}

export async function gitRangeDiff(cwd: string, from: string, to: string, path: string): Promise<{ body: string; diff: string; clipped: boolean }> {
  if (!TREE.test(from) || !TREE.test(to)) throw new Error('That is not a snapshot.');
  const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
  const diff = await git(root, ['diff', '-M', from, to, '--', repoPath(root, path)], { literal: true });
  return diff.length > DIFF_CAP ? { body: '', diff: diff.slice(0, DIFF_CAP), clipped: true } : { body: '', diff, clipped: false };
}

/** The repository's files, tracked or new, for finding one by name. */
export async function gitFiles(cwd: string): Promise<{ root: string; files: string[]; truncated: boolean }> {
  const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
  const all = (await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])).split('\0').filter(Boolean);
  return { root, files: all.slice(0, 20_000), truncated: all.length > 20_000 };
}

/** Whether every commit of `branch` is in `into`. */
export async function gitIsMerged(root: string, branch: string, into: string): Promise<boolean> {
  return git(root, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, `refs/heads/${into}`]).then(
    () => true,
    () => false,
  );
}

export async function gitShow(cwd: string, hash: string): Promise<{ body: string; diff: string; clipped: boolean }> {
  if (!/^[0-9a-f]{7,64}$/i.test(hash)) throw new Error('That is not a commit.');
  const body = (await git(cwd, ['show', '-s', '--format=%B', hash])).trim();
  // A merge is shown against its first parent: what it brought into the branch.
  const diff = await git(cwd, ['show', '--format=', '-M', '--first-parent', '--stat', '--patch', hash]);
  return diff.length > DIFF_CAP ? { body, diff: diff.slice(0, DIFF_CAP), clipped: true } : { body, diff, clipped: false };
}

/** When the last commit of the checkout was made, in milliseconds; 0 when there is none yet. */
export async function gitLastCommitTime(cwd: string): Promise<number> {
  const out = await git(cwd, ['log', '-1', '--format=%ct']).catch(() => '');
  return (Number(out.trim()) || 0) * 1000;
}

/** The uncommitted changes as text, short enough to hand to Claude for a commit message. */
export async function gitChangesText(cwd: string, paths?: string[]): Promise<string> {
  const sum = await gitSummary(cwd);
  const files = sum.files.filter((f) => !paths || paths.includes(f.path));
  if (!files.length) throw new Error('There are no changes to describe.');
  const parts: string[] = [`Branch: ${sum.branch}`, 'Changed files:', ...files.map((f) => `  ${f.status === '?' ? 'new' : f.status} ${f.from ? `${f.from} -> ` : ''}${f.path}`), ''];
  let room = 60_000;
  for (const f of files) {
    if (room <= 0) {
      parts.push('(more changes not shown)');
      break;
    }
    const d = (await gitDiff(cwd, f.path).catch(() => ({ diff: '' }))).diff.slice(0, Math.min(room, 12_000));
    room -= d.length;
    parts.push(d, '');
  }
  return parts.join('\n');
}

export async function gitAddRemote(cwd: string, url: string): Promise<GitResult> {
  url = url.trim();
  if (!url || url.startsWith('-') || /\s/.test(url)) throw new Error('That is not the address of a repository.');
  // `owner/name` is a repository on GitHub.
  if (/^[\w.-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}.git`;
  const sum = await gitSummary(cwd);
  if (sum.remote) throw new Error(`This repository is already connected to ${sum.remoteUrl ?? sum.remote}.`);
  await git(sum.root, ['remote', 'add', 'origin', url], { full: true });
  await gitFetch(sum).catch(() => undefined);
  return { text: `Connected to ${url}.` };
}

/** Copies a repository into `dir`, which must not exist. */
export async function gitClone(url: string, dir: string): Promise<void> {
  if (!url || url.startsWith('-')) throw new Error('That is not the address of a repository.');
  await mkdir(dirname(dir), { recursive: true });
  await git(dirname(dir), ['clone', '--quiet', '--', url, dir], { net: true, timeout: 15 * MINUTE, full: true });
}

/** The difference between the last commit and what is on disk now, for one file. */
export async function gitDiff(cwd: string, path: string): Promise<{ diff: string; clipped: boolean }> {
  const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
  path = repoPath(root, path);
  const tracked = (await git(root, ['ls-files', '--error-unmatch', '--', path], [0, 1])).trim() !== '';
  let diff: string;
  if (tracked) {
    const hasHead = (await git(root, ['rev-parse', '--verify', '-q', 'HEAD'], [0, 1])).trim() !== '';
    diff = await git(root, hasHead ? ['diff', 'HEAD', '-M', '--', path] : ['diff', '--cached', '--', path]);
    if (!diff.trim()) diff = await git(root, ['diff', '--cached', '-M', '--', path]);
  } else {
    // A new file has nothing to compare with: show it as all added.
    const full = join(root, path);
    const info = await stat(full);
    if (info.size > 2 * 1024 * 1024) return { diff: `New file, ${info.size} bytes (too large to show).`, clipped: false };
    const buf = await readFile(full);
    if (buf.subarray(0, 8000).includes(0)) return { diff: `New file, ${info.size} bytes (not text).`, clipped: false };
    const lines = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n');
    if (lines.at(-1) === '') lines.pop();
    diff = `new file ${path}\n@@ -0,0 +1,${lines.length} @@\n` + lines.map((l) => `+${l}`).join('\n');
  }
  return diff.length > DIFF_CAP ? { diff: diff.slice(0, DIFF_CAP), clipped: true } : { diff, clipped: false };
}

// ---------- worktrees ----------

/** Where worktrees are made, inside the main checkout: the folder Claude Code uses for its own. */
const WORKTREE_DIR = '.claude/worktrees';

/** The repository's worktrees, the main checkout first. */
export async function listWorktrees(cwd: string): Promise<Worktree[]> {
  let out: string;
  try {
    out = await git(cwd, ['worktree', 'list', '--porcelain']);
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    throw new Error(/not a git repository/i.test(text) ? 'This folder is not in a git repository.' : text);
  }
  const list: Worktree[] = [];
  for (const block of out.split(/\r?\n\r?\n/)) {
    let w: Worktree | undefined;
    for (const line of block.split(/\r?\n/)) {
      const at = line.indexOf(' ');
      const word = at < 0 ? line : line.slice(0, at);
      const rest = at < 0 ? '' : line.slice(at + 1);
      if (word === 'worktree') w = { path: resolve(rest), main: list.length === 0 };
      else if (!w) continue;
      else if (word === 'HEAD') w.head = rest.slice(0, 8);
      else if (word === 'branch') w.branch = rest.replace(/^refs\/heads\//, '');
      else if (word === 'locked') w.locked = true;
      else if (word === 'prunable') w.missing = true;
    }
    if (w) list.push(w);
  }
  return list;
}

/**
 * Makes a worktree on branch `name`, creating the branch from the current commit when there is none.
 * Returns the new worktree's path.
 */
export async function addWorktree(cwd: string, name: string): Promise<string> {
  name = name.trim();
  if (!name) throw new Error('Give the worktree a name.');
  if (name.startsWith('-') || (await git(cwd, ['check-ref-format', '--branch', name], [0, 1, 128]).catch(() => '')).trim() === '') {
    throw new Error(`“${name}” cannot be used as a branch name.`);
  }
  const trees = await listWorktrees(cwd);
  const taken = trees.find((w) => w.branch === name);
  if (taken) throw new Error(`Branch ${name} is already checked out in ${taken.path}.`);
  const path = join(trees[0].path, ...WORKTREE_DIR.split('/'), name.replace(/[^A-Za-z0-9._-]+/g, '-'));
  if (existsSync(path)) throw new Error(`${path} already exists.`);
  await mkdir(dirname(path), { recursive: true });
  const exists = (await git(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${name}`], [0, 1])).trim() !== '';
  await git(cwd, exists ? ['worktree', 'add', path, name] : ['worktree', 'add', '-b', name, path]);
  return path;
}

/**
 * After a checkout's folder was moved or renamed: mends what git keeps by full path, the links between the
 * main checkout and its worktrees. `moved` are worktrees that moved along with it, at their new places.
 */
export async function repairWorktrees(cwd: string, moved: string[]): Promise<void> {
  await git(cwd, ['worktree', 'repair', ...moved]);
}

/** Removes a worktree's folder; its branch is kept. Fails on uncommitted changes unless forced. */
export async function removeWorktree(cwd: string, path: string, force = false): Promise<void> {
  const trees = await listWorktrees(cwd);
  const w = trees.find((x) => x.path === resolve(path));
  if (!w) throw new Error('That folder is not a worktree of this repository.');
  if (w.main) throw new Error('The main checkout cannot be removed.');
  if (w.missing) return void (await git(trees[0].path, ['worktree', 'prune']));
  await git(trees[0].path, ['worktree', 'remove', ...(force ? ['--force'] : []), w.path]);
}

/** Where a checkout stands: its branch ('' when on none) and the commit it is at; undefined outside a repository or before the first commit. */
export async function gitHead(cwd: string): Promise<{ branch: string; sha: string } | undefined> {
  try {
    const sha = (await git(cwd, ['rev-parse', '--verify', 'HEAD'])).trim();
    const branch = (await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], [0, 1])).trim();
    return sha ? { branch, sha } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What git shows of work that started at the commit `base` on `branch`: the commits made since,
 * and whether they are in the default branch. `gone`: the branch is no longer there.
 */
export async function gitWorkDone(cwd: string, branch: string, base: string): Promise<{ commits: number; merged: boolean; gone: boolean } | undefined> {
  try {
    const sum = await gitSummary(cwd);
    const tip = (await git(sum.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], [0, 1])).trim();
    if (!tip) return { commits: 0, merged: false, gone: true };
    const commits = Number((await git(sum.root, ['rev-list', '--count', `${base}..${tip}`])).trim()) || 0;
    const main = sum.defaultBranch;
    // Work done on the default branch itself is where it should be as soon as it is committed.
    const merged = commits > 0 && (!main || main === branch || (await gitIsMerged(sum.root, branch, main)));
    return { commits, merged, gone: false };
  } catch {
    return undefined;
  }
}
