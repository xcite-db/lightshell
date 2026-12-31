// Looking for a newer lightshell, bringing it in, and starting the server again.
//
// Where a newer one comes from depends on how this one was installed: a git checkout pulls
// from the branch it follows and builds; a copy installed with npm asks the registry. The
// work is done by updater.mjs, a program of its own that outlives this server: it runs the
// commands while the server keeps running, and only when all went well does the server stop
// and the new one start.

import { execFile, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { cannotStart } from './git.js';
import type { ServerMsg, UpdateState } from './protocol.js';

/** lightshell's own folder: the checkout, or the installed package. */
const ROOT = resolve(process.env.LIGHTSHELL_UPDATE_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
const UPDATER = join(dirname(fileURLToPath(import.meta.url)), '..', 'updater.mjs');
/** The exit code that tells whoever watches over the server to start it again. */
export const RESTART_CODE = 75;

interface Step {
  label: string;
  cmd: string;
  args: string[];
  cwd: string;
}

type Found = Pick<UpdateState, 'current' | 'latest' | 'available' | 'notes' | 'blocked'>;

/** One way lightshell gets installed, and so one place newer versions come from. */
interface Source {
  kind: 'git' | 'npm';
  /** Looks for a newer version. */
  find(): Promise<Found>;
  /** The commands that bring it in, to run in order. */
  steps(): Step[];
}

function run(cmd: string, args: string[], cwd: string, timeout = 30_000): Promise<string> {
  return new Promise((done, fail) => {
    execFile(cmd, args, { cwd, timeout, windowsHide: true, shell: process.platform === 'win32' && cmd === 'npm', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
      if (!err) return done(stdout.trim());
      if ((err as { code?: unknown }).code === 'ENOENT') return fail(cannotStart(cwd, `${cmd} is not installed on the server.`));
      fail(new Error(stderr.trim().split('\n').slice(-3).join('\n') || `${cmd} ${args[0]} failed`));
    });
  });
}

const gitSource: Source = {
  kind: 'git',
  async find() {
    const git = (...args: string[]) => run('git', args, ROOT, 60_000);
    const current = await git('rev-parse', '--short', 'HEAD');
    const upstream = await git('rev-parse', '--abbrev-ref', '@{upstream}').catch(() => '');
    if (!upstream) return { current, available: 0, blocked: 'The branch lightshell is on follows no branch of a remote, so there is nowhere to update from.' };
    if (!process.env.LIGHTSHELL_NO_FETCH) await git('fetch', '--quiet');
    const [behind, ahead, notes, changed, latest] = await Promise.all([
      git('rev-list', '--count', 'HEAD..@{upstream}'),
      git('rev-list', '--count', '@{upstream}..HEAD'),
      git('log', '--format=%s', '-n', '20', 'HEAD..@{upstream}'),
      git('status', '--porcelain', '--untracked-files=no'),
      git('rev-parse', '--short', '@{upstream}'),
    ]);
    const available = Number(behind) || 0;
    let blocked: string | undefined;
    if (available && Number(ahead)) blocked = `lightshell's folder has ${ahead} ${ahead === '1' ? 'commit' : 'commits'} of its own that ${upstream} does not have. Bring the two together by hand in ${ROOT}.`;
    else if (available && changed) blocked = `Files in lightshell's folder (${ROOT}) were changed and not committed. Commit or stash them there, then update.`;
    return { current, latest, available, notes: notes ? notes.split('\n') : [], blocked };
  },
  steps: () => [
    { label: 'Pull', cmd: 'git', args: ['pull', '--ff-only'], cwd: ROOT },
    { label: 'Install', cmd: 'npm', args: ['install'], cwd: ROOT },
    { label: 'Build', cmd: 'npm', args: ['run', 'build'], cwd: ROOT },
  ],
};

/** When anything in a folder was last changed; 0 when it is not there. */
function newest(dir: string): number {
  let at = 0;
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      at = Math.max(at, e.isDirectory() ? newest(path) : statSync(path).mtimeMs);
    }
  } catch {
    /* not there */
  }
  return at;
}

/** Whether a checkout's sources were changed after it was last built. */
function stale(): boolean {
  const built = (file: string) => {
    try {
      return statSync(join(ROOT, file)).mtimeMs;
    } catch {
      return 0;
    }
  };
  const [server, web] = [newest(join(ROOT, 'server', 'src')), newest(join(ROOT, 'web', 'src'))];
  return (server > 0 && server > built('server/dist/index.js')) || (web > 0 && web > built('web/dist/index.html'));
}

/** Whether version `a` is newer than `b`: 1.10.0 is newer than 1.9.3. */
export function newer(a: string, b: string): boolean {
  const parts = (v: string) => v.split(/[.+-]/).map((x) => Number(x) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let n = 0; n < 3; n++) if ((x[n] ?? 0) !== (y[n] ?? 0)) return (x[n] ?? 0) > (y[n] ?? 0);
  return false;
}

/**
 * For a lightshell installed with `npm install -g`. Nothing is published on npm yet; this is
 * what will run when it is: the package asks the registry for its newest version.
 */
function npmSource(): Source {
  const pack = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { name: string; version: string };
  return {
    kind: 'npm',
    async find() {
      const current = pack.version;
      const latest = await run('npm', ['view', pack.name, 'version'], homedir());
      // A package inside another project's node_modules is that project's to update.
      const global = await run('npm', ['root', '-g'], homedir()).catch(() => '');
      const blocked = global && ROOT.startsWith(resolve(global) + sep) ? undefined : `This lightshell is a dependency of the project around ${ROOT}. Update it there.`;
      return { current, latest, available: newer(latest, current) ? 1 : 0, notes: [], blocked };
    },
    steps: () => [{ label: 'Install', cmd: 'npm', args: ['install', '-g', `${pack.name}@latest`], cwd: homedir() }],
  };
}

function source(): Source | undefined {
  if (existsSync(join(ROOT, '.git'))) return gitSource;
  if (ROOT.split(sep).includes('node_modules') && existsSync(join(ROOT, 'package.json'))) return npmSource();
  return undefined;
}

interface Status {
  id?: string;
  what?: 'update' | 'build' | 'restart';
  state?: 'running' | 'failed' | 'restarting' | 'done';
  step?: string;
  n?: number;
  of?: number;
  text?: string;
  at?: number;
}

export class Updater {
  private readonly dir: string;
  private readonly from = source();
  /**
   * Whether something starts the server again when it stops. systemd names the process it started
   * in SYSTEMD_EXEC_PID; programs started from a desktop session inherit systemd's other variables,
   * so those say nothing. Anything else that watches over it sets LIGHTSHELL_SUPERVISED=1.
   */
  private readonly supervised = process.env.LIGHTSHELL_SUPERVISED ? process.env.LIGHTSHELL_SUPERVISED !== '0' : process.env.SYSTEMD_EXEC_PID === String(process.pid);
  private found?: Found;
  private error?: string;
  private checked?: number;
  private looking?: Promise<void>;
  private running?: UpdateState['running'];
  private last?: UpdateState['last'];
  private waiting = false;
  /** Called when an update or restart that was started did not go through. */
  onFail?: () => void;

  constructor(
    dataDir: string,
    private readonly version: string,
    private readonly broadcast: (m: ServerMsg) => void,
    /** Stops the server with this exit code. */
    private readonly leave: (code: number) => void,
  ) {
    this.dir = join(dataDir, 'update');
    // A server started by an update says so to whoever was waiting for it.
    const s = this.status();
    if (s.state === 'restarting' && Date.now() - (s.at ?? 0) < 10 * 60_000) {
      this.last = { ok: true, at: Date.now(), text: s.what === 'restart' ? 'lightshell was restarted.' : s.what === 'build' ? 'lightshell was built and restarted.' : 'lightshell was updated and restarted.' };
      writeFileSync(join(this.dir, 'status.json'), JSON.stringify({ ...s, state: 'done' }));
    }
  }

  private status(): Status {
    try {
      return JSON.parse(readFileSync(join(this.dir, 'status.json'), 'utf8')) as Status;
    } catch {
      return {};
    }
  }

  private logTail(): string {
    try {
      const text = readFileSync(join(this.dir, 'update.log'), 'utf8');
      return text.length > 6000 ? `…${text.slice(-6000)}` : text;
    } catch {
      return '';
    }
  }

  state(): UpdateState {
    return {
      install: this.from?.kind ?? 'none',
      version: this.version,
      available: 0,
      stale: (this.from?.kind === 'git' && stale()) || undefined,
      ...this.found,
      error: this.error,
      checked: this.checked,
      supervised: this.supervised || undefined,
      running: this.running,
      last: this.last,
      waiting: this.waiting || undefined,
    };
  }

  /** Looks for a newer version, unless one was looked for in the last ten minutes. */
  async check(fresh = false): Promise<UpdateState> {
    if (!this.from || this.running) return this.state();
    if (!fresh && this.checked && Date.now() - this.checked < 10 * 60_000) return this.state();
    this.looking ??= this.from
      .find()
      .then(
        (found) => {
          this.found = found;
          this.error = undefined;
        },
        (err: unknown) => {
          this.error = err instanceof Error ? err.message : String(err);
        },
      )
      .finally(() => {
        this.checked = Date.now();
        this.looking = undefined;
      });
    await this.looking;
    return this.state();
  }

  /** Starts the updater. It answers once that is on its way; the rest is told to everyone as it goes. */
  async start(restartOnly: boolean, build = false): Promise<void> {
    if (this.running) throw new Error('An update is on its way already.');
    let steps: Step[] = [];
    // Building what is there: for a checkout whose sources were changed by hand.
    if (build) steps = [{ label: 'Build', cmd: 'npm', args: ['run', 'build'], cwd: ROOT }];
    else if (!restartOnly) {
      if (!this.from) throw new Error('This lightshell is neither a git checkout nor installed with npm, so it cannot update itself.');
      const s = await this.check(true);
      if (s.error) throw new Error(s.error);
      if (s.blocked) throw new Error(s.blocked);
      if (!s.available) throw new Error('This is the newest version already.');
      steps = this.from.steps();
    }
    mkdirSync(this.dir, { recursive: true });
    const id = `${Date.now()}`;
    const log = join(this.dir, 'update.log');
    const copy = join(this.dir, 'updater.mjs');
    copyFileSync(UPDATER, copy);
    writeFileSync(log, build ? `Building lightshell in ${ROOT}\n` : restartOnly ? '' : `Updating lightshell in ${ROOT}\n`);
    writeFileSync(join(this.dir, 'status.json'), JSON.stringify({ id, state: 'running', step: 'Starting', at: Date.now() }));
    writeFileSync(
      join(this.dir, 'job.json'),
      JSON.stringify({
        id,
        what: build ? 'build' : restartOnly ? 'restart' : 'update',
        steps,
        log,
        status: join(this.dir, 'status.json'),
        serverLog: join(this.dir, 'server.log'),
        pid: process.pid,
        supervised: this.supervised,
        // The same program with the same options, from the same folder.
        start: { cmd: process.execPath, args: [...process.execArgv, ...process.argv.slice(1)], cwd: process.cwd() },
      }),
    );
    const child = spawn(process.execPath, [copy, join(this.dir, 'job.json')], { cwd: homedir(), detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => undefined);
    child.unref();
    this.running = { step: 'Starting', log: '' };
    this.last = undefined;
    this.tell();
    const began = Date.now();
    const timer = setInterval(() => {
      const s = this.status();
      if (s.id !== id) return;
      if (s.state === 'failed' || (s.state === 'running' && s.step === 'Starting' && Date.now() - began > 20_000)) {
        clearInterval(timer);
        this.running = undefined;
        this.checked = undefined;
        this.last = { ok: false, at: Date.now(), text: s.text ?? 'The updater did not start.', log: this.logTail() };
        this.onFail?.();
        return this.tell();
      }
      this.running = { step: s.state === 'restarting' ? 'Restarting' : (s.step ?? 'Starting'), n: s.n, of: s.of, log: this.logTail(), restarting: s.state === 'restarting' || undefined };
      this.tell();
      if (s.state !== 'restarting') return;
      clearInterval(timer);
      // Let the browsers hear it before the line goes quiet.
      setTimeout(() => this.leave(this.supervised ? RESTART_CODE : 0), 300);
    }, 500);
  }

  /** Says that a restart is waiting for the agents to finish, or no longer is. */
  wait(on: boolean): void {
    if (this.waiting === on) return;
    this.waiting = on;
    this.tell();
  }

  private tell(): void {
    this.broadcast({ type: 'update', state: this.state() });
  }
}

/** Something that changes whenever the built web client does. */
export function buildOf(webDir: string, version: string): string {
  try {
    return `${version}-${Math.round(statSync(join(webDir, 'index.html')).mtimeMs)}`;
  } catch {
    return version;
  }
}
