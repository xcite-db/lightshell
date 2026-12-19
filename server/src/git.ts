// What has changed in a project's git repository, for Changes tabs.
// Read-only: it lists changed files and shows their differences.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { GitFile, Worktree } from './protocol.js';

export interface GitSummary {
  root: string;
  branch: string;
  ahead: number;
  behind: number;
  files: GitFile[];
}

const DIFF_CAP = 400_000;

function git(cwd: string, args: string[], okCodes = [0]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', '-c', 'color.ui=never', ...args],
      { cwd, maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } },
      (err, stdout, stderr) => {
        const code = err ? ((err as { code?: number | string }).code ?? 1) : 0;
        if (code === 'ENOENT') return reject(new Error('git is not installed on the server.'));
        if (typeof code === 'number' && okCodes.includes(code)) return resolve(stdout);
        reject(new Error(stderr.trim().split('\n')[0] || `git ${args[0]} failed`));
      },
    );
  });
}

export async function gitSummary(cwd: string): Promise<GitSummary> {
  let root: string;
  try {
    root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    throw new Error(/not a git repository/i.test(text) ? 'This folder is not in a git repository.' : text);
  }
  const out = await git(root, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all']);
  const parts = out.split('\0');
  let branch = '';
  let ahead = 0;
  let behind = 0;
  const files: GitFile[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p.startsWith('## ')) {
      const head = p.slice(3);
      branch = head.startsWith('No commits yet on ') ? head.slice(18) : head.split('...')[0];
      ahead = Number(/ahead (\d+)/.exec(head)?.[1] ?? 0);
      behind = Number(/behind (\d+)/.exec(head)?.[1] ?? 0);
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
  return { root, branch, ahead, behind, files };
}

/** The difference between the last commit and what is on disk now, for one file. */
export async function gitDiff(cwd: string, path: string): Promise<{ diff: string; clipped: boolean }> {
  const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
  if (!path || path.includes('\0')) throw new Error('no file given');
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

/** Removes a worktree's folder; its branch is kept. Fails on uncommitted changes unless forced. */
export async function removeWorktree(cwd: string, path: string, force = false): Promise<void> {
  const trees = await listWorktrees(cwd);
  const w = trees.find((x) => x.path === resolve(path));
  if (!w) throw new Error('That folder is not a worktree of this repository.');
  if (w.main) throw new Error('The main checkout cannot be removed.');
  if (w.missing) return void (await git(trees[0].path, ['worktree', 'prune']));
  await git(trees[0].path, ['worktree', 'remove', ...(force ? ['--force'] : []), w.path]);
}
