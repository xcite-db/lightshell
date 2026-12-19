// What has changed in a project's git repository, for Changes tabs.
// Read-only: it lists changed files and shows their differences.

import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { GitFile } from './protocol.js';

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
