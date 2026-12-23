// Running a project's tests and remembering how they went, by checkout.
//
// The result is what the server saw: the command's exit code and the end of what it printed,
// with the commit the checkout was at. It is kept in memory only; a result says nothing once the
// checkout has moved on, which is shown as such.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitHead, gitSummary } from './git.js';
import type { WorkTest } from './protocol.js';

const TAIL_CHARS = 20_000;
const LIMIT_MS = 30 * 60_000;

/** The command a project's tests are most likely run with, from the files in its folder. */
export function guessTest(root: string): string | undefined {
  const has = (name: string) => existsSync(join(root, name));
  try {
    if (has('package.json')) {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
      if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) return 'npm test';
    }
  } catch {
    /* not a package file after all */
  }
  if (has('Cargo.toml')) return 'cargo test';
  if (has('go.mod')) return 'go test ./...';
  if (has('pytest.ini') || has('pyproject.toml') || has('tox.ini')) return 'pytest';
  try {
    if (has('Makefile') && /^test:/m.test(readFileSync(join(root, 'Makefile'), 'utf8'))) return 'make test';
  } catch {
    /* unreadable */
  }
  if (has('CMakeLists.txt') && has('build')) return 'ctest --test-dir build';
  return undefined;
}

/** Where a checkout stands, to tell later whether it has moved on: its commit and which files are changed. */
async function standing(dir: string): Promise<{ head?: string; dirty: number; sig: string }> {
  const head = (await gitHead(dir))?.sha;
  const files = await gitSummary(dir).then(
    (s) => s.files.filter((f) => !/(^|\/)\.lightshell\//.test(f.path)).map((f) => `${f.status} ${f.path}`),
    () => [] as string[],
  );
  return { head: head?.slice(0, 10), dirty: files.length, sig: `${head ?? ''}\n${files.sort().join('\n')}` };
}

interface Run {
  child: ChildProcess;
  command: string;
  since: number;
  stopped: boolean;
}

type Last = NonNullable<WorkTest['last']> & { command: string; sig: string };

export class TestRuns {
  private runs = new Map<string, Run>();
  private last = new Map<string, Last>();

  /** Starts the tests of a checkout. `done` is called when they are over, with how they went. */
  start(dir: string, command: string, done: (last: NonNullable<WorkTest['last']>) => void): void {
    if (this.runs.has(dir)) throw new Error('The tests are already running there.');
    const child = spawn(command, { cwd: dir, shell: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'dumb' } });
    const run: Run = { child, command, since: Date.now(), stopped: false };
    this.runs.set(dir, run);
    let out = '';
    const take = (d: Buffer) => {
      out = (out + d.toString('utf8')).slice(-TAIL_CHARS * 2);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    const limit = setTimeout(() => {
      out += '\n(stopped: the tests ran for more than half an hour)';
      this.kill(run);
    }, LIMIT_MS);
    let over = false;
    const end = (exit: number | null, error?: string) => {
      if (over) return;
      over = true;
      clearTimeout(limit);
      if (this.runs.get(dir) === run) this.runs.delete(dir);
      // eslint-disable-next-line no-control-regex
      const tail = (out + (error ? `\n${error}` : '') + (run.stopped ? '\n(stopped)' : '')).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n?/g, '\n').slice(-TAIL_CHARS).trim();
      void standing(dir).then((at) => {
        const last: Last = { ok: exit === 0 && !run.stopped, exit, ms: Date.now() - run.since, at: Date.now(), head: at.head, dirty: at.dirty, tail, command, sig: at.sig };
        this.last.set(dir, last);
        const { command: _c, sig: _s, ...plain } = last;
        done(plain);
      });
    };
    child.on('error', (err) => end(null, err.message));
    child.on('close', (code) => end(code));
  }

  private kill(run: Run): void {
    run.stopped = true;
    try {
      // The whole group: a test runner's own children too.
      if (process.platform !== 'win32' && run.child.pid) process.kill(-run.child.pid, 'SIGTERM');
      else run.child.kill();
    } catch {
      run.child.kill();
    }
  }

  stop(dir: string): void {
    const run = this.runs.get(dir);
    if (run) this.kill(run);
  }

  stopAll(): void {
    for (const run of this.runs.values()) this.kill(run);
  }

  /** The folders something is known about. */
  dirs(): string[] {
    return [...new Set([...this.runs.keys(), ...this.last.keys()])];
  }

  async state(dir: string, command: string): Promise<WorkTest> {
    const run = this.runs.get(dir);
    const last = this.last.get(dir);
    if (!last) return { dir, command: run?.command ?? command, running: run?.since };
    const { command: ran, sig, ...plain } = last;
    const now = await standing(dir);
    return { dir, command: run?.command ?? ran, running: run?.since, last: { ...plain, stale: now.sig !== sig || undefined } };
  }
}
