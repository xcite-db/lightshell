// End-to-end smoke test: starts a real server on a temporary data directory,
// drives it over WebSocket, restarts it and checks that everything is still there.
//
//   npm test

import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { get as httpsGet } from 'node:https';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeProgress } from '../src/work.js';
import { WebSocket } from 'ws';
import { findBrowser, profileFor, snapOf } from '../src/browser.js';
import { gitSnapshot } from '../src/git.js';
import { commandDirs, stepOf, Trail } from '../src/where.js';
import { parseStty } from '../src/tty.js';
import { forWindowsBash } from '../src/shell.js';
import { commitPrompt, turnsOf, withIssue } from '../src/suggest.js';
import { Lan, normalMac, parseProcArp, parseProcRoutes, subnetOf, type Found } from '../src/lan.js';
import { isLoopback, isNearby, parseTrusted } from '../src/net.js';
import type { Store } from '../src/store.js';
import { setValue } from '../src/jsontext.js';
import { FAKE_CLIENT, FakeXcite } from './fake-xcitedb.js';
import { selfSigned } from '../src/selfsign.js';
import type { ClientMsg, CommandRec, ArchivedProject, ProjectView, ServerMsg } from '../src/protocol.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = mkdtempSync(join(tmpdir(), 'lightshell-test-'));
const port = 17433 + Math.floor(Math.random() * 500);
/**
 * Removes a folder the checks are done with. On Windows a folder that a process which is just
 * ending still has open cannot be removed at once: it is tried again for a while, and a folder
 * that still will not go is left behind rather than failing the checks over it.
 */
function clear(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (err) {
    console.log(`     (left behind: ${dir}: ${err instanceof Error ? err.message : String(err)})`);
  }
}
const windows = process.platform === 'win32';
/** A folder in the one form it has: on Windows git gives the long name of what the system's temporary folder gives a short name for. */
const real = (dir: string): string => {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
};
const isPowerShell = /powershell|pwsh/i.test(process.env.LIGHTSHELL_SHELL ?? '');

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `\n     ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
}

interface Server {
  proc: ChildProcess;
  token: string;
}

/** Every server started here, so that none outlives a run that fails half-way. */
const started = new Set<ChildProcess>();

function startServer(extra: string[] = []): Promise<Server> {
  return new Promise((resolve, reject) => {
    const proc = fork(join(here, '..', 'src', 'index.ts'), ['--port', String(port), '--data', dataDir, ...extra], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
    });
    let out = '';
    proc.stdout!.on('data', (d) => (out += d));
    proc.on('message', (m) => {
      if (m !== 'ready') return;
      // stdout may trail the IPC message slightly.
      setTimeout(() => {
        const token = /#token=(\S+)/.exec(out)?.[1];
        if (token) resolve({ proc, token });
        else reject(new Error(`no token in server output:\n${out}`));
      }, 100);
    });
    started.add(proc);
    proc.once('exit', () => started.delete(proc));
    proc.on('error', reject);
    proc.on('exit', (code) => reject(new Error(`server exited early (${code})`)));
  });
}

function stopServer(s: Server): Promise<void> {
  return new Promise((resolve) => {
    s.proc.removeAllListeners('exit');
    s.proc.on('exit', () => resolve());
    s.proc.send('stop');
  });
}

class Client {
  projects: ProjectView[] = [];
  archived: ArchivedProject[] = [];
  ws!: WebSocket;
  private waiters: { test: (m: ServerMsg) => boolean; resolve: (m: ServerMsg) => void }[] = [];
  /** Live output keyed by sequence number, for the tab named in watch. */
  output = new Map<number, string>();
  watch = '';

  async connect(token: string): Promise<void> {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((res, rej) => {
      this.ws.once('open', res);
      this.ws.once('error', rej);
    });
    this.ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString()) as ServerMsg;
      if (m.type === 'projects') [this.projects, this.archived] = [m.projects, m.archived];
      if (m.type === 'output' && m.tab === this.watch) this.output.set(m.seq, (this.output.get(m.seq) ?? '') + m.data);
      if (m.type === 'error') console.log(`     server error: ${m.message}`);
      this.waiters = this.waiters.filter((w) => {
        if (!w.test(m)) return true;
        w.resolve(m);
        return false;
      });
    });
    this.send({ type: 'auth', token });
    await this.wait((m) => m.type === 'projects');
  }

  send(m: ClientMsg): void {
    this.ws.send(JSON.stringify(m));
  }

  /** Hands every message to `fn` until the returned function is called. */
  tap(fn: (m: ServerMsg) => void): () => void {
    const on = (raw: { toString(): string }) => fn(JSON.parse(raw.toString()) as ServerMsg);
    this.ws.on('message', on);
    return () => void this.ws.off('message', on);
  }

  wait<T extends ServerMsg = ServerMsg>(test: (m: ServerMsg) => boolean, ms = 30_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for a server message')), ms);
      this.waiters.push({
        test,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m as T);
        },
      });
    });
  }

  async run(proj: string, tab: string, text: string): Promise<{ cmd: CommandRec; out: string }> {
    const done = this.wait<Extract<ServerMsg, { type: 'cmdEnd' }>>(
      (m) => m.type === 'cmdEnd' && m.tab === tab,
    );
    // The server announces the project list right after every command end.
    const settled = this.wait((m) => m.type === 'projects');
    if (this.watch !== tab) {
      this.watch = tab;
      this.output.clear();
    }
    this.send({ type: 'run', proj, tab, text });
    const { cmd } = await done;
    await settled.then(() => this.wait((m) => m.type === 'projects', 2000)).catch(() => undefined);
    return { cmd, out: clean(this.output.get(cmd.seq) ?? '') };
  }

  close(): void {
    this.ws.close();
  }
}

/** Strips terminal escape sequences and normalises line ends. */
function clean(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '')
    .trim();
}

async function main(): Promise<void> {
  // GitHub is played by a script, so nothing here reaches the real one.
  const fakeGh = process.platform !== 'win32';
  if (fakeGh) {
    process.env.LIGHTSHELL_GH = join(here, 'fake-gh.mjs');
    process.env.FAKE_GH_DIR = join(dataDir, 'github');
  }
  process.env.LIGHTSHELL_NO_FETCH = '1';
  // So is XCiteDB, by a small server here; and bun, which would fetch its client, by a script that notes what it was asked.
  const xcitedb = await new FakeXcite().start();
  process.env.LIGHTSHELL_XCITEDB_URL = xcitedb.url;
  process.env.LIGHTSHELL_VERCEL = join(here, 'fake-vercel.mjs');
  process.env.FAKE_VERCEL_FILE = join(dataDir, 'vercel.json');
  process.env.FAKE_VERCEL_URL = xcitedb.url;
  if (!windows) {
    const bin = join(dataDir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\n[ -f fail ] && { echo "error: no network" >&2; exit 1; }\necho "$@" > bun-asked\n');
    chmodSync(join(bin, 'bun'), 0o755);
    process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
  }
  // lightshell's own folder is played by a small checkout, so updating it changes nothing real.
  const selfUp = join(dataDir, 'self-upstream');
  const selfDir = join(dataDir, 'self');
  const selfGit = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  const canUpdate = process.platform !== 'win32';
  if (canUpdate) {
    mkdirSync(selfUp, { recursive: true });
    selfGit(selfUp, 'init', '--quiet', '-b', 'main');
    writeFileSync(join(selfUp, 'package.json'), JSON.stringify({ name: 'self', version: '1.0.0', private: true, scripts: { build: 'node -e "process.exit(require(\'fs\').existsSync(\'broken\')?1:0)"' } }));
    writeFileSync(join(selfUp, 'notes.txt'), 'one\n');
    selfGit(selfUp, 'add', '-A');
    selfGit(selfUp, 'commit', '--quiet', '-m', 'first');
    selfGit(dataDir, 'clone', '--quiet', selfUp, selfDir);
    process.env.LIGHTSHELL_UPDATE_ROOT = selfDir;
    // As under systemd: the server leaves, and is not started again by the updater.
    process.env.LIGHTSHELL_SUPERVISED = '1';
  }
  // A second agent beside Claude, which answers by itself.
  process.env.LIGHTSHELL_AGENTS = join(here, 'echo-agent.ts');
  // Codex is played by a script that prints what the real one prints.
  if (process.platform !== 'win32') process.env.LIGHTSHELL_CODEX = join(here, 'fake-codex.mjs');
  if (process.platform !== 'win32') {
    process.env.LIGHTSHELL_CLAUDE = join(here, 'fake-claude.mjs');
    process.env.FAKE_CLAUDE_DIR = mkdtempSync(join(tmpdir(), 'lightshell-fake-claude-'));
    // A Console sign-in, which Claude Code uses when the subscription's has expired.
    process.env.ANTHROPIC_CONFIG_DIR = process.env.FAKE_CLAUDE_DIR;
    mkdirSync(join(process.env.FAKE_CLAUDE_DIR, 'credentials'));
    writeFileSync(join(process.env.FAKE_CLAUDE_DIR, 'credentials', 'default.json'), '{}');
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
  }
  // Where an agent works, told from its commands.
  {
    const at = resolve(tmpdir(), 'r');
    const dirs = (command: string) => commandDirs(command, at).map((x) => `${relative(at, x.dir).split('\\').join('/')}${x.sure ? '!' : ''}`).join();
    const full = resolve(tmpdir(), 'other');
    check('the folders a command goes to are read from it', dirs(`cd "${full}" && make; git -C sub log`) === '../other!,../other/sub!' && dirs('cd a; (cd b && ls)') === 'a,a/b', [dirs(`cd "${full}" && make; git -C sub log`), dirs('cd a; (cd b && ls)')]);
    check('but not from text it writes, or names only the shell knows', dirs("cat > x <<'E'\ncd /nope\nE\necho cd /no; cd $X; cd -") === '', dirs("cat > x <<'E'\ncd /nope\nE\necho cd /no; cd $X; cd -"));
    const trail = new Trail();
    check('a look at another checkout is not moving there; several steps or a written file are', !trail.step('a', false) && !trail.step('a', false) && trail.step('a', false) === 'a' && !trail.step('b', false) && trail.step('b', true) === 'b' && stepOf('Read', { file_path: full }, at) === undefined);
  }

  let server = await startServer();
  let c = new Client();

  // A wrong token is rejected.
  const bad = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((res) => bad.once('open', res));
  const closed = new Promise<number>((res) => bad.once('close', (code) => res(code)));
  bad.send(JSON.stringify({ type: 'auth', token: 'wrong' }));
  check('wrong token is refused', (await closed) === 4401);

  await c.connect(server.token);
  check('starts with no projects', c.projects.length === 0);

  c.send({ type: 'createProject', name: 'demo', root: dataDir });
  await c.wait((m) => m.type === 'projects' && m.projects.length === 1 && m.projects[0].tabs.length === 1);
  const proj = c.projects[0].id;
  check('project created with one tab, its tasks', c.projects[0].name === 'demo' && c.projects[0].tabs[0].type === 'work' && c.projects[0].tabs[0].title === 'tasks', c.projects[0].tabs);
  /** Puts a shell tab in the place of the Tasks tab a new project has. */
  const shellFirst = async (id: string): Promise<string> => {
    const tabs = () => c.projects.find((p) => p.id === id)!.tabs;
    const first = tabs()[0].id;
    c.send({ type: 'createTab', proj: id });
    await c.wait((m) => m.type === 'projects' && m.projects.some((p) => p.id === id && p.tabs.length === 2));
    c.send({ type: 'closeTab', proj: id, tab: first });
    await c.wait((m) => m.type === 'projects' && m.projects.some((p) => p.id === id && p.tabs.length === 1));
    return tabs()[0].id;
  };
  const tab1 = await shellFirst(proj);

  c.send({ type: 'openTab', proj, tab: tab1 });
  await c.wait((m) => m.type === 'history');
  c.watch = tab1;

  const echo = await c.run(proj, tab1, 'echo hello-lightshell');
  check('echo output', echo.out === 'hello-lightshell', echo.out);
  check('echo exit code 0', echo.cmd.exit === 0, echo.cmd);

  if (isPowerShell) {
    const v = await c.run(proj, tab1, '$lsvar = "kept"');
    check('assignment prints nothing', v.out === '', v.out);
    const v2 = await c.run(proj, tab1, 'Write-Output "v=$lsvar"');
    check('variables persist between commands', v2.out === 'v=kept', v2.out);
    const fail = await c.run(proj, tab1, 'cmd /c exit 3');
    check('exit code is captured', fail.cmd.exit === 3, fail.cmd);
    const multi = await c.run(proj, tab1, 'foreach ($i in 1..3) {\n  Write-Output "n$i"\n}');
    check('multi-line command', multi.out === 'n1\nn2\nn3', multi.out);
  } else {
    const v = await c.run(proj, tab1, 'export LSVAR=kept; lsfn() { echo "fn:$1"; }; alias lsal="echo aliased"');
    check('export prints nothing', v.out === '', v.out);
    const v2 = await c.run(proj, tab1, 'echo "v=$LSVAR"; lsfn x');
    check('variables and functions persist', v2.out === 'v=kept\nfn:x', v2.out);
    const al = await c.run(proj, tab1, 'lsal');
    check('aliases work', al.out === 'aliased', al.out);
    const fail = await c.run(proj, tab1, '(exit 3)');
    check('exit code is captured', fail.cmd.exit === 3, fail.cmd);
    const prev = await c.run(proj, tab1, 'echo "prev=$?"');
    check('$? of the previous command is visible', prev.out === 'prev=3', prev.out);
    const multi = await c.run(proj, tab1, 'for i in 1 2 3; do\n  echo "n$i"\ndone');
    check('multi-line command', multi.out === 'n1\nn2\nn3', multi.out);
    const syn = await c.run(proj, tab1, 'if then fi (');
    check('syntax error is reported, shell survives', /syntax error/.test(syn.out) && syn.cmd.exit !== 0, syn);
    const tty = await c.run(proj, tab1, '[ -t 1 ] && echo tty || echo notty');
    check('stdout is a terminal', tty.out === 'tty', tty.out);
    const color = await c.run(proj, tab1, "printf '\\033[31mred\\033[0m\\n'");
    check('colours pass through', (c.output.get(color.cmd.seq) ?? '').includes('\x1b[31m'), c.output.get(color.cmd.seq));
  }

  // A program named the Windows way runs in Git Bash, which would drop the backslashes.
  check('bash on Windows: .\\prog is written with slashes', forWindowsBash('.\\prog.exe -a b\\c') === './prog.exe -a b\\c' && forWindowsBash(' ..\\x\\p.cmd') === ' ../x/p.cmd');
  check('bash on Windows: a drive path is written with slashes', forWindowsBash('C:\\dir\\prog.exe; echo a\\b') === 'C:/dir/prog.exe; echo a\\b');
  check('bash on Windows: other commands are left alone', forWindowsBash('echo .\\prog "C:\\x"') === 'echo .\\prog "C:\\x"' && forWindowsBash('./prog') === './prog');
  if (windows) {
    const progDir = mkdtempSync(join(tmpdir(), 'ls-prog-'));
    writeFileSync(join(progDir, 'hello.cmd'), '@echo off\r\necho ran-%1\r\n');
    const ran = await c.run(proj, tab1, `${join(progDir, 'hello.cmd')} ok`);
    check('a program is run by its Windows path', ran.out.includes('ran-ok') && ran.cmd.exit === 0, ran);
    rmSync(progDir, { recursive: true, force: true });
  }

  // Keyboard input reaches a running command.
  const readCmd = isPowerShell ? '$l = Read-Host; Write-Output "got:$l"' : 'read l; echo "got:$l"';
  const started = c.wait((m) => m.type === 'cmdStart');
  const readDone = c.wait<Extract<ServerMsg, { type: 'cmdEnd' }>>((m) => m.type === 'cmdEnd');
  c.send({ type: 'run', proj, tab: tab1, text: readCmd });
  await started;
  await new Promise((r) => setTimeout(r, 800));
  c.send({ type: 'input', proj, tab: tab1, data: 'typed\r' });
  const readEnd = await readDone;
  check('stdin reaches the command', clean(c.output.get(readEnd.cmd.seq) ?? '').includes('got:typed'), c.output.get(readEnd.cmd.seq));

  // How a running command reads its keyboard is told from its terminal.
  check('stty: a password prompt', parseStty('speed 38400 baud; rows 40;\nicanon iexten -echo echoe echok') === 'hidden');
  check('stty: single keys', parseStty('isig -icanon -iexten -echo echoe') === 'keys');
  check('stty: plain lines', parseStty('isig icanon iexten echo echoe -echoprt') === 'line');
  if (process.platform !== 'win32' && !isPowerShell) {
    type Mode = Extract<ServerMsg, { type: 'ttyMode' }>;
    // A password is asked for: echo goes off, and comes back.
    const hid = c.wait<Mode>((m) => m.type === 'ttyMode' && m.mode === 'hidden');
    const passDone = c.wait<Extract<ServerMsg, { type: 'cmdEnd' }>>((m) => m.type === 'cmdEnd');
    c.send({ type: 'run', proj, tab: tab1, text: 'read -s -p "Password: " pw; echo; echo "len:${#pw}"; read l' });
    const hidden = await hid;
    const back = c.wait<Mode>((m) => m.type === 'ttyMode' && m.mode === 'line');
    c.send({ type: 'input', proj, tab: tab1, data: 'hunter2\r' });
    await back;
    c.send({ type: 'input', proj, tab: tab1, data: '\r' });
    const passEnd = await passDone;
    const passOut = clean(c.output.get(passEnd.cmd.seq) ?? '');
    check('a password prompt is noticed, and its end', hidden.seq === passEnd.cmd.seq);
    check('a hidden password reaches the command and is not echoed', passOut.includes('len:7') && !passOut.includes('hunter2'), passOut);

    // A program that reads single keys gets a terminal, which starts from what it printed.
    const keyed = c.wait<Mode>((m) => m.type === 'ttyMode' && m.mode === 'keys');
    const keysDone = c.wait<Extract<ServerMsg, { type: 'cmdEnd' }>>((m) => m.type === 'cmdEnd');
    c.send({ type: 'run', proj, tab: tab1, text: 'echo banner; read -n 1 -s k; echo "key:$k"' });
    const keys = await keyed;
    check('a program reading single keys is noticed', (keys.replay ?? '').includes('banner'), keys.replay);
    c.send({ type: 'input', proj, tab: tab1, data: 'x' });
    const keysEnd = await keysDone;
    check('a single key reaches it without Enter', clean(c.output.get(keysEnd.cmd.seq) ?? '').includes('key:x'));

    // Asked for by the person.
    const asked = c.wait<Mode>((m) => m.type === 'ttyMode' && m.mode === 'keys');
    const catDone = c.wait<Extract<ServerMsg, { type: 'cmdEnd' }>>((m) => m.type === 'cmdEnd');
    const catStart = c.wait((m) => m.type === 'cmdStart');
    c.send({ type: 'run', proj, tab: tab1, text: 'echo first; cat' });
    await catStart;
    await new Promise((r) => setTimeout(r, 400));
    c.send({ type: 'keys', proj, tab: tab1 });
    check('a terminal can be asked for', ((await asked).replay ?? '').includes('first'));
    c.send({ type: 'input', proj, tab: tab1, data: '\x04' });
    await catDone;

    // A shell inside the tab, as over ssh: its own history and line editing answer the keys.
    const nested = c.wait<Mode>((m) => m.type === 'ttyMode' && m.mode === 'keys');
    const nestedDone = c.wait<Extract<ServerMsg, { type: 'cmdEnd' }>>((m) => m.type === 'cmdEnd');
    c.send({ type: 'run', proj, tab: tab1, text: 'HISTFILE= bash --norc' });
    await nested;
    const type = async (data: string) => {
      c.send({ type: 'input', proj, tab: tab1, data });
      await new Promise((r) => setTimeout(r, 300));
    };
    await type('echo "hist-$((6*7))"\r');
    await type('true\r');
    await type('\x1b[A\x1b[A\r'); // up, up, Enter: the first command again
    await type('\x12hist-\r'); // Ctrl+R finds it too
    await type('exit\r');
    const nestedEnd = await nestedDone;
    const said = clean(c.output.get(nestedEnd.cmd.seq) ?? '').split('\n').filter((l) => l.trim() === 'hist-42').length;
    check('arrow keys and Ctrl+R reach the inner shell\'s history', said === 3, c.output.get(nestedEnd.cmd.seq));
    const after = await c.run(proj, tab1, 'echo still-here');
    check('the shell goes on after a command that had a terminal', clean(c.output.get(after.cmd.seq) ?? '').includes('still-here'));
  }

  // Ctrl+C stops a running command.
  const sleepStart = c.wait((m) => m.type === 'cmdStart');
  const sleepDone = c.wait<Extract<ServerMsg, { type: 'cmdEnd' }>>((m) => m.type === 'cmdEnd');
  c.send({ type: 'run', proj, tab: tab1, text: isPowerShell ? 'Start-Sleep 60' : 'sleep 60' });
  await sleepStart;
  await new Promise((r) => setTimeout(r, 800));
  const t0 = Date.now();
  c.send({ type: 'interrupt', proj, tab: tab1 });
  await sleepDone;
  check('interrupt stops the command', Date.now() - t0 < 5000);

  // cd is remembered.
  const sub = isPowerShell ? 'New-Item -ItemType Directory sub | Out-Null; Set-Location sub' : 'mkdir sub && cd sub';
  await c.run(proj, tab1, sub);
  const cwdNow = c.projects[0].tabs[0].cwd;
  check('cwd follows cd', /sub$/.test(cwdNow), cwdNow);

  // A second tab is independent.
  c.send({ type: 'createTab', proj, title: 'second' });
  await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 2);
  const tab2 = c.projects[0].tabs[1].id;
  const other = await c.run(proj, tab2, isPowerShell ? 'Write-Output "v=$lsvar"' : 'echo "v=$LSVAR"');
  check('tabs have separate shells', other.out === 'v=', other.out);

  // A command still running when the server stops.
  const longStart = c.wait((m) => m.type === 'cmdStart');
  c.send({ type: 'run', proj, tab: tab2, text: isPowerShell ? 'Write-Output before; Start-Sleep 60' : 'echo before; sleep 60' });
  await longStart;
  await new Promise((r) => setTimeout(r, 1000));

  c.close();
  await stopServer(server);

  // ---- a password is set while the server is down ----
  const setPassword = (password: string) =>
    new Promise<number | null>((res) => {
      const p = fork(join(here, '..', 'src', 'index.ts'), ['--data', dataDir, '--set-password'], {
        execArgv: ['--import', 'tsx'],
        stdio: 'ignore',
        env: { ...process.env, LIGHTSHELL_PASSWORD: password },
      });
      p.on('exit', res);
    });
  check('a short password is refused', (await setPassword('short')) === 1);
  check('a password can be set', (await setPassword('correct horse battery')) === 0);
  const oldToken = server.token;

  // ---- which clients may use plain HTTP ----
  const nics = {
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '', internal: true, cidr: '127.0.0.1/8' }],
    eth0: [
      { address: '192.168.86.26', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: '192.168.86.26/24' },
      { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '', internal: false, cidr: 'fe80::1/64', scopeid: 2 },
    ],
    vpn: [{ address: '100.101.102.103', netmask: '255.255.255.255', family: 'IPv4', mac: '', internal: false, cidr: '100.101.102.103/32' }],
  } as Parameters<typeof isNearby>[2];
  const near = (a: string, trust = '') => isNearby(a, parseTrusted(trust), nics);
  check(
    'this computer and its own network count as nearby',
    near('127.0.0.1') && near('::1') && near('::ffff:127.0.0.1') && near('192.168.86.77') && near('::ffff:192.168.86.77') && near('fe80::abcd%eth0') && near('100.101.102.103'),
  );
  check(
    'other networks do not, private ranges included',
    !near('8.8.8.8') && !near('192.168.87.5') && !near('10.0.0.5') && !near('100.101.102.104') && !near('2001:db8::1') && !near(''),
  );
  check('a trusted network counts as nearby', near('100.101.102.104', '100.64.0.0/10') && near('10.0.0.5', '8.8.4.4, 10.0.0.0/8') && !near('8.8.8.8', '100.64.0.0/10'));

  // ---- which networks other computers may connect on ----
  check('only this computer itself counts as local', isLoopback('127.0.0.1') && isLoopback('::ffff:127.0.0.5') && isLoopback('::1') && !isLoopback('192.168.86.31') && !isLoopback(undefined));
  const procRoute =
    'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n' +
    'wlp5s0\t00000000\t0156A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0\n' +
    'docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n' +
    'wlp5s0\t0056A8C0\t00000000\t0001\t0\t0\t600\t00FFFFFF\t0\t0\t0\n';
  const procArp =
    'IP address       HW type     Flags       HW address            Mask     Device\n' +
    '192.168.86.1     0x1         0x2         A4:11:22:33:44:55     *        wlp5s0\n' +
    '192.168.86.9     0x1         0x0         00:00:00:00:00:00     *        wlp5s0\n';
  const routes = parseProcRoutes(procRoute);
  check(
    'the default gateway and its hardware address are read',
    routes.length === 1 && routes[0].dev === 'wlp5s0' && routes[0].gateway === '192.168.86.1' && parseProcArp(procArp, '192.168.86.1', 'wlp5s0') === 'a4:11:22:33:44:55' && parseProcArp(procArp, '192.168.86.9', 'wlp5s0') === undefined,
    routes,
  );
  check('hardware addresses are compared in one form', normalMac('0:1C:b3:4:5:6') === '00:1c:b3:04:05:06' && normalMac('A4-11-22-33-44-55') === 'a4:11:22:33:44:55' && normalMac('(incomplete)') === undefined && subnetOf('192.168.86.31', '255.255.255.0') === '192.168.86.0/24');
  {
    const meta = new Map<string, unknown>();
    const fake = { getMeta: (k: string) => meta.get(k), putMeta: async (k: string, v: unknown) => void meta.set(k, JSON.parse(JSON.stringify(v))) } as unknown as Store;
    const home: Found = { id: 'gw:a4:11:22:33:44:55', name: 'Home', address: '192.168.86.31', subnet: '192.168.86.0/24' };
    const cafe: Found = { id: 'gw:0e:00:00:00:00:01', name: 'Cafe', address: '192.168.86.31', subnet: '192.168.86.0/24' };
    let here: Found[] = [home];
    let password = false;
    const listening: string[] = [];
    const make = () =>
      new Lan({
        store: fake,
        hasPassword: () => password,
        identify: async () => ({ networks: here, pending: false }),
        listen: async (n) => {
          listening.push(n.name);
          return () => void listening.splice(listening.indexOf(n.name), 1);
        },
        changed: () => undefined,
        log: () => undefined,
      });
    const lan = make();
    await lan.refresh();
    check('a new network is not served and waits for a decision', !listening.length && lan.undecided().length === 1 && lan.view()[0].state === 'new');
    await lan.decide(home.id, true);
    check('an allowed network is not served without a password', !listening.length && lan.view()[0].state === 'allowed' && !lan.view()[0].serving);
    password = true;
    await lan.refresh();
    check('an allowed network is served once a password is set', listening.join() === 'Home' && lan.view()[0].serving && !lan.undecided().length);
    here = [cafe];
    await lan.refresh();
    const moved = lan.view();
    check(
      'moving to an unknown network with the same address stops serving',
      !listening.length && moved[0].name === 'Cafe' && moved[0].state === 'new' && !moved[0].serving && moved[1].name === 'Home' && !moved[1].here,
      moved,
    );
    await lan.decide(cafe.id, false);
    check('a blocked network stays closed and is not asked about again', !listening.length && !lan.undecided().length && lan.view()[0].state === 'blocked');
    here = [home];
    await lan.refresh();
    check('coming back to the allowed network serves it again', listening.join() === 'Home');
    lan.stop();
    const again = make();
    await again.refresh();
    check('decisions about networks survive a restart', listening.join() === 'Home' && again.view().some((n) => n.name === 'Cafe' && n.state === 'blocked'), again.view());
    const other = make();
    await other.refresh();
    await other.decide(home.id, false);
    await again.refresh();
    check('a decision saved by another process is followed', !listening.length && again.view()[0].state === 'blocked');
    other.stop();
    await again.decide(home.id, true);
    await again.decide(home.id, null);
    check('a forgotten network is closed and new again', !listening.length && again.view()[0].state === 'new');
    let refused = false;
    await again.decide('gw:ff:ff:ff:ff:ff:ff', true).catch(() => (refused = true));
    check('a network this computer is not on cannot be allowed', refused);
    again.stop();
  }

  // ---- restart, with HTTPS when a certificate can be made ----
  const certDir = mkdtempSync(join(tmpdir(), 'lightshell-cert-'));
  const cert = join(certDir, 'cert.pem');
  const certKey = join(certDir, 'key.pem');
  let haveCert = true;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-keyout', certKey, '-out', cert], {
      stdio: 'ignore',
      env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    });
  } catch {
    haveCert = false;
    console.log('skip the HTTPS checks: openssl is not available to make a test certificate');
  }
  server = await startServer(haveCert ? ['--cert', cert, '--key', certKey, '--https-port', String(port + 1)] : []);
  if (haveCert) {
    const page = await new Promise<number>((res, rej) => {
      httpsGet({ host: '127.0.0.1', port: port + 1, path: '/', rejectUnauthorized: false }, (r) => {
        r.resume();
        res(r.statusCode ?? 0);
      }).on('error', rej);
    });
    const secure = new WebSocket(`wss://127.0.0.1:${port + 1}/ws`, { rejectUnauthorized: false });
    await new Promise((res, rej) => {
      secure.once('open', res);
      secure.once('error', rej);
    });
    const hello = new Promise<ServerMsg>((res) => secure.once('message', (raw) => res(JSON.parse(raw.toString()) as ServerMsg)));
    secure.send(JSON.stringify({ type: 'auth', token: server.token }));
    check('HTTPS serves the client and accepts sign-in', page === 200 && (await hello).type === 'authOk', page);
    secure.close();
  }
  if (haveCert) {
    const own = selfSigned(join(certDir, 'own'), 'bash');
    const again = selfSigned(join(certDir, 'own'), 'bash');
    check('lightshell makes its own certificate once and reuses it', own.made && !again.made && /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(own.fingerprint) && again.fingerprint === own.fingerprint, own.fingerprint);
  }
  clear(certDir);
  const signIn = async (m: ClientMsg) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((res) => ws.once('open', res));
    const answer = new Promise<ServerMsg>((res) => ws.once('message', (raw) => res(JSON.parse(raw.toString()) as ServerMsg)));
    ws.send(JSON.stringify(m));
    const got = await answer;
    ws.close();
    return got;
  };
  check('setting a password replaces the access token', server.token !== oldToken && (await signIn({ type: 'auth', token: oldToken })).type === 'authFailed');
  const wrong = await signIn({ type: 'auth', password: 'not the password' });
  check('a wrong password is refused', wrong.type === 'authFailed' && /Wrong password/.test(wrong.message ?? ''), wrong);
  const right = await signIn({ type: 'auth', password: 'correct horse battery' });
  check('the password signs in and returns the token', right.type === 'authOk' && right.token === server.token, right.type);
  check('the token also works in the sign-in box', (await signIn({ type: 'auth', password: server.token })).type === 'authOk');
  const talk = async (headers: Record<string, string>, then?: ClientMsg) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    const got: ServerMsg[] = [];
    ws.on('message', (raw) => got.push(JSON.parse(raw.toString()) as ServerMsg));
    await new Promise((res) => ws.once('open', res));
    ws.send(JSON.stringify({ type: 'auth', token: server.token }));
    await new Promise((res) => setTimeout(res, 300));
    if (then) ws.send(JSON.stringify(then));
    await new Promise((res) => setTimeout(res, 300));
    ws.close();
    return got;
  };
  check("a browser on the server's own computer is told about the networks", (await talk({})).some((m) => m.type === 'lan' && Array.isArray(m.networks)));
  const proxied = await talk({ 'x-forwarded-for': '203.0.113.9' }, { type: 'lanSet', id: 'gw:00:11:22:33:44:55', allow: true });
  check('a browser from elsewhere is not, and cannot allow a network', !proxied.some((m) => m.type === 'lan') && proxied.some((m) => m.type === 'error' && /only on the computer/.test(m.message)), proxied.map((m) => m.type));
  const tries = await Promise.all([1, 2, 3, 4, 5].map((n) => signIn({ type: 'auth', password: `guess ${n}` })));
  check('wrong guesses are all refused', tries.every((t) => t.type === 'authFailed'));
  const locked = await signIn({ type: 'auth', password: 'correct horse battery' });
  check('repeated wrong passwords pause password sign-in', locked.type === 'authFailed' && /Too many/.test(locked.message ?? ''), locked);
  c = new Client();
  await c.connect(server.token);
  check('the token still signs in during the pause', c.projects.length === 1);
  check('project and tabs survive a restart', c.projects.length === 1 && c.projects[0].tabs.length === 2, c.projects);
  check('tab order and titles survive', c.projects[0].tabs[1]?.title === 'second');
  check('cwd survives', /sub$/.test(c.projects[0].tabs[0].cwd), c.projects[0].tabs[0].cwd);

  const hist = c.wait<Extract<ServerMsg, { type: 'history' }>>((m) => m.type === 'history' && m.tab === tab1);
  c.send({ type: 'openTab', proj, tab: tab1 });
  const h = await hist;
  check('history survives', h.commands[0]?.text === 'echo hello-lightshell' && clean(h.commands[0].output) === 'hello-lightshell', h.commands[0]);
  check('history has every command', h.commands.length === c.projects[0].tabs[0].nextSeq - 1, h.commands.length);

  const hist2 = c.wait<Extract<ServerMsg, { type: 'history' }>>((m) => m.type === 'history' && m.tab === tab2);
  c.send({ type: 'openTab', proj, tab: tab2 });
  const h2 = await hist2;
  const cut = h2.commands.at(-1);
  check('interrupted command is marked, output kept', cut?.interrupted === true && clean(cut.output).includes('before'), cut);

  const pwd = await c.run(proj, tab1, isPowerShell ? '(Get-Location).Path' : 'pwd');
  check('respawned shell starts in the saved directory', /sub$/.test(pwd.out), pwd.out);

  const page = c.wait<Extract<ServerMsg, { type: 'history' }>>((m) => m.type === 'history' && m.before === 3);
  c.send({ type: 'openTab', proj, tab: tab1, before: 3, limit: 10 });
  const older = await page;
  check('paging returns older commands', older.commands.map((x) => x.seq).join() === '1,2', older.commands.map((x) => x.seq));

  // A command that prints more than is kept loses its beginning, not its end.
  // (Not on Windows: its console sends a screen as it would look, not the twelve million letters, so nothing passes the limit.)
  if (!isPowerShell && !windows) {
    const big = await c.run(proj, tab1, "head -c 12000000 /dev/zero | tr '\\0' x; echo; echo the-very-end");
    const after = c.wait<Extract<ServerMsg, { type: 'history' }>>((m) => m.type === 'history' && m.tab === tab1 && m.before === undefined);
    c.send({ type: 'openTab', proj, tab: tab1 });
    const last = (await after).commands.at(-1);
    check('output past the limit keeps its end', big.out.includes('the-very-end') && last?.trimmed === true && !last.truncated && clean(last.output).endsWith('the-very-end'), {
      trimmed: last?.trimmed,
      outBytes: last?.outBytes,
      tail: last?.output.slice(-40),
    });
    check('and is kept near the limit', (last?.outBytes ?? 0) > 7_000_000 && (last?.outBytes ?? 0) < 10_000_000, last?.outBytes);
  }

  // ---- Files tab: listing, preview description, file bytes over HTTP ----
  const filesDir = mkdtempSync(join(tmpdir(), 'lightshell-files-'));
  mkdirSync(join(filesDir, 'inner'));
  writeFileSync(join(filesDir, 'b.txt'), 'hello file browser');
  writeFileSync(join(filesDir, 'a.md'), '# title');
  writeFileSync(join(filesDir, 'blob.dat'), Buffer.from([0, 1, 2, 3]));
  if (process.platform !== 'win32') chmodSync(join(filesDir, 'blob.dat'), 0o755);
  c.send({ type: 'createTab', proj, kind: 'files' });
  await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 3);
  const ftab = c.projects[0].tabs[2].id;
  type ListMsg = Extract<ServerMsg, { type: 'fsList' }>;
  type FileMsg = Extract<ServerMsg, { type: 'fsFile' }>;
  let listed = c.wait<ListMsg>((m) => m.type === 'fsList');
  c.send({ type: 'fsList', proj, tab: ftab, path: filesDir });
  const list = await listed;
  check('folder listed, folders first', list.entries.map((e) => e.name).join() === 'inner,a.md,b.txt,blob.dat', list);
  if (process.platform !== 'win32') check('a file that can be run is marked, and no other', list.entries.map((e) => !!e.exec).join() === 'false,false,false,true', list);
  check('listing has sizes and a parent', list.entries[2].size === 18 && !!list.parent, list);
  await c.wait((m) => m.type === 'projects' && m.projects[0].tabs[2].cwd === list.path, 3000).catch(() => undefined);
  check('tab remembers its folder', c.projects[0].tabs[2].cwd === list.path, c.projects[0].tabs[2]);

  listed = c.wait<ListMsg>((m) => m.type === 'fsList');
  c.send({ type: 'fsList', proj, tab: ftab, path: join(filesDir, 'missing') });
  check('missing folder reports an error', !!(await listed).error);

  const describe = async (name: string) => {
    const got = c.wait<FileMsg>((m) => m.type === 'fsFile');
    c.send({ type: 'fsOpen', proj, tab: ftab, path: join(filesDir, name) });
    return (await got).file;
  };
  const md = await describe('a.md');
  const bin = await describe('blob.dat');
  const txt = await describe('b.txt');
  check('file kinds detected', md?.kind === 'markdown' && bin?.kind === 'binary' && txt?.kind === 'text', [md, bin, txt]);
  const base = `http://127.0.0.1:${port}`;
  const whole = await fetch(base + txt!.url);
  check('file served over HTTP', whole.status === 200 && (await whole.text()) === 'hello file browser');
  check('served files are sandboxed', /sandbox/.test(whole.headers.get('content-security-policy') ?? ''));
  // A browser's PDF reader does not start in a sandbox; an HTML file named like one is still not a page.
  writeFileSync(join(filesDir, 'doc.pdf'), '<script>alert(1)</script>');
  const pdf = await fetch(base + txt!.url.replace(/b\.txt$/, 'doc.pdf'));
  check(
    'a PDF is served as one, without the sandbox',
    pdf.status === 200 && pdf.headers.get('content-type') === 'application/pdf' && !pdf.headers.get('content-security-policy') && pdf.headers.get('x-content-type-options') === 'nosniff',
    [...pdf.headers],
  );
  rmSync(join(filesDir, 'doc.pdf'));
  const part = await fetch(base + txt!.url, { headers: { Range: 'bytes=6-9' } });
  check('range requests work', part.status === 206 && (await part.text()) === 'file', part.status);
  const ticketBase = base + txt!.url.slice(0, txt!.url.lastIndexOf('/'));
  const outside = await fetch(`${ticketBase}/..%2f..%2fb.txt`);
  const guessed = await fetch(`${base}/fs/not-a-ticket/b.txt`);
  check('paths outside the folder and unknown tickets are refused', outside.status === 404 && guessed.status === 404, [outside.status, guessed.status]);

  // ---- Files tab: saving text ----
  type SavedMsg = Extract<ServerMsg, { type: 'fsSaved' }>;
  const save = async (text: string, mtime?: number) => {
    const got = c.wait<SavedMsg>((m) => m.type === 'fsSaved');
    c.send({ type: 'fsWrite', proj, tab: ftab, path: join(filesDir, 'b.txt'), text, mtime });
    return got;
  };
  const saved = await save('edited\r\ntext', txt!.mtime);
  check('text file saved', saved.file?.size === 12 && readFileSync(join(filesDir, 'b.txt'), 'utf8') === 'edited\r\ntext', saved);
  const stale = await save('lost', txt!.mtime - 5000);
  check('a file changed on disk is not overwritten', !!stale.conflict && !stale.file && readFileSync(join(filesDir, 'b.txt'), 'utf8').startsWith('edited'), stale);
  const forced = await save('forced');
  check('saving without a version check overwrites', !!forced.file && readFileSync(join(filesDir, 'b.txt'), 'utf8') === 'forced', forced);

  // ---- Opening a path that appeared in another tab ----
  type RevealedMsg = Extract<ServerMsg, { type: 'fsRevealed' }>;
  writeFileSync(join(filesDir, 'inner', 'deep.txt'), 'deep');
  const reveal = async (path: string, extra: { base?: string; command?: string; folder?: boolean } = {}) => {
    const file = extra.folder ? undefined : c.wait<FileMsg>((m) => m.type === 'fsFile');
    const folder = c.wait<ListMsg>((m) => m.type === 'fsList');
    const done = c.wait<RevealedMsg>((m) => m.type === 'fsRevealed');
    c.send({ type: 'fsReveal', proj, path, base: extra.base, command: extra.command });
    return { folder: await folder, tab: (await done).tab, file };
  };
  let shown = await reveal('"a.md:3:1",', { base: filesDir });
  check('a relative path with a line number opens the file', (await shown.file)?.file?.name === 'a.md' && shown.tab === ftab, shown);
  shown = await reveal(join(filesDir, 'inner'), { folder: true });
  check('a folder path opens the folder', shown.folder.path === join(filesDir, 'inner') && shown.folder.entries.length === 1, shown.folder);
  shown = await reveal('deep.txt', { base: filesDir, command: 'ls -la inner' });
  check('a name printed by a command is found in the folder the command names', (await shown.file)?.file?.name === 'deep.txt', shown);
  const refused = c.wait<Extract<ServerMsg, { type: 'error' }>>((m) => m.type === 'error');
  c.send({ type: 'fsReveal', proj, path: 'nothing-here.txt', base: filesDir });
  check('a path that does not exist is reported', /No file or folder/.test((await refused).message));

  // ---- Picking a project folder ----
  type DirMsg = Extract<ServerMsg, { type: 'dirListed' }>;
  const dirs = async (id: number, path?: string) => {
    const got = c.wait<DirMsg>((m) => m.type === 'dirListed' && m.id === id);
    c.send({ type: 'dirList', id, path });
    return got;
  };
  let picked = await dirs(1, filesDir);
  check('folders are picked for picking a project folder, without the files', picked.folders.some((f) => f.name === 'inner') && !picked.folders.some((f) => f.name === 'a.md') && !!picked.parent, picked);
  picked = await dirs(2);
  check('with no folder named, the home folder is picked', picked.path === homedir() && !picked.error, picked.path);
  picked = await dirs(3, join(filesDir, 'no-such-folder'));
  check('a folder that does not exist is reported', !!picked.error && picked.folders.length === 0, picked);

  // ---- Password set from the web app ----
  // A fresh server: the pause from the wrong guesses above is over.
  c.close();
  await stopServer(server);
  server = await startServer();
  c = new Client();
  await c.connect(server.token);
  type PwMsg = Extract<ServerMsg, { type: 'passwordSet' }>;
  const pw = async (current: string | undefined, password: string | null) => {
    const got = c.wait<PwMsg>((m) => m.type === 'passwordSet');
    c.send({ type: 'setPassword', current, password });
    return got;
  };
  const webPw = 'set from the browser 1';
  let changed = await pw(undefined, webPw);
  check('changing the password needs the current one', !changed.ok && /current password/i.test(changed.error ?? ''), changed);
  changed = await pw(server.token, webPw);
  check('the access token does not stand in for the current password', !changed.ok && /wrong/i.test(changed.error ?? ''), changed);
  changed = await pw('correct horse battery', 'short');
  check('a short new password is refused from the web app too', !changed.ok && /at least 8/.test(changed.error ?? ''), changed);
  const second = new Client();
  await second.connect(server.token);
  const kicked = new Promise<number>((res) => second.ws.once('close', (code) => res(code)));
  changed = await pw('correct horse battery', webPw);
  check('the password is changed and this browser gets the new token', changed.ok && !!changed.token && changed.token !== server.token && changed.hasPassword, changed.ok);
  check('other browsers are signed out', (await Promise.race([kicked, new Promise<number>((r) => setTimeout(() => r(0), 3000))])) === 4401);
  check('the old token stops working and the new password signs in', (await signIn({ type: 'auth', token: server.token })).type === 'authFailed' && (await signIn({ type: 'auth', password: webPw })).type === 'authOk');
  server.token = changed.token!;
  changed = await pw(webPw, null);
  check('the password can be removed', changed.ok && !changed.hasPassword && (await signIn({ type: 'auth', password: webPw })).type === 'authFailed', changed.ok);
  server.token = changed.token!;
  changed = await pw(undefined, webPw);
  check('a first password needs only the sign-in', changed.ok && changed.hasPassword, changed);
  server.token = changed.token!;

  // ---- Files tab: create, rename, delete, upload ----
  const op = async (m: Omit<Extract<ClientMsg, { type: 'fsOp' }>, 'type' | 'proj' | 'tab'>) => {
    const relisted = c.wait<ListMsg | Extract<ServerMsg, { type: 'error' }>>((x) => x.type === 'fsList' || x.type === 'error');
    c.send({ type: 'fsOp', proj, tab: ftab, ...m });
    return relisted;
  };
  await op({ op: 'mkdir', path: filesDir, name: 'made' });
  await op({ op: 'create', path: join(filesDir, 'made'), name: 'new.txt' });
  check('a folder and a file can be created', existsSync(join(filesDir, 'made', 'new.txt')));
  const clash = await op({ op: 'create', path: join(filesDir, 'made'), name: 'new.txt' });
  check('creating over an existing file is refused', clash.type === 'error' && /already exists/.test(clash.message), clash);
  const badName = await op({ op: 'mkdir', path: filesDir, name: '../escape' });
  check('a name with a path in it is refused', badName.type === 'error' && !existsSync(join(filesDir, '..', 'escape')), badName);
  await op({ op: 'rename', path: join(filesDir, 'made', 'new.txt'), name: 'renamed.txt' });
  check('a file can be renamed', existsSync(join(filesDir, 'made', 'renamed.txt')) && !existsSync(join(filesDir, 'made', 'new.txt')));
  await op({ op: 'delete', path: join(filesDir, 'made') });
  check('a folder is deleted with what is in it', !existsSync(join(filesDir, 'made')));
  const put = (token: string, name: string, body: string, overwrite = false) =>
    fetch(`http://127.0.0.1:${port}/upload`, {
      method: 'PUT',
      body,
      headers: {
        'x-lightshell-token': token,
        'x-lightshell-dir': encodeURIComponent(filesDir),
        'x-lightshell-name': encodeURIComponent(name),
        ...(overwrite ? { 'x-lightshell-overwrite': '1' } : {}),
      },
    }).then((r) => r.status);
  check('an upload needs the access token', (await put('wrong', 'up.txt', 'x')) === 401 && !existsSync(join(filesDir, 'up.txt')));
  check('an upload lands in the folder', (await put(server.token, 'up one.txt', 'uploaded')) === 200 && readFileSync(join(filesDir, 'up one.txt'), 'utf8') === 'uploaded');
  check('an upload does not replace a file unless asked', (await put(server.token, 'up one.txt', 'second')) === 409 && (await put(server.token, 'up one.txt', 'second', true)) === 200 && readFileSync(join(filesDir, 'up one.txt'), 'utf8') === 'second');
  check('an upload cannot name a path', (await put(server.token, '../out.txt', 'x')) === 400);
  rmSync(join(filesDir, 'up one.txt'));

  // ---- Shell tab: tab completion ----
  type Done = Extract<ServerMsg, { type: 'completed' }>;
  const completeLine = async (text: string) => {
    const got = c.wait<Done>((m) => m.type === 'completed');
    c.send({ type: 'complete', proj, tab: tab1, id: 1, text, pos: text.length });
    return got;
  };
  const fwd = filesDir.replaceAll('\\', '/');
  let done1 = await completeLine(`cat ${fwd}/b.`);
  check('a file name is completed', done1.items.length === 1 && done1.items[0].insert === `${fwd}/b.txt` && done1.from === 4, done1);
  done1 = await completeLine(`ls ${fwd}/i`);
  check('a folder completes with a slash', done1.items[0]?.insert === `${fwd}/inner/` && done1.items[0].dir === true, done1);
  done1 = await completeLine('echo hi | nod');
  check('a program name is completed after a pipe', done1.items.some((i) => i.label === 'node') && done1.from === 10, done1.items.slice(0, 5));

  // ---- Shell tab: a full-screen program ----
  if (!isPowerShell) {
    let drawn = '';
    let openedAt = -1;
    const closed = c.wait<Extract<ServerMsg, { type: 'term' }>>((m) => {
      if (m.type !== 'term') return false;
      if (m.open) openedAt = m.seq;
      drawn += m.data ?? '';
      return !!m.close;
    }, 15_000);
    const ran = await c.run(proj, tab1, "printf 'before\\n\\033[?1049hINSIDE'; sleep 1; printf '\\033[?1049l'; echo after");
    await closed;
    check('a full-screen program gets its own screen', openedAt === ran.cmd.seq && drawn.includes('INSIDE'), [openedAt, drawn.length]);
    check('what it drew is kept out of the command block', /before/.test(ran.out) && /after/.test(ran.out) && !/INSIDE/.test(ran.out), ran.out);
  }

  // ---- Changes tab ----
  let haveGit = true;
  const gitIn = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: filesDir, stdio: 'ignore' });
  try {
    gitIn('init', '-q');
    gitIn('add', 'a.md', 'b.txt');
    gitIn('commit', '-q', '-m', 'first');
  } catch {
    haveGit = false;
    console.log('skip the Changes tab checks: git is not available');
  }
  if (haveGit) {
    writeFileSync(join(filesDir, 'a.md'), '# title\nadded line\n');
    const before = c.projects.length;
    c.send({ type: 'createProject', name: 'repo', root: filesDir });
    await c.wait((m) => m.type === 'projects' && m.projects.length === before + 1);
    const repo = c.projects.at(-1)!.id;
    c.send({ type: 'createTab', proj: repo, kind: 'changes' });
    await c.wait((m) => m.type === 'projects' && m.projects.at(-1)!.tabs.some((t) => t.type === 'changes'));
    const gtab = c.projects.at(-1)!.tabs.find((t) => t.type === 'changes')!.id;
    const status = c.wait<Extract<ServerMsg, { type: 'gitStatus' }>>((m) => m.type === 'gitStatus');
    c.send({ type: 'gitStatus', proj: repo, tab: gtab });
    const st = await status;
    const byPath = Object.fromEntries(st.files.map((f) => [f.path, f.status]));
    check('changed and new files are listed', byPath['a.md'] === 'M' && byPath['blob.dat'] === '?' && byPath['inner/deep.txt'] === '?' && !('b.txt' in byPath) && !!st.branch, st);
    let diffed = c.wait<Extract<ServerMsg, { type: 'gitDiff' }>>((m) => m.type === 'gitDiff');
    c.send({ type: 'gitDiff', proj: repo, tab: gtab, path: 'a.md' });
    check('a changed file shows what was added', /^\+added line$/m.test((await diffed).diff));
    diffed = c.wait<Extract<ServerMsg, { type: 'gitDiff' }>>((m) => m.type === 'gitDiff');
    c.send({ type: 'gitDiff', proj: repo, tab: gtab, path: 'inner/deep.txt' });
    const newDiff = await diffed;
    check('a new file shows as all added', /^\+/m.test(newDiff.diff) && !newDiff.error, newDiff);

    // ---- Worktrees: other checkouts of the repository, and tabs opened in them ----
    type Trees = Extract<ServerMsg, { type: 'worktrees' }>;
    const treesAnswer = (op: boolean) => c.wait<Trees>((m) => m.type === 'worktrees' && m.proj === repo && !!m.op === op);
    let trees = treesAnswer(false);
    c.send({ type: 'worktrees', proj: repo });
    let tl = await trees;
    check('a repository starts with its main checkout only', tl.list.length === 1 && tl.list[0].main && !tl.error, tl);
    trees = treesAnswer(true);
    c.send({ type: 'worktreeAdd', proj: repo, name: 'side/work' });
    tl = await trees;
    const side = tl.list.find((w) => w.branch === 'side/work');
    check('a worktree is made on a new branch', !!tl.op?.ok && !!side && !side.main && existsSync(join(side.path, 'b.txt')) && tl.op.added === side.path, tl);
    trees = treesAnswer(true);
    c.send({ type: 'worktreeAdd', proj: repo, name: 'side/work' });
    check('a branch is not checked out twice', /already checked out/.test((await trees).op?.error ?? ''));
    trees = treesAnswer(true);
    c.send({ type: 'worktreeAdd', proj: repo, name: 'bad..name' });
    check('a name git refuses is reported', (await trees).op?.ok === false);
    if (side) {
      c.send({ type: 'createTab', proj: repo, kind: 'changes', cwd: side.path });
      await c.wait((m) => m.type === 'projects' && m.projects.at(-1)!.tabs.some((t) => t.cwd === side.path));
      const wtab = c.projects.at(-1)!.tabs.find((t) => t.cwd === side.path)!;
      check('a tab can be opened in a worktree', wtab.cwd === side.path, wtab);
      writeFileSync(join(side.path, 'b.txt'), 'changed in the worktree');
      let wst = c.wait<Extract<ServerMsg, { type: 'gitStatus' }>>((m) => m.type === 'gitStatus' && m.tab === wtab.id);
      c.send({ type: 'gitStatus', proj: repo, tab: wtab.id });
      const inSide = await wst;
      check('its Changes tab shows the worktree, not the main checkout', inSide.branch === 'side/work' && inSide.files.length === 1 && inSide.files[0].path === 'b.txt', inSide);
      wst = c.wait<Extract<ServerMsg, { type: 'gitStatus' }>>((m) => m.type === 'gitStatus' && m.tab === gtab);
      c.send({ type: 'gitStatus', proj: repo, tab: gtab });
      check('the main checkout does not list the worktree as a new file', !(await wst).files.some((f) => f.path.startsWith('.claude')));
      // All the work in the repository at once, wherever it is.
      const said = { stdio: 'ignore' as const, cwd: side.path };
      execFileSync('git', ['branch', 'side/idle'], said);
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'Work on the side'], said);
      writeFileSync(join(side.path, 'b.txt'), 'changed once more');
      type Over = Extract<ServerMsg, { type: 'gitOverview' }>;
      const over = c.wait<Over>((m) => m.type === 'gitOverview' && m.id === 7001);
      c.send({ type: 'gitOverview', proj: repo, id: 7001 });
      const all = await over;
      const there = all.checkouts.find((w) => w.branch === 'side/work');
      check('the overview shows what is uncommitted and unmerged in every checkout', all.ok && all.checkouts.length === 2 && all.checkouts[0].main && there?.files === 1 && there.own === 1 && !there.merged, all);
      check('and the branches that are not checked out', all.branches.some((b) => b.name === 'side/idle' && b.merged) && !all.branches.some((b) => b.name === 'side/work'), all.branches);
      const added = c.wait<Extract<ServerMsg, { type: 'gitBranchWork' }>>((m) => m.type === 'gitBranchWork' && m.id === 7002);
      c.send({ type: 'gitBranchWork', proj: repo, id: 7002, branch: 'side/work' });
      const bw = await added;
      check('what a branch adds to the default branch can be read', bw.ok && bw.commits.map((x) => x.subject).join() === 'Work on the side' && bw.files.map((f) => f.path).join() === 'b.txt', bw);
      const turned = (cwd: string) => c.wait((m) => m.type === 'projects' && m.projects.at(-1)!.tabs.find((t) => t.id === wtab.id)?.cwd === cwd, 5000).then(() => true, () => false);
      let turn = turned(c.projects.at(-1)!.root);
      c.send({ type: 'changesDir', proj: repo, tab: wtab.id, path: all.checkouts[0].path });
      const toMain = await turn;
      turn = turned(side.path);
      c.send({ type: 'changesDir', proj: repo, tab: wtab.id, path: side.path });
      check('a Changes tab can be turned to another checkout and back', toMain && (await turn), c.projects.at(-1)!.tabs);
      execFileSync('git', ['branch', '-D', 'side/idle'], said);
      // (The commit goes, its changes stay: what follows is about a worktree with uncommitted changes.)
      execFileSync('git', ['reset', '-q', 'HEAD~1'], said);
      trees = treesAnswer(true);
      c.send({ type: 'worktreeRemove', proj: repo, path: side.path });
      tl = await trees;
      check('a worktree with uncommitted changes is not removed unasked', tl.op?.ok === false && !!tl.op.dirty && existsSync(side.path), tl.op);
      trees = treesAnswer(true);
      c.send({ type: 'worktreeRemove', proj: repo, path: tl.list[0].path });
      check('the main checkout cannot be removed', (await trees).op?.ok === false);
      trees = treesAnswer(true);
      const back = c.wait((m) => m.type === 'projects' && m.projects.at(-1)!.tabs.find((t) => t.id === wtab.id)?.cwd === c.projects.at(-1)!.root, 5000).then(() => true, () => false);
      c.send({ type: 'worktreeRemove', proj: repo, path: side.path, force: true });
      tl = await trees;
      check('it is removed when asked to anyway', !!tl.op?.ok && tl.list.length === 1 && !existsSync(side.path), tl);
      check('its tab goes back to the project folder', await back, c.projects.at(-1)!.tabs);
      // One deleted by something else, such as an agent that tidies up after itself.
      const root = c.projects.at(-1)!.root;
      const lost = join(root, '.claude', 'worktrees', 'lost');
      execFileSync('git', ['worktree', 'add', '-q', '--detach', lost], { cwd: root, stdio: 'ignore' });
      const sent = c.wait((m) => m.type === 'projects' && m.projects.at(-1)!.tabs.find((t) => t.id === wtab.id)?.cwd === lost, 5000).then(() => true, () => false);
      c.send({ type: 'changesDir', proj: repo, tab: wtab.id, path: lost });
      const wasThere = await sent;
      execFileSync('git', ['worktree', 'remove', '--force', lost], { cwd: root, stdio: 'ignore' });
      const diff = c.wait<Extract<ServerMsg, { type: 'gitDiff' }>>((m) => m.type === 'gitDiff' && m.tab === wtab.id);
      c.send({ type: 'gitDiff', proj: repo, tab: wtab.id, path: 'b.txt' });
      const said2 = (await diff).error ?? '';
      check('a folder that is gone is not taken for a missing git', wasThere && said2.includes('no longer exists') && said2.includes(lost), said2);
      for (const first of [true, false]) {
        wst = c.wait<Extract<ServerMsg, { type: 'gitStatus' }>>((m) => m.type === 'gitStatus' && m.tab === wtab.id);
        c.send({ type: 'gitStatus', proj: repo, tab: wtab.id });
        const st = await wst;
        const at = c.projects.at(-1)!.tabs.find((t) => t.id === wtab.id)?.cwd;
        check(first ? 'a Changes tab whose folder is gone turns to the project folder, and says so' : 'which it says only once', !st.error && !!st.branch && at === root && st.movedFrom === (first ? lost : undefined), [st, at]);
      }
    }
    // ---- Changes tab: commit, branches, push, pull, merge ----
    type Status = Extract<ServerMsg, { type: 'gitStatus' }>;
    type GitDone = Extract<ServerMsg, { type: 'gitDone' }>;
    let asks = 100;
    const statusOf = async (tab?: string) => {
      const got = c.wait<Status>((m) => m.type === 'gitStatus' && m.proj === repo && m.tab === tab);
      c.send({ type: 'gitStatus', proj: repo, tab });
      return got;
    };
    /** In the Changes tab of the repository, or in the folder of another project. */
    const gitOp = async (ask: Extract<ClientMsg, { type: 'gitOp' }>['ask'], inProj?: string) => {
      const id = ++asks;
      const got = c.wait<GitDone>((m) => m.type === 'gitDone' && m.id === id, 60_000);
      c.send({ type: 'gitOp', proj: inProj ?? repo, tab: inProj ? undefined : gtab, id, ask });
      return got;
    };
    for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']]) gitIn('config', k, v);
    let whole = await statusOf();
    const mainName = whole.defaultBranch ?? '';
    check('git status is told for the project as a whole', whole.branch === mainName && !!mainName && whole.files.length === 3 && !whole.remote, whole);
    let did = await gitOp({ op: 'commit', message: '  ' });
    check('a commit needs a message', !did.ok && /message/.test(did.error ?? ''), did);
    did = await gitOp({ op: 'commit', message: 'change the title', paths: ['a.md'] });
    whole = await statusOf();
    check('the picked files are committed, the others stay', did.ok && whole.files.length === 2 && !whole.files.some((f) => f.path === 'a.md'), [did, whole.files]);
    did = await gitOp({ op: 'branch', name: 'topic' });
    whole = await statusOf();
    check('a branch is made and switched to', did.ok && whole.branch === 'topic' && whole.defaultBranch === mainName, [did, whole.branch]);
    did = await gitOp({ op: 'branch', name: 'bad..name' });
    check('a branch name git refuses is reported', !did.ok && /cannot be used/.test(did.error ?? ''), did);
    did = await gitOp({ op: 'commit', message: 'the rest' });
    check('everything is committed when no files are named', did.ok && (await statusOf()).files.length === 0, did);
    const listId = ++asks;
    const listed = c.wait<Extract<ServerMsg, { type: 'gitBranches' }>>((m) => m.type === 'gitBranches' && m.id === listId);
    c.send({ type: 'gitBranches', proj: repo, tab: gtab, id: listId });
    const branches = (await listed).list;
    check('branches are listed, the current one marked', branches.length >= 2 && branches.find((b) => b.current)?.name === 'topic' && branches.some((b) => b.name === mainName), branches);

    const far = join(dataDir, 'far.git');
    execFileSync('git', ['init', '-q', '--bare', far]);
    did = await gitOp({ op: 'push' });
    check('pushing needs a remote', !did.ok && /not connected/.test(did.error ?? ''), did);
    did = await gitOp({ op: 'remote', url: far });
    check('a repository is connected to a remote', did.ok && (await statusOf()).remote === 'origin', did);
    did = await gitOp({ op: 'push' });
    whole = await statusOf();
    check('a branch is pushed and then follows the remote one', did.ok && whole.upstream === 'origin/topic' && whole.ahead === 0, [did, whole.upstream]);
    // Someone else pushes a commit to the same branch.
    const other = join(dataDir, 'other');
    execFileSync('git', ['clone', '-q', '-b', 'topic', far, other]);
    writeFileSync(join(other, 'theirs.txt'), 'from elsewhere');
    for (const a of [['add', '-A'], ['-c', 'user.name=o', '-c', 'user.email=o@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'theirs'], ['push', '-q']]) execFileSync('git', a, { cwd: other, stdio: 'ignore' });
    did = await gitOp({ op: 'fetch' });
    whole = await statusOf();
    check('after a fetch, the commits to pull are counted', did.ok && whole.behind === 1 && !!whole.fetched, [did, whole.behind]);
    writeFileSync(join(filesDir, 'mine.txt'), 'from here');
    await gitOp({ op: 'commit', message: 'mine' });
    did = await gitOp({ op: 'push' });
    check('a push is refused when the remote has more', !did.ok && /Pull first/.test(did.error ?? ''), did);
    did = await gitOp({ op: 'pull', how: 'rebase' });
    whole = await statusOf();
    check('a pull brings the commits here', did.ok && whole.behind === 0 && whole.ahead === 1 && existsSync(join(filesDir, 'theirs.txt')), [did, whole]);
    did = await gitOp({ op: 'commit', message: 'and push', push: true });
    check('there is nothing to commit when nothing changed', !did.ok && /nothing to commit/i.test(did.error ?? ''), did);
    did = await gitOp({ op: 'mergeToMain' });
    whole = await statusOf();
    check('a branch is merged into the default one', did.ok && whole.branch === mainName && existsSync(join(filesDir, 'mine.txt')), [did, whole.branch]);
    // Both branches change the same line: nothing is merged, and the files are left as they were.
    writeFileSync(join(filesDir, 'b.txt'), 'main says');
    await gitOp({ op: 'commit', message: 'main side' });
    await gitOp({ op: 'switch', name: 'topic' });
    writeFileSync(join(filesDir, 'b.txt'), 'topic says');
    await gitOp({ op: 'commit', message: 'topic side' });
    did = await gitOp({ op: 'mergeToMain' });
    whole = await statusOf();
    check('a merge that conflicts is taken back', !did.ok && did.conflicts?.join() === 'b.txt' && whole.branch === 'topic' && !whole.merging && whole.files.length === 0, [did, whole]);
    did = await gitOp({ op: 'mergeFromMain' });
    whole = await statusOf();
    check('merging the default branch in leaves the conflict to settle', !did.ok && !!whole.merging && whole.files.some((f) => f.path === 'b.txt' && f.status === 'U'), [did, whole]);
    did = await gitOp({ op: 'commit', message: 'merged' });
    check('conflict markers are not committed', !did.ok && /conflict markers/.test(did.error ?? ''), did);
    did = await gitOp({ op: 'mergeAbort' });
    check('a merge can be aborted', did.ok && !(await statusOf()).merging, did);

    // ---- Changes tab: discard, stash, history, deleting branches ----
    writeFileSync(join(filesDir, 'b.txt'), 'scribble');
    writeFileSync(join(filesDir, 'junk.txt'), 'junk');
    did = await gitOp({ op: 'discard', paths: ['b.txt', 'junk.txt'] });
    check('changes are discarded and a new file deleted', did.ok && (await statusOf()).files.length === 0 && !existsSync(join(filesDir, 'junk.txt')) && readFileSync(join(filesDir, 'b.txt'), 'utf8') === 'topic says', did);
    writeFileSync(join(filesDir, 'b.txt'), 'work in progress');
    writeFileSync(join(filesDir, 'junk.txt'), 'junk');
    did = await gitOp({ op: 'stash' });
    whole = await statusOf();
    check('changes are put aside', did.ok && whole.files.length === 0 && whole.stashes === 1 && !existsSync(join(filesDir, 'junk.txt')), [did, whole]);
    did = await gitOp({ op: 'stashPop' });
    whole = await statusOf();
    check('and brought back', did.ok && whole.files.length === 2 && !whole.stashes && readFileSync(join(filesDir, 'b.txt'), 'utf8') === 'work in progress', [did, whole]);
    await gitOp({ op: 'discard', paths: ['b.txt', 'junk.txt'] });
    const logId = ++asks;
    const logged = c.wait<Extract<ServerMsg, { type: 'gitLog' }>>((m) => m.type === 'gitLog' && m.id === logId);
    c.send({ type: 'gitLog', proj: repo, tab: gtab, id: logId });
    const log = await logged;
    check('the history lists the commits, newest first, and which are not pushed', log.ok && log.commits[0]?.subject === 'topic side' && log.commits[0].unpushed === true && log.commits.at(-1)?.subject === 'first' && !log.commits.at(-1)?.unpushed && !log.more, log.commits.map((x) => [x.subject, x.unpushed]));
    const showId = ++asks;
    const showed = c.wait<Extract<ServerMsg, { type: 'gitShow' }>>((m) => m.type === 'gitShow' && m.id === showId);
    c.send({ type: 'gitShow', proj: repo, tab: gtab, id: showId, hash: log.commits[0]?.hash ?? '' });
    const one = await showed;
    check('a commit shows its message and what it changed', one.ok && one.body === 'topic side' && /^\+topic says$/m.test(one.diff), one);
    await gitOp({ op: 'branch', name: 'scratch' });
    writeFileSync(join(filesDir, 'junk.txt'), 'kept on scratch');
    await gitOp({ op: 'commit', message: 'scratch work' });
    await gitOp({ op: 'switch', name: 'topic' });
    did = await gitOp({ op: 'deleteBranch', name: 'scratch' });
    check('a branch with commits that are nowhere else is not deleted unasked', !did.ok && did.unmerged === true, did);
    did = await gitOp({ op: 'deleteBranch', name: 'scratch', force: true });
    check('it is deleted when asked to anyway', did.ok, did);
    did = await gitOp({ op: 'deleteBranch', name: 'side/work' });
    check('a merged branch is deleted', did.ok, did);
    did = await gitOp({ op: 'deleteBranch', name: 'topic' });
    check('the branch you are on is not deleted', !did.ok && /Switch to another/.test(did.error ?? ''), did);

    // ---- What a Claude turn changed, a file's history, marks in Files ----
    const askFor = <T extends ServerMsg['type']>(type: T, m: object) => {
      const id = ++asks;
      const got = c.wait<Extract<ServerMsg, { type: T }>>((x) => x.type === type && (x as { id?: number }).id === id);
      c.send({ ...m, type, id } as ClientMsg);
      return got;
    };
    const porcelain = () => execFileSync('git', ['status', '--porcelain'], { cwd: filesDir }).toString();

    // What a commit message is written from: the turns of Claude tabs that changed files.
    {
      const ch = { root: '/r', from: 'a'.repeat(40), to: 'b'.repeat(40), files: 1 };
      const res = { k: 'result' as const, ok: true, subtype: 'success', ms: 1, cost: 0, turns: 1 };
      const said = turnsOf(
        [
          { seq: 1, ts: 10, k: 'user', text: 'old request' },
          { seq: 2, ts: 11, k: 'result', ...res, changed: ch },
          { seq: 3, ts: 20, k: 'user', text: 'just a question' },
          { seq: 4, ts: 21, k: 'text', text: 'an answer' },
          { seq: 5, ts: 22, k: 'result', ...res },
          { seq: 6, ts: 30, k: 'user', text: 'fix the parser' },
          { seq: 7, ts: 31, k: 'text', text: 'inside a subagent', parent: 't1' },
          { seq: 8, ts: 32, k: 'text', text: 'first words' },
          { seq: 9, ts: 33, k: 'text', text: 'The parser now accepts tabs.' },
          { seq: 10, ts: 34, k: 'result', ...res, changed: ch },
        ],
        15,
      );
      check('commit message: only turns since the last commit that changed files', said.length === 1 && said[0].asked === 'fix the parser', said);
      check('commit message: a turn carries Claude\'s closing words', said[0]?.summary === 'The parser now accepts tabs.', said[0]?.summary);
      const asked = commitPrompt('DIFF', { issue: { number: 7, title: 'Tabs break parsing', body: 'It fails.' }, turns: said });
      check('commit message: the request names the issue, the turn and the changes', asked.includes('Tabs break parsing') && asked.includes('Asked: fix the parser') && asked.endsWith('DIFF'), asked);
      check('commit message: without reasons only the changes are given', commitPrompt('DIFF') === 'Write the commit message for these changes.\n\nDIFF');
      check('commit message: the issue line is added once', withIssue('Fix it', 7) === 'Fix it\n\nFixes #7' && withIssue('Fix it (#7)', 7) === 'Fix it (#7)' && withIssue('Fix it', 0) === 'Fix it');
    }
    const snapA = await gitSnapshot(filesDir);
    writeFileSync(join(filesDir, 'b.txt'), 'changed in the turn');
    writeFileSync(join(filesDir, 'fresh.txt'), 'made in the turn');
    const staged = porcelain();
    const snapB = await gitSnapshot(filesDir);
    check('a checkout is recorded without touching what is staged', !!snapA && !!snapB && snapA.tree !== snapB.tree && porcelain() === staged && /^\?\? fresh.txt$/m.test(staged), [snapA, snapB, staged]);
    const range = await askFor('gitRange', { proj: repo, tab: gtab, from: snapA!.tree, to: snapB!.tree });
    check('two records say which files a turn changed', range.ok && range.files.length === 2 && range.files.some((f) => f.path === 'b.txt' && f.status === 'M') && range.files.some((f) => f.path === 'fresh.txt' && f.status === 'A'), range);
    let part = await askFor('gitShow', { proj: repo, tab: gtab, from: snapA!.tree, to: snapB!.tree, path: 'fresh.txt' });
    check('and what changed in one of them', part.ok && /^\+made in the turn$/m.test(part.diff), part);
    part = await askFor('gitShow', { proj: repo, tab: gtab, path: join(filesDir, 'b.txt') });
    check("a file's uncommitted changes are shown by its full path", part.ok && /^\+changed in the turn$/m.test(part.diff), part);
    const badRange = await askFor('gitRange', { proj: repo, tab: gtab, from: 'HEAD; rm -rf', to: snapB!.tree });
    check('only records are compared', !badRange.ok && !!badRange.error, badRange);
    const pathLog = await askFor('gitLog', { proj: repo, tab: gtab, path: join(filesDir, 'b.txt') });
    check('the history of one file lists only its commits', pathLog.ok && pathLog.commits.length >= 1 && pathLog.commits.length < log.commits.length, [pathLog.commits.map((x) => x.subject), log.commits.length]);
    const found = await askFor('gitFiles', { proj: repo });
    check('the files of a repository are listed, new ones too', found.ok && found.files.includes('b.txt') && found.files.includes('fresh.txt') && !found.files.some((f) => f.startsWith('.git/')), found.files.slice(0, 20));
    const quiet = c.wait<Extract<ServerMsg, { type: 'gitStatus' }>>((m) => m.type === 'gitStatus' && m.proj === repo && m.tab === undefined);
    c.send({ type: 'gitStatus', proj: repo, quiet: true });
    check('a quiet look at a project says what changed', (await quiet).files.length === 2);
    c.send({ type: 'createTab', proj: repo, kind: 'files' });
    const ftabs = await c.wait<Extract<ServerMsg, { type: 'projects' }>>((m) => m.type === 'projects' && !!m.projects.find((p) => p.id === repo)?.tabs.some((t) => t.type === 'files'));
    const ftab = ftabs.projects.find((p) => p.id === repo)!.tabs.find((t) => t.type === 'files')!.id;
    const dirShown = c.wait<Extract<ServerMsg, { type: 'fsList' }>>((m) => m.type === 'fsList' && m.tab === ftab);
    c.send({ type: 'fsList', proj: repo, tab: ftab, path: filesDir });
    const marks = await dirShown;
    const markOf = (n: string) => marks.entries.find((e) => e.name === n)?.git;
    check('a folder listing marks the files git sees as changed', marks.repo === true && markOf('b.txt') === 'M' && markOf('fresh.txt') === '?' && markOf('a.md') === undefined, marks.entries.map((e) => [e.name, e.git]));
    c.send({ type: 'closeTab', proj: repo, tab: ftab });
    await gitOp({ op: 'discard', paths: ['b.txt', 'fresh.txt'] });

    // ---- Finishing a worktree ----
    {
      const added = c.wait<Extract<ServerMsg, { type: 'worktrees' }>>((m) => m.type === 'worktrees' && !!m.op);
      c.send({ type: 'worktreeAdd', proj: repo, name: 'issue-3-done' });
      const where = (await added).op?.added ?? '';
      c.send({ type: 'createTab', proj: repo, kind: 'changes', cwd: where });
      const tabsNow = await c.wait<Extract<ServerMsg, { type: 'projects' }>>((m) => m.type === 'projects' && !!m.projects.find((p) => p.id === repo)?.tabs.some((t) => t.cwd === where));
      const wtab = tabsNow.projects.find((p) => p.id === repo)!.tabs.find((t) => t.cwd === where)!.id;
      c.send({ type: 'createTab', proj: repo, kind: 'files', cwd: where });
      const more = await c.wait<Extract<ServerMsg, { type: 'projects' }>>((m) => m.type === 'projects' && !!m.projects.find((p) => p.id === repo)?.tabs.some((t) => t.cwd === where && t.type === 'files'));
      const stab = more.projects.find((p) => p.id === repo)!.tabs.find((t) => t.cwd === where && t.type === 'files')!.id;
      const inTree = async (ask: Extract<ClientMsg, { type: 'gitOp' }>['ask']) => {
        const id = ++asks;
        const done = c.wait<Extract<ServerMsg, { type: 'gitDone' }>>((m) => m.type === 'gitDone' && m.id === id, 30_000);
        c.send({ type: 'gitOp', proj: repo, tab: wtab, id, ask });
        return done;
      };
      let fin = await gitOp({ op: 'finish' });
      check('the main checkout is not something to finish', !fin.ok && /main checkout/.test(fin.error ?? ''), fin);
      writeFileSync(join(where, 'done.txt'), 'the work');
      fin = await inTree({ op: 'finish' });
      check('a worktree with uncommitted changes is not finished', !fin.ok && /uncommitted/.test(fin.error ?? ''), fin);
      await inTree({ op: 'commit', message: 'the work' });
      fin = await inTree({ op: 'finish' });
      check('nor one whose commits are nowhere else, unasked', !fin.ok && fin.unmerged === true && existsSync(where), fin);
      const closed = c.wait<Extract<ServerMsg, { type: 'projects' }>>((m) => m.type === 'projects' && !m.projects.find((p) => p.id === repo)?.tabs.some((t) => t.id === stab));
      fin = await inTree({ op: 'finish', force: true });
      await closed;
      const left = execFileSync('git', ['branch', '--list', 'issue-3-done'], { cwd: filesDir }).toString();
      check('finishing removes the worktree, its tabs and its branch', fin.ok && !existsSync(where) && left.trim() === '', [fin, left]);
      const kept = c.projects.find((p) => p.id === repo)!;
      check('and turns its Changes tab to the main checkout', kept.tabs.find((t) => t.id === wtab)?.cwd === kept.root, kept.tabs);
    }

    // ---- New projects: a new folder, on GitHub, and a clone ----
    type Made = Extract<ServerMsg, { type: 'projectMade' }>;
    const make = async (m: Omit<Extract<ClientMsg, { type: 'createProject' }>, 'type' | 'id'>) => {
      const id = ++asks;
      const got = c.wait<Made>((x) => x.type === 'projectMade' && x.id === id, 60_000);
      c.send({ type: 'createProject', id, ...m });
      return got;
    };
    const fresh = join(dataDir, 'made', 'fresh');
    let made = await make({ name: 'fresh', root: fresh, make: 'folder', git: true });
    check('a project is made in a new folder with a git repository', made.ok && existsSync(join(fresh, '.git')) && c.projects.some((p) => p.id === made.proj && p.root === fresh), made);
    made = await make({ name: 'again', root: filesDir, make: 'folder' });
    check('a folder with files in it is not taken for a new one', !made.ok && /not empty/.test(made.error ?? ''), made);
    made = await make({ name: 'gone', root: join(dataDir, 'no-such-folder') });
    check('a project in a folder that does not exist is refused', !made.ok && /not a directory/.test(made.error ?? ''), made);
    // ---- XCiteDB, for a project whose owner wants it ----
    {
      type Xcite = Extract<ServerMsg, { type: 'xciteAnswer' }>;
      const newProject = async (name: string, files: Record<string, string>, git = true) => {
        const root = join(dataDir, 'made', name);
        const p = await make({ name, root, make: 'folder', git });
        for (const [f, body] of Object.entries(files)) writeFileSync(join(root, f), body);
        return { proj: p.proj!, root, env: join(root, '.env.local') };
      };
      const xcite = async (proj: string, ask: Extract<ClientMsg, { type: 'xcite' }>['ask']) => {
        const id = ++asks;
        const got = c.wait<Xcite>((m) => m.type === 'xciteAnswer' && m.id === id, 60_000);
        c.send({ type: 'xcite', proj, id, ask });
        return got;
      };
      const app = await newProject('app', { 'bun.lock': '', 'CLAUDE.md': 'Be kind.' });
      check('a project that is not connected is left alone', !existsSync(app.env) && !existsSync(join(app.root, '.gitignore')) && readFileSync(join(app.root, 'CLAUDE.md'), 'utf8') === 'Be kind.');
      let x = await xcite(app.proj, { q: 'state' });
      check('nobody is signed in to XCiteDB at first', x.ok && !x.state?.email && x.state?.connected === false && x.state.server === xcitedb.url, x);
      x = await xcite(app.proj, { q: 'connect', name: 'app', newOrg: 'Acme' });
      check('connecting takes signing in', !x.ok && /Sign in/.test(x.error ?? '') && !xcitedb.projects.length, x);
      const who = { email: 'ann@example.com', password: 'long enough' };
      x = await xcite(app.proj, { q: 'signUp', ...who, org: 'Acme' });
      check('an account is made, solving the check again when it got harder', x.ok && x.need === 'verify' && xcitedb.users.get(who.email)?.org === 'Acme', x);
      x = await xcite(app.proj, { q: 'signIn', ...who });
      check('which has to confirm its address first', x.ok && x.need === 'verify' && !x.state, x);
      x = await xcite(app.proj, { q: 'resend', email: who.email });
      check('the confirmation is sent again on request', x.ok && xcitedb.resent === 1, x);
      x = await xcite(app.proj, { q: 'signUp', ...who, org: 'Acme' });
      check('an address that has an account is told to sign in', !x.ok && /Sign in with it/.test(x.error ?? ''), x);
      xcitedb.verify(who.email);
      x = await xcite(app.proj, { q: 'signIn', email: who.email, password: 'wrong' });
      check('a wrong password is refused', !x.ok && /not right/.test(x.error ?? ''), x);
      x = await xcite(app.proj, { q: 'signIn', ...who });
      const org = x.state?.orgs?.[0];
      check('signing in shows the organizations', x.ok && x.state?.email === who.email && org?.name === 'Acme', x);

      xcitedb.expire();
      xcitedb.failKeys = 1;
      x = await xcite(app.proj, { q: 'connect', name: 'app', org: org!.id });
      check('keys that fail leave no half-written file', !x.ok && /Try again/.test(x.error ?? '') && !existsSync(app.env), x);
      x = await xcite(app.proj, { q: 'connect', name: 'app', org: org!.id });
      check('and the next try goes on with the same project', x.ok && xcitedb.projects.length === 1 && x.made?.id === xcitedb.projects[0].project_id && (windows || !x.made.warning), x);
      const env = readFileSync(app.env, 'utf8');
      check('.env.local has the keys of a sandbox, and none that changes live data', /^XCITEDB_TEST_KEY=sk_test_/m.test(env) && /^XCITEDB_API_KEY=sk_test_/m.test(env) && /^VITE_XCITEDB_PUBLIC_KEY=pk_test_/m.test(env) && !/sk_live_|DEPLOY/.test(env) && env.includes(`XCITEDB_URL=${xcitedb.url}`), env);
      check('with the password that is shown only once', env.includes(`XCITEDB_ADMIN_PASSWORD="s3cret'#x"`), env);
      const status = execFileSync('git', ['status', '--porcelain', '-uall'], { cwd: app.root }).toString();
      check('git does not see the keys', !status.includes('.env.local') && status.includes('.gitignore'), status);
      if (!windows) check('nobody else on the computer can read them', (statSync(app.env).mode & 0o077) === 0);
      const told = readFileSync(join(app.root, 'CLAUDE.md'), 'utf8');
      check('Claude is told, below what the file said', told.startsWith('Be kind.\n\n') && told.includes('@xcitedbs/client/llms.txt') && !/[sp]k_(test|live)_\d/.test(told), told);
      if (!windows) check('the client is added with the package manager in use', x.made?.client === true && readFileSync(join(app.root, 'bun-asked'), 'utf8').trim() === 'add @xcitedbs/client', x);
      x = await xcite(app.proj, { q: 'connect', name: 'app', org: org!.id });
      check('a connected project is not connected over', !x.ok && /not written over/.test(x.error ?? '') && readFileSync(app.env, 'utf8') === env && xcitedb.projects.length === 1, x);

      // ---- its backend, and publishing it ----
      {
        type Answer = Extract<ServerMsg, { type: 'backendAnswer' }>;
        const backend = async (proj: string, ask: Extract<ClientMsg, { type: 'backend' }>['ask'], dir?: string) => {
          const id = ++asks;
          const got = c.wait<Answer>((m) => m.type === 'backendAnswer' && m.id === id, 60_000);
          c.send({ type: 'backend', proj, id, dir, ask });
          return got;
        };
        const project = xcitedb.projects[0].project_id;
        const live = xcitedb.live.get(project)!;
        const [name, box] = [...xcitedb.boxes][0];
        check('the sandbox is as strict as live, and has two people to try things as', xcitedb.boxes.size === 1 && box.strict.default_effect === 'deny' && box.spaces.enabled === true && box.people.length === 2, box);
        const vault = join(dataDir, 'xcitedb.json');
        check('the key for live data is kept apart, for this user only', /sk_live_/.test(readFileSync(vault, 'utf8')) && (windows || (statSync(vault).mode & 0o077) === 0));
        let a = await backend(app.proj, { q: 'state' });
        check('the checkout knows its sandbox; no password or key is sent', a.state?.box?.name === name && a.state.live && !/sk_|pk_|Try-/.test(JSON.stringify(a)), a);

        const rule = (policy_id: string, type: string, actions: string[], match_start: string) => {
          mkdirSync(join(app.root, 'xcitedb', 'control-plane', 'policies'), { recursive: true });
          writeFileSync(join(app.root, 'xcitedb', 'control-plane', 'policies', `${policy_id}.json`), JSON.stringify({ policy_id, effect: 'allow', subjects: { type }, actions, resources: { identifiers: [{ match_start }] } }));
        };
        const client = join(app.root, 'node_modules', '@xcitedbs', 'client');
        mkdirSync(client, { recursive: true });
        writeFileSync(join(client, 'package.json'), '{"type":"commonjs","main":"index.js","version":"0.0.1"}');
        writeFileSync(join(client, 'index.js'), FAKE_CLIENT);
        writeFileSync(join(app.root, '.gitignore'), `${readFileSync(join(app.root, '.gitignore'), 'utf8')}\nnode_modules\ndist\n`);
        rule('posts', 'app_user', ['read', 'list'], '/posts/');
        rule('notes', 'anonymous_app_client', ['read', 'write'], '/notes/');
        a = await backend(app.proj, { q: 'changed' });
        check('changed rules are told in plain words', a.changes?.length === 2 && a.changes.some((x) => x.name === 'posts' && x.says === 'Signed-in people can read everything in /posts/.' && !x.risky) && a.changes.some((x) => x.name === 'notes' && x.risky), a);
        const stands = async (proj = app.proj) => {
          const v = (await backend(proj, { q: 'compare' })).view!;
          return { v, says: (['sandbox', 'live'] as const).map((w) => v.items.filter((i) => i[w]).map((i) => `${i.name} ${i[w]!.is}`).sort().join(', ')) };
        };
        let s = await stands();
        check('what is not deployed is told, for the sandbox and for live', s.says.join(' | ') === 'notes new, posts new | notes new, posts new' && !s.v.problem, s);
        a = await backend(app.proj, { q: 'deploy', where: 'live' });
        check('live is not deployed to unseen', !a.ok && live.policies.length === 0, a);
        a = await backend(app.proj, { q: 'deploy', where: 'sandbox' });
        check('they go to the sandbox and not to live', a.changes?.length === 2 && box.policies.length === 2 && live.policies.length === 0, a);
        a = await backend(app.proj, { q: 'check' });
        const notes = a.check?.rows.find((r) => r.path === '/notes/');
        check('the check finds what visitors can change, by trying', !!a.check?.bad.some((b) => /not signed in can change what is in \/notes\//.test(b)) && notes?.visitor === 'read, change' && !!a.check?.rows.some((r) => r.path === '/posts/' && r.visitor === 'nothing' && r.other === 'read'), a);
        check('and leaves nothing behind', box.docs.size === 0, [...box.docs.keys()]);
        rmSync(join(app.root, 'xcitedb', 'control-plane', 'policies', 'notes.json'));
        s = await stands();
        check('what is gone from the files is told', s.says[0] === 'notes gone, posts same', s);
        a = await backend(app.proj, { q: 'deploy', where: 'sandbox' });
        check('and goes from the sandbox with the next deploy', a.changes?.[0]?.how === 'removed' && box.policies.length === 1, a);
        a = await backend(app.proj, { q: 'check' });
        check('with the rule gone nothing is unsafe', a.check?.bad.length === 0 && a.check.rows.length === 2, a);

        box.docs.set('/posts/1', { title: 'One' });
        a = await backend(app.proj, { q: 'functions', where: 'sandbox' });
        check('functions are shown, without those of XCiteDB itself', a.functions?.map((f) => f.name).join() === 'hello', a);
        a = await backend(app.proj, { q: 'try', name: 'hello', input: '{"name":"x"}', person: 'Alice' });
        check('a function is tried as a test person, with what it logged', a.ok && /"by": "Alice"/.test(a.text ?? '') && a.runs?.[0].ok === true && a.runs[0].logs[0]?.text === 'called', a);
        a = await backend(app.proj, { q: 'try', name: 'hello', input: '' });
        check('and says why it failed', a.ok && a.runs?.[0].ok === false && a.runs[0].error === 'no name', a);

        // ---- finding out what went wrong ----
        const alice = box.people[0].user_id;
        a = await backend(app.proj, { q: 'wrong', where: 'sandbox' });
        check('what failed is told with its input and its log', a.wrong?.length === 1 && a.wrong[0].fn === 'hello' && a.wrong[0].input === '' && a.wrong[0].logs.length === 1, a);
        const knock = (path: string) => fetch(`${xcitedb.url}/api/v1/json-documents?identifier=${path}`, { headers: { 'X-API-Key': /^VITE_XCITEDB_PUBLIC_KEY=(.+)$/m.exec(readFileSync(app.env, 'utf8'))![1], 'X-Test-Auth': 'required' } });
        await knock('/private/1');
        await knock('/private/1');
        a = await backend(app.proj, { q: 'why', where: 'sandbox', path: '/private/1', action: 'read' });
        check('a refusal is explained', a.why?.allowed === false && /not signed in may not read \/private\/1\. No rule allows it/.test(a.why.says), a);
        a = await backend(app.proj, { q: 'wrong', where: 'sandbox' });
        const no403 = a.wrong?.filter((w) => w.kind === 'refused') ?? [];
        check('and listed once, without what was tried to explain it', no403.length === 1 && a.wrong?.length === 2 && no403[0].count === 2 && no403[0].path === '/private/1', a);
        a = await backend(app.proj, { q: 'why', where: 'sandbox', person: 'Alice', path: '/posts/1', action: 'read' });
        check('what is allowed names the rule', a.why?.allowed === true || /posts/.test(a.why?.says ?? ''), a);
        box.spaces = { ...box.spaces, enforce_user_spaces: true };
        box.policies.push({ policy_id: 'w', effect: 'allow', subjects: { type: 'app_user' }, actions: ['write'], resources: { identifiers: [{ match_start: '/w/' }] } });
        a = await backend(app.proj, { q: 'why', where: 'sandbox', person: 'Alice', path: '/w/1', action: 'write' });
        check('private spaces stand above a rule that would allow it', a.why?.allowed === false && a.why.id === 'security/isolation', a);
        a = await backend(app.proj, { q: 'why', where: 'sandbox', person: 'Alice', path: '/w/1', action: 'delete' });
        box.policies.pop();
        box.spaces = { enabled: true, namespace_pattern: '/users/${user.id}' };

        // ---- a call again on a copy of live ----
        live.people.push({ user_id: 'u9', email: 'al@example.invalid', password: 'theirs', display_name: 'Al' });
        a = await backend(app.proj, { q: 'tryCopy', name: 'hello', input: '{"name":"y","save":"/copy"}', person: 'al@example.invalid', code: 'live' });
        check('a function runs in a copy of live as somebody who uses the app', a.ok && /"by": "Al"/.test(a.text ?? '') && xcitedb.asked.at(-1)?.overlay === true && xcitedb.asked.at(-1)?.effects_policy === 'log', a);
        check('and nothing of it stays, nor is anything changed for them', xcitedb.sessions.size === 0 && !live.docs.has('/copy') && !live.runs.length && live.people[0].password === 'theirs');
        a = await backend(app.proj, { q: 'tryCopy', name: 'hello', input: '{"name":"y"}', person: 'nobody@example.invalid', code: 'live' });
        check('somebody who is not there is said to be', !a.ok && /Nobody here is called/.test(a.error ?? ''), a);
        live.people.pop();

        // ---- versions ----
        a = await backend(app.proj, { q: 'versions', where: 'sandbox', name: 'hello' });
        check('the versions of a function are shown', a.versions?.map((v) => `${v.n}${v.active ? '*' : ''}`).join() === '2*,1', a);
        a = await backend(app.proj, { q: 'goBack', where: 'sandbox', name: 'hello', n: 1 });
        check('and one can be gone back to', a.versions?.find((v) => v.active)?.n === 1 && live.active === 2, a);
        a = await backend(app.proj, { q: 'goBack', where: 'sandbox', name: 'hello', n: 7 });
        check('but not to one that is gone', !a.ok && box.active === 1, a);

        // ---- calls kept as tests ----
        const callFile = join(app.root, 'xcitedb', 'calls', 'hello.json');
        a = await backend(app.proj, { q: 'keepCall', name: 'Greets', fn: 'hello', person: 'Alice', input: '{"name":"x","save":"/posts/2"}', needs: ['/posts/1'], expect: 'answer' });
        type Kept = { calls: { before: unknown; expect: { answer: Record<string, unknown> }; data?: unknown }[] };
        const calls = JSON.parse(readFileSync(callFile, 'utf8')) as Kept;
        check('a call is kept with the data it needs, and without what differs each time', a.ok && JSON.stringify(calls.calls[0].before) === '{"/posts/1":{"title":"One"}}' && JSON.stringify(calls.calls[0].expect.answer) === '{"hello":"x","by":"Alice","id":"{{Alice}}"}' && !readFileSync(callFile, 'utf8').includes(alice), calls);
        a = await backend(app.proj, { q: 'keepCall', name: 'Broken', fn: 'hello', input: '{}', needs: [], expect: 'answer' });
        check('one that fails is not kept as one that works', !a.ok && /it fails: no name/.test(a.error ?? '') && (JSON.parse(readFileSync(callFile, 'utf8')) as Kept).calls.length === 1, a);
        a = await backend(app.proj, { q: 'keepCall', name: 'Wants a name', fn: 'hello', input: '{}', needs: [], expect: 'fails' });
        const good = JSON.parse(readFileSync(callFile, 'utf8')) as Kept;
        good.calls[0].data = { '/posts/2': { name: 'x' }, '/posts/3': null };
        writeFileSync(callFile, JSON.stringify(good));
        const goodText = readFileSync(callFile, 'utf8');
        a = await backend(app.proj, { q: 'runCalls' });
        check('the kept calls run in sessions of their own, which are gone afterwards', a.results?.length === 2 && a.results.every((r) => r.ok) && xcitedb.sessions.size === 0 && !box.docs.has('/posts/2') && !live.docs.size, a);
        good.calls[0].data = { '/posts/2': { name: 'z' } };
        writeFileSync(callFile, JSON.stringify(good));
        a = await backend(app.proj, { q: 'runCalls', ids: ['hello/Greets'] });
        check('and say what is not as expected', a.results?.[0].ok === false && a.results[0].why === '/posts/2.name is x instead of z.', a);
        writeFileSync(callFile, goodText);
        const made = 'xcitedb/control-plane/profiles/made-up.json';
        a = await backend(app.proj, { q: 'savePart', path: made, text: '{"outbound":{"*":{"mode":"deny"}}}', hash: '' });
        a = await backend(app.proj, { q: 'keepCall', name: 'Outside', fn: 'hello', input: '{"name":"o"}', needs: [], outside: 'made-up', expect: 'works' });
        check('made-up answers have to be on live first', !a.ok, a);
        a = await backend(app.proj, { q: 'putProfile', name: 'made-up' });
        check('where they can be put by themselves', a.calls?.profiles[0]?.live === 'same' && live.profiles.size === 1 && !live.policies.length, a);
        a = await backend(app.proj, { q: 'keepCall', name: 'Outside', fn: 'hello', input: '{"name":"o"}', needs: [], outside: 'made-up', expect: 'works' });
        check('and a call can then go by them', a.ok && xcitedb.asked.at(-1)?.profile === 'made-up' && !xcitedb.asked.at(-1)?.inherit_secrets, a);
        a = await backend(app.proj, { q: 'dropCall', id: 'hello/Outside' });
        check('a kept call can be dropped', a.calls?.calls.map((x) => x.name).join() === 'Greets,Wants a name', a);
        rmSync(join(app.root, made));

        // One element: read, changed in its file, and compared with a server that somebody changed.
        const posts = 'xcitedb/control-plane/policies/posts.json';
        const file = (await backend(app.proj, { q: 'part', id: 'policy/posts' })).part!.files[0];
        a = await backend(app.proj, { q: 'savePart', path: posts, text: '{', hash: file.hash });
        check('a file that would not read is not saved', !a.ok && /would not read/.test(a.error ?? '') && readFileSync(join(app.root, posts), 'utf8') === file.text, a);
        a = await backend(app.proj, { q: 'savePart', path: posts, text: file.text, hash: 'old' });
        check('nor is one that was changed meanwhile', !a.ok && /changed meanwhile/.test(a.error ?? ''), a);
        a = await backend(app.proj, { q: 'savePart', path: 'xcitedb/control-plane/../../package.json', text: '{}', hash: '' });
        check('and nothing outside the control plane is', !a.ok && !readFileSync(join(app.root, 'package.json'), 'utf8').startsWith('{}'), a);
        const kept = { ...box.policies[0] };
        box.policies = [{ ...kept, actions: ['read'] }, { policy_id: 'hand', effect: 'allow', subjects: { type: 'app_user' }, actions: ['read'], resources: { identifiers: [{ match_start: '/x/' }] } }];
        s = await stands();
        check('what was changed or made on the server is told', s.says[0] === 'hand only, posts theirs', s);
        a = await backend(app.proj, { q: 'diff', id: 'policy/posts', where: 'sandbox' });
        check('with what differs', a.diff?.take === true && /\+ {4}"list"/.test(a.diff.files[0]?.diff ?? ''), a);
        a = await backend(app.proj, { q: 'take', id: 'policy/posts', where: 'sandbox' });
        check('and it can be taken into the files, where only that changes', a.ok && readFileSync(join(app.root, posts), 'utf8') === file.text.replace('["read","list"]', '["read"]'), readFileSync(join(app.root, posts), 'utf8'));
        a = await backend(app.proj, { q: 'take', id: 'policy/hand', where: 'sandbox' });
        check('as can what has no file', a.ok && existsSync(join(app.root, 'xcitedb/control-plane/policies/hand.json')), a);
        rmSync(join(app.root, 'xcitedb/control-plane/policies/hand.json'));
        writeFileSync(join(app.root, posts), file.text.replace('"effect"', '"efect"'));
        s = await stands();
        const no = s.v.items.find((i) => i.name === 'posts')?.sandbox;
        a = await backend(app.proj, { q: 'deploy', where: 'sandbox' });
        check('what XCiteDB would refuse is told, and why', no?.is === 'blocked' && no.fix === 'effect is missing' && !a.ok && /posts: effect is missing/.test(a.error ?? ''), { no, a });
        writeFileSync(join(app.root, posts), file.text);
        box.policies = [kept];
        a = await backend(app.proj, { q: 'setSecret', where: 'sandbox', id: 'email.api.key', value: 'abc-secret-1' });
        check('a secret goes to the server only, and is not shown', a.secrets?.find((x) => x.id === 'email.api.key')?.sandbox === true && box.secrets.has('email.api.key') && !live.secrets.size && !JSON.stringify(a).includes('abc-secret'), a);
        const [json, yaml] = ['{\n  "a": ["x", "y"],\n  "b": 1\n}\n', '# why\na: 1 # so\nb:\n  - x\n'];
        check('a form changes one value of a file and leaves the rest', setValue(json, ['b'], undefined) === '{\n  "a": ["x", "y"]\n}\n' && setValue(json, ['c', 'd'], 2) === json.replace('1\n', '1,\n  "c": {\n    "d": 2\n  }\n') && setValue(json, ['a'], ['z']) === json.replace('"x", "y"', '"z"') && setValue(yaml, ['a'], 2, true) === yaml.replace('1', '2') && setValue(yaml, ['c'], true, true) === `${yaml}c: true\n`, setValue(json, ['c', 'd'], 2) + setValue(yaml, ['c'], true, true));

        // Another checkout gets a sandbox of its own, and takes it along when it goes.
        execFileSync('git', ['add', '-A'], { cwd: app.root });
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'first'], { cwd: app.root });
        c.send({ type: 'worktreeAdd', proj: app.proj, name: 'other' });
        const until = async (is: () => boolean) => {
          for (let i = 0; i < 100 && !is(); i++) await new Promise((f) => setTimeout(f, 100));
          return is();
        };
        check('a worktree gets a sandbox of its own', await until(() => xcitedb.boxes.size === 2), [...xcitedb.boxes.keys()]);
        const side = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: app.root }).toString().split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)).at(-1)!;
        check('and its own keys', await until(() => existsSync(join(side, '.env.local'))) && /^XCITEDB_API_KEY=sk_test_/m.test(readFileSync(join(side, '.env.local'), 'utf8')) && !readFileSync(join(side, '.env.local'), 'utf8').includes(/^XCITEDB_API_KEY=(.+)$/m.exec(readFileSync(app.env, 'utf8'))![1]));
        c.send({ type: 'worktreeRemove', proj: app.proj, path: side, force: true });
        check('which goes when the worktree is removed', await until(() => xcitedb.boxes.size === 1) && xcitedb.boxes.has(name), [...xcitedb.boxes.keys()]);

        if (!windows) {
          rmSync(join(app.root, 'bun.lock'));
          const pack = (build: string) => writeFileSync(join(app.root, 'package.json'), JSON.stringify({ name: 'app', scripts: { build: 'node build.cjs' }, devDependencies: { vite: '*' } })) ?? writeFileSync(join(app.root, 'build.cjs'), `require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/index.html', ${build})`);
          const vercel = () => JSON.parse(readFileSync(process.env.FAKE_VERCEL_FILE!, 'utf8')) as { asked: string[]; live: string };
          const publish = async (o: { name?: string } = {}) => {
            const look = (await backend(app.proj, { q: 'publishLook' })).look!;
            let r = await backend(app.proj, { q: 'publish', name: o.name ?? look.name, planHash: look.backend?.changes.length ? look.backend.planHash : undefined });
            for (let i = 0; i < 150 && r.run?.state === 'going'; i++) {
              await new Promise((f) => setTimeout(f, 200));
              r = await backend(app.proj, { q: 'publishRun' });
            }
            return { look, run: r.run! };
          };
          const keys = readFileSync(app.env, 'utf8');
          const secret = /^XCITEDB_API_KEY=(.+)$/m.exec(keys)![1];
          pack(`'key ${secret}'`);
          let p = await publish();
          check('what would be published is shown first', p.look.account === 'tester' && !p.look.linked && p.look.backend?.changes[0]?.name === 'posts', p.look);
          check('a site with a secret key in it is not published', p.run.state === 'failed' && /secret key/.test(p.run.error ?? '') && live.policies.length === 0 && !vercel().asked.some((x) => /^(link|deploy)/.test(x)), p.run);
          pack('process.env.VITE_XCITEDB_PUBLIC_KEY');
          const kept = readFileSync(callFile, 'utf8');
          writeFileSync(callFile, kept.replace('"hello": "x"', '"hello": "q"'));
          p = await publish();
          check('nor is anything when a kept call gives something else', p.run.state === 'failed' && /hello: Greets\. The answer\.hello is x instead of q/.test(p.run.error ?? '') && live.policies.length === 0, p.run);
          writeFileSync(callFile, kept);
          p = await publish({ name: 'taken' });
          check('the name of another site is refused', p.run.state === 'failed' && /already/.test(p.run.error ?? ''), p.run);
          p = await publish();
          check('publishing goes through, and the site may use the backend', p.run.state === 'done' && p.run.url === xcitedb.url && live.policies.length === 1 && live.origins.includes(xcitedb.url), p.run);
          const sent = vercel().asked.find((x) => x.startsWith('deploy')) ?? '';
          check('the site is built with the public key of live', /^pk_live_/.test(readFileSync(join(app.root, 'dist', 'index.html'), 'utf8')) && /VITE_XCITEDB_PUBLIC_KEY=pk_live_/.test(sent), sent);
          check('and the host gets no other key', !/sk_|TEST|ADMIN/.test(sent), sent);
          check('.env.local stays as it was, and git clean of the link', readFileSync(app.env, 'utf8') === keys && !execFileSync('git', ['status', '--porcelain'], { cwd: app.root }).toString().includes('.vercel'));
          const first = vercel().live;
          p = await publish();
          check('the next one replaces it', p.run.state === 'done' && p.look.linked && vercel().live !== first, p.run);
          a = await backend(app.proj, { q: 'publishUndo' });
          check('it can be taken back', a.ok && vercel().live === first, a);
          p = await publish();
          check('and what is published after that is shown again', p.run.state === 'done' && /site-3/.test(vercel().live), vercel());
          a = await backend(app.proj, { q: 'health' });
          check('the published app is looked at', a.health?.up === true && a.health.note === 'Working', a);
          live.runs.push({ function_name: 'hello', ts_ms: Date.now(), http_status: 500, detail: 'broke' });
          a = await backend(app.proj, { q: 'health' });
          check('and what failed there is told', a.health?.errors[0]?.fn === 'hello' && /1 failed call/.test(a.health.note), a);
        }

        // A connection made before there were sandboxes: its key for live data leaves the file.
        const old = await newProject('old', {});
        const text = readFileSync(app.env, 'utf8');
        const deploy = (JSON.parse(readFileSync(vault, 'utf8')) as { live: Record<string, { deploy: string }> }).live[project].deploy;
        writeFileSync(old.env, `MINE=1\n${/^XCITEDB_URL=.*$/m.exec(text)![0]}\nXCITEDB_PROJECT_ID=${project}\nXCITEDB_DEPLOY_KEY=${deploy}\nVITE_XCITEDB_PUBLIC_KEY=pk_live_1\n`);
        a = await backend(old.proj, { q: 'box' });
        const now = readFileSync(old.env, 'utf8');
        check('an older connection gets a sandbox, and its live key leaves the file', a.ok && !!a.state?.box && now.startsWith('MINE=1\n') && !now.includes(deploy) && /^VITE_XCITEDB_PUBLIC_KEY=pk_test_/m.test(now), { a, now });

        // One that its owner connected by hand, with names of their own.
        const hand = await newProject('hand', { 'package.json': '{"scripts":{"deploy:xcitedb":"node x.js"}}', '.env.local': `XCITEDB_BASE_URL=${xcitedb.url}\nXCITEDB_SECRET_API_KEY=${deploy}\n` }, false);
        mkdirSync(join(hand.root, 'node_modules', '@xcitedbs'), { recursive: true });
        cpSync(client, join(hand.root, 'node_modules', '@xcitedbs', 'client'), { recursive: true });
        mkdirSync(join(hand.root, 'services', 'xcitedb', 'control-plane', 'policies'), { recursive: true });
        writeFileSync(join(hand.root, 'services', 'xcitedb', 'control-plane', 'policies', 'mine.json'), JSON.stringify({ effect: 'allow', subjects: { type: 'app_user' }, actions: ['read'], resources: { identifiers: [{ match_start: '/m/' }] } }));
        const handEnv = readFileSync(hand.env, 'utf8');
        a = await backend(hand.proj, { q: 'box' });
        check('a project connected by hand gets a sandbox, and its keys file stays as it is', a.ok && a.state?.own === true && !!a.state.box && readFileSync(hand.env, 'utf8') === handEnv, a);
        s = await stands(hand.proj);
        check('its files are found and compared, and its own deploy command', s.says[0] === 'mine same' && /mine new/.test(s.says[1]) && s.v.base === join('services', 'xcitedb') && /deploy:xcitedb/.test(s.v.script ?? ''), s);
        a = await backend(hand.proj, { q: 'deploy', where: 'live', planHash: 'old' });
        check('a deploy to live that is not what was looked at is refused', !a.ok && /changed since you looked/.test(a.error ?? '') && !live.policies.some((x) => x.policy_id === 'mine'), a);
        a = await backend(hand.proj, { q: 'deploy', where: 'live', planHash: s.v.live?.planHash });
        check('one that is goes there', a.ok && live.policies.some((x) => x.policy_id === 'mine') && !JSON.stringify(a).includes('sk_live'), a);

        if (process.platform !== 'win32') {
          type Ev = Extract<ServerMsg, { type: 'claudeEvent' }>;
          c.send({ type: 'createTab', proj: app.proj, kind: 'claude', agent: 'codex' });
          await c.wait((m) => m.type === 'projects' && !!m.projects.find((q) => q.id === app.proj)?.tabs.some((t) => t.agent === 'codex'));
          const tab = c.projects.find((q) => q.id === app.proj)!.tabs.find((t) => t.agent === 'codex')!.id;
          const say = async (text: string) => {
            const got = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'text' && m.event.text.includes(`said: ${text}`), 15_000);
            const end = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'result', 15_000);
            c.send({ type: 'claudeSend', proj: app.proj, tab, text });
            const e = (await got).event;
            await end;
            return e.k === 'text' ? e.text : '';
          };
          const t = await say('tools');
          check('Codex gets the tools for the browser and the backend', /browser: .*screenshot/.test(t) && /backend: .*try_function/.test(t) && t.includes(`Sandbox: ${name}`), t);
          check('and nobody without the secret does, nor a web page', (t.match(/guess 401; page 401/g) ?? []).length === 2, t);
          c.send({ type: 'claudeMode', proj: app.proj, tab, mode: 'read' });
          await c.wait((m) => m.type === 'projects' && m.projects.find((q) => q.id === app.proj)?.tabs.find((x) => x.id === tab)?.mode === 'read');
          const look = await say('tools again');
          check('when it may only read, it gets the tools that read', /backend: .*check_access/.test(look) && /run_tests/.test(look) && /what_failed/.test(look) && !/try_function|apply|view_as/.test(look), look);
          c.send({ type: 'closeTab', proj: app.proj, tab });
        }
      }

      const py = await newProject('py', { 'pyproject.toml': '', '.env.local': 'MINE=1', 'AGENTS.md': 'Hello.\n', 'CLAUDE.md': '@AGENTS.md\n' }, false);
      x = await xcite(py.proj, { q: 'connect', name: 'py', newOrg: 'Second' });
      check('a project that is not JavaScript gets no package', x.ok && x.made?.client === false && !x.made.warning && !existsSync(join(py.root, 'package.json')), x);
      check('an organization can be made on the way', xcitedb.orgs.at(-1)?.name === 'Second' && xcitedb.projects.at(-1)?.org_id === xcitedb.orgs.at(-1)?.org_id, xcitedb.orgs);
      check('what was in .env.local stays', readFileSync(py.env, 'utf8').startsWith('MINE=1\n\n# XCiteDB'), readFileSync(py.env, 'utf8'));
      check('agents that share AGENTS.md are told there, once', x.made?.told.join() === 'AGENTS.md' && readFileSync(join(py.root, 'CLAUDE.md'), 'utf8') === '@AGENTS.md\n', x);

      const leaky = await newProject('leaky', { '.env.local': 'A=1\n' });
      execFileSync('git', ['add', '.env.local'], { cwd: leaky.root });
      const before = xcitedb.projects.length;
      x = await xcite(leaky.proj, { q: 'connect', name: 'leaky', org: org!.id });
      check('no keys are made for a .env.local that git has', !x.ok && /git rm --cached/.test(x.error ?? '') && xcitedb.projects.length === before, x);

      if (!windows) {
        const off = await newProject('off', { 'bun.lock': '', fail: '' });
        x = await xcite(off.proj, { q: 'connect', name: 'off', org: org!.id });
        check('a client that cannot be installed is said, and the project is connected', x.ok && x.made?.client === false && /bun add/.test(x.made.warning ?? '') && existsSync(off.env), x);
      }

      x = await xcite(app.proj, { q: 'signOut' });
      check('signing out ends the session', x.ok && !x.state?.email && x.state?.connected === true, x);
      xcitedb.users.set('two@example.com', { password: 'password', verified: true, totp: true });
      x = await xcite(app.proj, { q: 'signIn', email: 'two@example.com', password: 'password' });
      check('an account with an authenticator app is asked for its code', x.ok && x.need === 'code' && !x.state, x);
      x = await xcite(app.proj, { q: 'code', code: '000000' });
      check('a wrong code is refused', !x.ok && /not right/.test(x.error ?? ''), x);
      x = await xcite(app.proj, { q: 'code', code: '123 456' });
      check('the right one signs in', x.ok && x.state?.email === 'two@example.com', x);
      xcitedb.stop();
    }
    if (fakeGh) {
      type Gh = Extract<ServerMsg, { type: 'ghAnswer' }>;
      const gh = async (ask: Extract<ClientMsg, { type: 'gh' }>['ask'], inProj?: string) => {
        const id = ++asks;
        const got = c.wait<Gh>((m) => m.type === 'ghAnswer' && m.id === id, 60_000);
        c.send({ type: 'gh', proj: inProj, id, ask });
        return got;
      };
      const who = await gh({ q: 'account' });
      check('the GitHub account is known', who.ok && who.account?.installed === true && who.account.login === 'tester', who);
      check('with the organizations a repository can go to', who.account?.orgs?.join() === 'acme,other-org', who);
      const hub = join(dataDir, 'made', 'hub');
      made = await make({ name: 'hub', root: hub, make: 'folder', github: 'private', owner: 'acme' });
      const hubProj = made.proj!;
      let hubSt = c.wait<Status>((m) => m.type === 'gitStatus' && m.proj === hubProj);
      c.send({ type: 'gitStatus', proj: hubProj });
      check('a new project can be put on GitHub', made.ok && !made.warning && (await hubSt).remote === 'origin' && existsSync(join(process.env.FAKE_GH_DIR!, 'hub.git')), made);
      check('under an organization', readFileSync(join(process.env.FAKE_GH_DIR!, 'last-created'), 'utf8') === 'acme/hub');
      did = await gitOp({ op: 'publish', name: 'fresh', private: true }, c.projects.find((p) => p.root === fresh)!.id);
      check('an existing project can be put on GitHub', did.ok && /github\.com\/tester\/fresh/.test(did.url ?? ''), did);
      did = await gitOp({ op: 'publish', name: 'fresh', private: true }, c.projects.find((p) => p.root === fresh)!.id);
      check('a repository is not published twice', !did.ok && /already connected/.test(did.error ?? ''), did);
      // First commit in the new project, pushed, then cloned as another project.
      writeFileSync(join(hub, 'readme.md'), '# hub');
      for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false']]) execFileSync('git', ['config', k, v], { cwd: hub });
      did = await gitOp({ op: 'commit', message: 'first', push: true }, hubProj);
      hubSt = c.wait<Status>((m) => m.type === 'gitStatus' && m.proj === hubProj);
      c.send({ type: 'gitStatus', proj: hubProj });
      check('the first commit is pushed to the new repository', did.ok && !did.error && !!(await hubSt).upstream, did);
      mkdirSync(join(dataDir, 'made', 'copies'));
      made = await make({ name: 'copy', root: join(dataDir, 'made', 'copies'), make: 'clone', repo: 'tester/hub' });
      check('a repository is cloned into a new project', made.ok && existsSync(join(dataDir, 'made', 'copies', 'hub', 'readme.md')), made);

      // ---- Issues ----
      let ans = await gh({ q: 'issueCreate', title: 'The title is wrong', body: 'It says **demo**.' }, hubProj);
      check('an issue is created', ans.ok && ans.issue?.number === 1 && ans.issue.open && ans.issue.body.includes('demo') && ans.issue.labels[0]?.name === 'bug', ans);
      await gh({ q: 'issueCreate', title: 'Another', body: '' }, hubProj);
      ans = await gh({ q: 'issues', open: true }, hubProj);
      check('open issues are listed', ans.ok && ans.issues?.length === 2 && ans.issues.every((i) => i.author === 'tester' && i.updated > 0), ans);
      ans = await gh({ q: 'issueComment', number: 1, body: 'On it.' }, hubProj);
      check('a comment is added to an issue', ans.ok && ans.issue?.comments.length === 1 && ans.issue.comments[0].body === 'On it.', ans);
      ans = await gh({ q: 'issueState', number: 1, open: false }, hubProj);
      const closedList = await gh({ q: 'issues', open: false }, hubProj);
      check('an issue is closed', ans.ok && ans.issue?.open === false && closedList.issues?.length === 1, [ans, closedList]);
      ans = await gh({ q: 'issue', number: 99 }, hubProj);
      check('an issue that does not exist is reported', !ans.ok && !!ans.error, ans);

      // ---- Pull requests ----
      ans = await gh({ q: 'pullCreate' }, hubProj);
      check('a pull request is not opened from the default branch', !ans.ok && /Make a branch/.test(ans.error ?? ''), ans);
      await gitOp({ op: 'branch', name: 'work' }, hubProj);
      writeFileSync(join(hub, 'readme.md'), '# hub\nmore');
      await gitOp({ op: 'commit', message: 'say more' }, hubProj);
      ans = await gh({ q: 'pull' }, hubProj);
      check('a branch starts without a pull request', ans.ok && ans.pull === null, ans);
      ans = await gh({ q: 'pullCreate' }, hubProj);
      check('a pull request is opened, after pushing the branch', ans.ok && ans.pull?.number === 7 && ans.pull.title === 'say more' && ans.pull.checks === 'passing' && /pull\/7/.test(ans.url ?? ''), ans);
      ans = await gh({ q: 'pulls', open: true }, hubProj);
      check('open pull requests are listed', ans.ok && ans.pulls?.length === 1 && ans.pulls[0].head === 'work' && ans.pulls[0].author === 'tester', ans);
      ans = await gh({ q: 'pullView', number: 7 }, hubProj);
      check('a pull request shows its reviews and the comments on lines', ans.ok && ans.pullDetail?.reviews.length === 1 && ans.pullDetail.reviews[0].state === 'changes_requested' && ans.pullDetail.lineComments[0]?.path === 'readme.md' && ans.pullDetail.mergeable === 'yes' && ans.pullDetail.decision === 'changes_requested', ans);
      ans = await gh({ q: 'pullDiff', number: 7 }, hubProj);
      check('a pull request shows what it changes', ans.ok && /^\+more$/m.test(ans.diff ?? ''), ans);
      ans = await gh({ q: 'pullComment', number: 7, body: 'Renamed.' }, hubProj);
      check('a comment is added to a pull request', ans.ok && ans.pullDetail?.comments[0]?.body === 'Renamed.', ans);
      ans = await gh({ q: 'pullMerge', number: 7, how: 'squash' }, hubProj);
      const closedPulls = await gh({ q: 'pulls', open: false }, hubProj);
      check('a pull request is merged', ans.ok && ans.pullDetail?.state === 'merged' && closedPulls.pulls?.length === 1, [ans, closedPulls]);
      ans = await gh({ q: 'pullMerge', number: 7, how: 'squash' }, hubProj);
      check('merging it twice is reported', !ans.ok && !!ans.error, ans);
      await gitOp({ op: 'switch', name: 'main' }, hubProj);
      await gitOp({ op: 'branch', name: 'issue-1-say-even-more' }, hubProj);
      writeFileSync(join(hub, 'readme.md'), '# hub\nmore\nand more');
      await gitOp({ op: 'commit', message: 'say even more' }, hubProj);
      ans = await gh({ q: 'pullCreate' }, hubProj);
      const ghState = join(process.env.FAKE_GH_DIR!, 'state.json');
      const onHub = JSON.parse(readFileSync(ghState, 'utf8')) as { pull: { body: string; statusCheckRollup: unknown[] } };
      check("a pull request from an issue's branch says which issue it closes", ans.ok && onHub.pull.body === 'Closes #1', [ans, onHub.pull.body]);
      check('a pull request says when someone else reviewed it', (ans.pull?.reviewed ?? 0) > 0 && ans.pull?.decision === 'changes_requested', ans.pull);
      ans = await gh({ q: 'pullLog', number: 7 }, hubProj);
      check('there is no failing log while the checks pass', !ans.ok && /No check/.test(ans.error ?? ''), ans);
      onHub.pull.statusCheckRollup = [
        { name: 'test', workflowName: 'CI', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/tester/repo/actions/runs/55/job/9' },
        { name: 'lint', workflowName: 'CI', status: 'IN_PROGRESS' },
      ];
      writeFileSync(ghState, JSON.stringify(onHub));
      ans = await gh({ q: 'pullView', number: 7 }, hubProj);
      const runs = ans.pullDetail?.checkRuns ?? [];
      check('a pull request lists its checks', ans.pullDetail?.checks === 'failing' && runs.length === 2 && runs[0].name === 'CI / test' && runs[0].state === 'failing' && runs[0].run === '55' && runs[1].state === 'pending', runs);
      ans = await gh({ q: 'pullLog', number: 7 }, hubProj);
      check('and what the failing ones printed', ans.ok && /boom in run 55/.test(ans.log ?? ''), ans);

      // GitHub Actions.
      ans = await gh({ q: 'runs' }, hubProj);
      const all = ans.runs ?? [];
      check(
        'the runs of the workflows are listed',
        ans.ok && all.length === 3 && all[0].id === 103 && all[0].status === 'running' && all[0].branch === 'feature' && all[1].result === 'failure' && all[1].workflow === 'CI' && all[1].path === '.github/workflows/ci.yml' && all[1].mine === true && all[2].actor === 'someone' && all[2].mine === false && all[2].event === 'workflow_dispatch',
        ans,
      );
      ans = await gh({ q: 'runs', branch: 'feature' }, hubProj);
      const ofDeploy = await gh({ q: 'runs', workflow: 12 }, hubProj);
      check('of one branch or one workflow', ans.runs?.length === 1 && ans.runs[0].id === 103 && ofDeploy.runs?.length === 1 && ofDeploy.runs[0].id === 101, [ans, ofDeploy]);
      ans = await gh({ q: 'run', id: 102 }, hubProj);
      const jobs = ans.run?.jobs ?? [];
      check('a run shows its jobs and their steps', ans.ok && jobs.length === 2 && jobs[1].name === 'test' && jobs[1].result === 'failure' && jobs[1].steps[2].name === 'Run tests' && jobs[1].steps[2].result === 'failure' && jobs[0].result === 'success', ans);
      ans = await gh({ q: 'runLog', id: 102 }, hubProj);
      const ofJob = await gh({ q: 'runLog', id: 102, job: 1022 }, hubProj);
      check('and what its failing steps printed', ans.ok && /boom in run 102/.test(ans.log ?? '') && /boom in job 1022/.test(ofJob.log ?? ''), [ans, ofJob]);
      ans = await gh({ q: 'runCancel', id: 102 }, hubProj);
      check('a finished run cannot be cancelled', !ans.ok && /completed/.test(ans.error ?? ''), ans);
      ans = await gh({ q: 'runRerun', id: 102, failed: true }, hubProj);
      const reran = (JSON.parse(readFileSync(ghState, 'utf8')) as { runs: { id: number; rerun?: string }[] }).runs.find((r) => r.id === 102);
      check('its failed jobs are run again', ans.ok && ans.run?.status === 'queued' && ans.run.attempt === 2 && reran?.rerun === 'failed', [ans, reran]);
      ans = await gh({ q: 'runCancel', id: 103 }, hubProj);
      check('a run in progress is cancelled', ans.ok && ans.run?.status === 'done' && ans.run.result === 'cancelled', ans);
      ans = await gh({ q: 'runRerun', id: 103 }, hubProj);
      check('and run again whole', ans.ok && ans.run?.attempt === 2, ans);
      ans = await gh({ q: 'workflows' }, hubProj);
      check('the workflows with a file are listed', ans.ok && ans.workflows?.map((w) => w.name).join() === 'CI,Deploy' && ans.workflows[1].path === '.github/workflows/deploy.yml', ans);
      ans = await gh({ q: 'workflowFile', path: '.github/workflows/deploy.yml', ref: 'main' }, hubProj);
      check("a workflow's file can be read", ans.ok && /workflow_dispatch/.test(ans.text ?? '') && /dry_run/.test(ans.text ?? ''), ans);
      ans = await gh({ q: 'workflowFile', path: '../../etc/passwd' }, hubProj);
      check('but no other file', !ans.ok, ans);
      ans = await gh({ q: 'workflowRun', workflow: 12, ref: 'main', inputs: { environment: 'staging', dry_run: 'true' } }, hubProj);
      const started = (JSON.parse(readFileSync(ghState, 'utf8')) as { runs: { event: string; head_branch: string; inputs?: Record<string, string> }[] }).runs[0];
      check('a workflow is started by hand with its inputs', ans.ok && started.event === 'workflow_dispatch' && started.head_branch === 'main' && started.inputs?.environment === 'staging' && started.inputs.dry_run === 'true', [ans, started]);
      ans = await gh({ q: 'workflowRun', workflow: 11, ref: 'main' }, hubProj);
      check('one without a manual trigger says so', !ans.ok && /workflow_dispatch/.test(ans.error ?? ''), ans);
      ans = await gh({ q: 'workflowRun', workflow: 12, ref: 'main', inputs: { 'bad key': 'x' } }, hubProj);
      check('an input needs a plain name', !ans.ok, ans);
      for (const p of c.projects.filter((x) => x.root.startsWith(join(dataDir, 'made')))) c.send({ type: 'deleteProject', proj: p.id });
    } else {
      c.send({ type: 'deleteProject', proj: c.projects.find((p) => p.root === fresh)!.id });
    }
    await c.wait((m) => m.type === 'projects' && m.projects.length === before + 1);
    for (const f of ['theirs.txt', 'mine.txt', 'junk.txt']) rmSync(join(filesDir, f), { force: true });
    writeFileSync(join(filesDir, 'b.txt'), 'forced');

    const bad = c.wait<Extract<ServerMsg, { type: 'error' }>>((m) => m.type === 'error');
    c.send({ type: 'createTab', proj: repo, cwd: join(filesDir, 'nowhere') });
    check('a tab is not opened in a folder that does not exist', /not a directory/.test((await bad).message));

    c.send({ type: 'deleteProject', proj: repo });
    await c.wait((m) => m.type === 'projects' && m.projects.length === before);
    clear(join(filesDir, '.claude'));
    clear(join(filesDir, '.git'));
    writeFileSync(join(filesDir, 'a.md'), '# title');
  }

  c.send({ type: 'closeTab', proj, tab: ftab });
  await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 2);
  shown = await reveal(join(filesDir, 'a.md'));
  const made = c.projects[0].tabs[2];
  check('a Files tab is made when there is none', made?.type === 'files' && made.id === shown.tab, c.projects[0].tabs);
  c.send({ type: 'closeTab', proj, tab: shown.tab });
  await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 2);
  clear(filesDir);

  // ---- a command clicked in another tab lands in a shell tab's command line ----
  {
    type Draft = Extract<ServerMsg, { type: 'shellDraft' }>;
    const before = c.projects[0].tabs;
    const shells = before.filter((t) => t.type === 'shell');
    const from = shells[shells.length - 1];
    const draft = c.wait<Draft>((m) => m.type === 'shellDraft');
    c.send({ type: 'shellReveal', proj, text: 'npm run build', from: from.id });
    const d = await draft;
    const want = shells.find((t) => !t.busy && t.cwd === from.cwd);
    check('a clicked command goes to a free shell tab in the same folder', d.text === 'npm run build' && d.tab === want?.id && c.projects[0].tabs.length === before.length, [d.tab, shells.map((t) => [t.id, t.cwd, t.busy])]);
    // While every shell is running something, the command gets a shell tab of its own.
    for (const t of shells) c.send({ type: 'run', proj, tab: t.id, text: isPowerShell ? 'Start-Sleep 3' : 'sleep 3' });
    await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.filter((t) => t.type === 'shell').every((t) => t.busy));
    const second = c.wait<Draft>((m) => m.type === 'shellDraft');
    c.send({ type: 'shellReveal', proj, text: 'git status' });
    const d2 = await second;
    const fresh = c.projects[0].tabs.find((t) => t.id === d2.tab);
    check('busy shells are left alone and a new shell tab is made', !shells.some((t) => t.id === d2.tab) && fresh?.type === 'shell' && c.projects[0].tabs.length === before.length + 1, c.projects[0].tabs.map((t) => t.type));
    c.send({ type: 'closeTab', proj, tab: d2.tab });
    await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === before.length && m.projects[0].tabs.every((t) => !t.busy), 15_000);
  }

  // ---- Browser tab: a page on the server, streamed and driven ----
  {
    const bin = mkdtempSync(join(tmpdir(), 'lightshell-bin-'));
    writeFileSync(join(bin, 'chromium-browser'), '#!/bin/sh\nexec /snap/bin/chromium "$@"\n');
    writeFileSync(join(bin, 'google-chrome'), '#!/bin/bash\nexec -a "$0" /opt/google/chrome/chrome "$@"\n');
    const data = join(bin, '.lightshell', 'data', 'browser-profile');
    const snapped = profileFor(join(bin, 'chromium-browser'), data, '/home/someone');
    // Snaps are of Linux, and so is the way the folder is written here.
    if (!windows) check(
      'a browser from a snap keeps its profile where the snap may write',
      snapOf(join(bin, 'chromium-browser')) === 'chromium' && /^\/home\/someone\/snap\/chromium\/common\/lightshell\/[0-9a-f]{12}$/.test(snapped) && snapped !== profileFor(join(bin, 'chromium-browser'), data + '2', '/home/someone'),
      snapped,
    );
    check('any other browser keeps it in the data folder', snapOf(join(bin, 'google-chrome')) === undefined && profileFor(join(bin, 'google-chrome'), data) === data && profileFor(join(bin, 'missing'), data) === data);
    clear(bin);
  }
  if (!findBrowser()) console.log('skip the Browser tab checks: no Chrome, Chromium or Edge on this machine');
  else {
    type StateMsg = Extract<ServerMsg, { type: 'browserState' }>;
    c.send({ type: 'createTab', proj, kind: 'browser' });
    await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 3);
    const btab = c.projects[0].tabs[2].id;
    const opened = c.wait<StateMsg>((m) => m.type === 'browserState' && m.tab === btab, 40_000);
    const firstFrame = c.wait<Extract<ServerMsg, { type: 'browserFrame' }>>((m) => m.type === 'browserFrame', 40_000);
    c.send({ type: 'browserOpen', proj, tab: btab, width: 800, height: 600 });
    const first = await opened;
    check('the browser starts and reports a blank page', first.state?.url === 'about:blank', first);
    const f = await firstFrame;
    check('a picture of the page arrives', f.width === 800 && f.height === 600 && Buffer.from(f.data, 'base64').subarray(0, 2).toString('hex') === 'ffd8', [f.width, f.height]);
    // The server's own sign-in page is a handy local page to drive.
    const own = `http://127.0.0.1:${port}/`;
    const arrived = c.wait<StateMsg>((m) => m.type === 'browserState' && m.state?.url === own && !m.state.loading && m.state.title === 'lightshell', 30_000);
    c.send({ type: 'browserNav', proj, tab: btab, url: `127.0.0.1:${port}` });
    check('it opens a local address typed without http', (await arrived).state?.title === 'lightshell');
    await c.wait((m) => m.type === 'projects' && m.projects[0]?.tabs[2]?.url === own, 3000).catch(() => undefined);
    check('the tab remembers its address', c.projects[0].tabs[2].url === own, c.projects[0].tabs[2]);
    // A web address clicked in another tab opens in the Browser tab that is already there.
    const clicked = `http://127.0.0.1:${port}/?clicked`;
    const shown = c.wait<Extract<ServerMsg, { type: 'tabRevealed' }>>((m) => m.type === 'tabRevealed');
    const landed = c.wait<StateMsg>((m) => m.type === 'browserState' && m.state?.url === clicked, 30_000);
    c.send({ type: 'browserReveal', proj, url: clicked });
    check('a clicked web address opens in the Browser tab', (await shown).tab === btab && (await landed).tab === btab && c.projects[0].tabs.filter((t) => t.type === 'browser').length === 1);
    // Type into the sign-in box and submit: the page then shows the server's refusal.
    await new Promise((r) => setTimeout(r, 800));
    for (const key of ['n', 'o', 'p', 'e', 'Enter']) {
      c.send({ type: 'browserKey', proj, tab: btab, kind: 'down', key, code: '' });
      c.send({ type: 'browserKey', proj, tab: btab, kind: 'up', key, code: '' });
    }
    const changed = await c.wait((m) => m.type === 'browserFrame', 10_000).then(() => true, () => false);
    check('typing into the page changes it', changed);
    const shot = c.wait<Extract<ServerMsg, { type: 'browserShot' }>>((m) => m.type === 'browserShot' && m.id === 9001, 20_000);
    c.send({ type: 'browserShot', proj, tab: btab, id: 9001 });
    const pic = await shot;
    check('a picture of the page is taken for another tab, with its address', pic.ok && !!pic.url?.startsWith(own) && Buffer.from(pic.image?.data ?? '', 'base64').subarray(0, 2).toString('hex') === 'ffd8' && typeof pic.console === 'string', { ...pic, image: undefined });
    const refusedNav = c.wait<Extract<ServerMsg, { type: 'error' }>>((m) => m.type === 'error');
    c.send({ type: 'browserNav', proj, tab: btab, url: 'file:///etc/passwd' });
    check('only http and https addresses are opened', /only http/.test((await refusedNav).message));
    c.send({ type: 'closeTab', proj, tab: btab });
    await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 2);
  }

  // ---- Claude tab settings that need no Claude session ----
  c.send({ type: 'createTab', proj, kind: 'claude' });
  await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 3);
  const ctab = c.projects[0].tabs[2].id;
  const autoSet = c.wait((m) => m.type === 'projects' && m.projects[0]?.tabs[2]?.mode === 'auto', 3000).then(() => true, () => false);
  c.send({ type: 'claudeMode', proj, tab: ctab, mode: 'auto' });
  check('a Claude tab can be put in auto mode', await autoSet, c.projects[0].tabs[2]);
  const modelSet = c.wait((m) => m.type === 'projects' && m.projects[0]?.tabs[2]?.wantModel === 'some-model', 3000).then(() => true, () => false);
  c.send({ type: 'claudeModel', proj, tab: ctab, model: 'some-model' });
  check('a Claude tab remembers the model picked for it', await modelSet, c.projects[0].tabs[2]);
  const badMode = c.wait<Extract<ServerMsg, { type: 'error' }>>((m) => m.type === 'error');
  c.send({ type: 'claudeMode', proj, tab: ctab, mode: 'bypassPermissions' as never });
  check('modes that skip every check are refused', /unknown mode/.test((await badMode).message));
  const chist = c.wait<Extract<ServerMsg, { type: 'claudeHistory' }>>((m) => m.type === 'claudeHistory' && m.tab === ctab);
  c.send({ type: 'openTab', proj, tab: ctab });
  check('a Claude tab opens with a command list', Array.isArray((await chist).commands));
  check('a Claude tab opens with its list of subagents and background commands', Array.isArray((await chist).tasks));

  // ---- Claude: signing in, and never billed per use unasked ----
  if (!windows) {
    const fdir = process.env.FAKE_CLAUDE_DIR!;
    const plan = (is: string) => writeFileSync(join(fdir, 'plan'), is);
    const billed = () => (existsSync(join(fdir, 'billed')) ? readFileSync(join(fdir, 'billed'), 'utf8') : '');
    type Ev = Extract<ServerMsg, { type: 'claudeEvent' }>;
    const before = new Set(c.projects[0].tabs.map((t) => t.id));
    c.send({ type: 'createTab', proj, kind: 'claude' });
    await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.some((t) => !before.has(t.id)));
    const ct = c.projects[0].tabs.find((t) => !before.has(t.id))!.id;
    c.send({ type: 'openTab', proj, tab: ct });
    const next = (test: (e: Ev['event']) => boolean) => c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === ct && test(m.event), 10_000).then((m) => m.event, () => undefined);
    const says = (text: string) => next((e) => e.k === 'text' && e.text === text);
    const card = () => next((e) => e.k === 'signin' && e.state === 'open');
    const send = (text: string) => c.send({ type: 'claudeSend', proj, tab: ct, text });

    plan('good');
    let got = says('plan: one');
    let over = next((e) => e.k === 'result');
    send('one');
    check('a Claude tab runs on the subscription', !!(await got));
    await over;

    // The sign-in expires, with a Console sign-in lying about that Claude Code would go on with.
    plan('expired');
    let asked = card();
    send('two');
    let e = await asked;
    check('an expired sign-in asks, and names what else could be billed', e?.k === 'signin' && e.why === 'expired' && !!e.held && /Console/.test(e.source ?? ''), e);
    check('nothing was billed per use', billed() === '', billed());

    asked = card();
    c.send({ type: 'claudeSignin', proj, tab: ct, act: 'again' });
    check('trying again unchanged asks again', (await asked)?.k === 'signin' && billed() === '', billed());

    // /login runs the agent's own sign-in in a shell tab, and the message goes on by itself.
    got = says('plan: two');
    over = next((x) => x.k === 'result' && x.ok);
    const done = next((x) => x.k === 'signin' && x.state === 'done');
    const ran = c.wait<Extract<ServerMsg, { type: 'cmdEnd' }>>((m) => m.type === 'cmdEnd', 10_000).catch(() => undefined);
    send('/login');
    check('/login signs in in a shell tab', / auth login --claudeai$/.test((await ran)?.cmd.text ?? ''), (await ran)?.cmd);
    check('the tab hears of it', !!(await done));
    check('and the message that failed is sent again', !!(await got));
    await over;

    // Answered here, also while Claude works.
    const slow = says('plan: slow three');
    over = next((x) => x.k === 'result');
    const aside = next((x) => x.k === 'btw' && x.a !== undefined);
    const status = next((x) => x.k === 'status');
    send('slow three');
    send('/btw what is this?');
    send('/status');
    e = await aside;
    check('/btw is answered beside the work', e?.k === 'btw' && e.a === 'aside: what is this?', e);
    e = await status;
    check('/status says how it is signed in and billed', e?.k === 'status' && e.sections.some((s) => s.rows.some((r) => r.label === 'Login method' && r.value === 'plan')) && e.sections.some((s) => s.rows.some((r) => r.label === 'Billing' && /subscription/.test(r.value))), e);
    check('the turn goes on meanwhile', !!(await slow));
    await over;

    // Only the user's word lets it be billed.
    plan('expired');
    asked = card();
    send('four');
    await asked;
    got = says('console: four');
    over = next((x) => x.k === 'result' && x.ok);
    c.send({ type: 'claudeSignin', proj, tab: ct, act: 'api' });
    check('billing per use starts when the user allows it', !!(await got) && billed() === 'console: four\n', billed());
    await over;

    const hist = c.wait<Extract<ServerMsg, { type: 'claudeHistory' }>>((m) => m.type === 'claudeHistory' && m.tab === ct);
    c.send({ type: 'openTab', proj, tab: ct });
    const h = await hist;
    check('a message sent again is in the conversation once', h.events.filter((x) => x.k === 'user').map((x) => (x.k === 'user' ? x.text : '')).join() === 'one,two,slow three,four', h.events.map((x) => x.k));
    check('the command menu has them', ['login', 'status', 'btw', 'compact'].every((n) => h.commands.some((x) => x.name === n)), h.commands);
    for (const t of c.projects[0].tabs.filter((x) => !before.has(x.id))) c.send({ type: 'closeTab', proj, tab: t.id });
    await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === before.size);
  }

  // ---- An agent other than Claude, added as a module ----
  {
    type Ev = Extract<ServerMsg, { type: 'claudeEvent' }>;
    const hello = await signIn({ type: 'auth', token: server.token });
    const agents = hello.type === 'authOk' ? hello.info.agents : [];
    check('the server names its agents, Claude first', agents[0]?.id === 'claude' && agents.some((a) => a.id === 'echo' && a.name === 'Echo' && !a.images && a.modes.length === 2), agents);
    const noAgent = c.wait<Extract<ServerMsg, { type: 'error' }>>((m) => m.type === 'error');
    c.send({ type: 'createTab', proj, kind: 'claude', agent: 'nobody' });
    check('a tab cannot be made for an agent the server does not have', /no agent called/.test((await noAgent).message));

    const agentDir = mkdtempSync(join(tmpdir(), 'lightshell-agent-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: agentDir });
    writeFileSync(join(agentDir, 'a.txt'), 'one');
    execFileSync('git', ['add', '-A'], { cwd: agentDir });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'first'], { cwd: agentDir });
    c.send({ type: 'createTab', proj, kind: 'claude', agent: 'echo', cwd: agentDir });
    await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 4);
    const et = c.projects[0].tabs[3];
    check('an agent tab remembers its agent and is named after it', et.agent === 'echo' && et.title === 'echo 1', et);
    const said = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === et.id && m.event.k === 'text');
    const ended = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === et.id && m.event.k === 'result');
    c.send({ type: 'claudeSend', proj, tab: et.id, text: 'hello there' });
    const reply = (await said).event;
    check('the agent answers in its first mode', reply.k === 'text' && reply.text === 'echo (plain): hello there', reply);
    await ended;
    check('the session is kept for the tab', !!c.projects[0].tabs[3].sessionId?.startsWith('echo-') && c.projects[0].tabs[3].model === 'echo-1', c.projects[0].tabs[3]);

    const loud = c.wait((m) => m.type === 'projects' && m.projects[0]?.tabs[3]?.mode === 'loud', 3000).then(() => true, () => false);
    c.send({ type: 'claudeMode', proj, tab: et.id, mode: 'loud' });
    check('an agent has its own modes', await loud);
    const notIts = c.wait<Extract<ServerMsg, { type: 'error' }>>((m) => m.type === 'error');
    c.send({ type: 'claudeMode', proj, tab: et.id, mode: 'auto' });
    check('a mode of another agent is refused', /unknown mode/.test((await notIts).message));
    const noPics = c.wait<Extract<ServerMsg, { type: 'error' }>>((m) => m.type === 'error');
    c.send({ type: 'claudeSend', proj, tab: et.id, text: 'look', images: [{ mime: 'image/png', data: 'AAAA' }] });
    check('pictures are refused by an agent that takes none', /does not take pictures/.test((await noPics).message));

    // A turn that changes files says so, whichever agent made it.
    const wrote = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === et.id && m.event.k === 'result' && !!m.event.changed, 8000).then((m) => m.event, () => undefined);
    c.send({ type: 'claudeSend', proj, tab: et.id, text: 'write echoed.txt' });
    const wroteEnd = await wrote;
    check('what a turn changed is noted for any agent', wroteEnd?.k === 'result' && wroteEnd.changed?.files === 1, wroteEnd);

    // An agent that can reads a message during the turn; it is in the conversation from then.
    {
      const read = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === et.id && m.event.k === 'text' && m.event.text.startsWith('read meanwhile'), 8000).then((m) => m.event, () => undefined);
      const shown = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === et.id && m.event.k === 'user' && m.event.text === 'steer left', 8000).then(() => true, () => false);
      const handed = c.wait<{ queued: { text: string; handed?: boolean }[] }>((m) => m.type === 'claudeQueue' && m.tab === et.id && m.queued.length === 1, 8000).then((m) => m.queued[0], () => undefined);
      const over = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === et.id && m.event.k === 'result', 8000);
      c.send({ type: 'claudeSend', proj, tab: et.id, text: 'slow two' });
      await c.wait((m) => m.type === 'projects' && !!m.projects[0]?.tabs[3]?.busy);
      c.send({ type: 'claudeSend', proj, tab: et.id, text: 'steer left' });
      check('a message sent during a turn is handed to the agent', (await handed)?.handed === true);
      const got = await read;
      check('and read before the turn ends', (await shown) && got?.k === 'text' && got.text === 'read meanwhile: steer left', got);
      // Asked to wait, the same message is kept for the end of the turn.
      const kept = c.wait<{ queued: { text: string; handed?: boolean }[] }>((m) => m.type === 'claudeQueue' && m.tab === et.id && m.queued.length === 1, 8000).then((m) => m.queued[0], () => undefined);
      const later = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === et.id && m.event.k === 'text' && m.event.text.endsWith(': steer later'), 8000).then(() => true, () => false);
      const laterOver = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === et.id && m.event.k === 'result' && m.event.ok, 8000).catch(() => undefined);
      c.send({ type: 'claudeSend', proj, tab: et.id, text: 'steer later', wait: true });
      const k = await kept;
      c.send({ type: 'claudeInterrupt', proj, tab: et.id });
      await over;
      check('a message asked to wait is sent when the turn ends', k?.text === 'steer later' && !k.handed && (await later), k);
      await laterOver;
    }

    // Messages sent meanwhile wait their turn; stopping ends the turn.
    const stopped = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === et.id && m.event.k === 'result' && !m.event.ok);
    const after = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === et.id && m.event.k === 'text' && m.event.text.endsWith('next'));
    c.send({ type: 'claudeSend', proj, tab: et.id, text: 'slow one' });
    await c.wait((m) => m.type === 'projects' && !!m.projects[0]?.tabs[3]?.busy);
    c.send({ type: 'claudeSend', proj, tab: et.id, text: 'next' });
    c.send({ type: 'claudeInterrupt', proj, tab: et.id });
    await stopped;
    const next = (await after).event;
    check('a turn can be stopped, and the queued message follows in the new mode', next.k === 'text' && next.text === 'echo (loud): next', next);

    const ehist = c.wait<Extract<ServerMsg, { type: 'claudeHistory' }>>((m) => m.type === 'claudeHistory' && m.tab === et.id);
    c.send({ type: 'openTab', proj, tab: et.id });
    const eh = await ehist;
    check('its conversation is stored like any other', eh.events.filter((e) => e.k === 'user').length === 7 && eh.events.some((e) => e.k === 'tool' && e.result === 'written'), eh.events.map((e) => e.k));
    check('it is not shown another agent\'s models or limits', eh.models.length === 0 && eh.quota === undefined, eh.models);
    c.send({ type: 'closeTab', proj, tab: et.id });
    await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 3);
    clear(agentDir);
  }

  // ---- Codex, through its command line tool ----
  if (process.platform !== 'win32') {
    type Ev = Extract<ServerMsg, { type: 'claudeEvent' }>;
    const codexDir = mkdtempSync(join(tmpdir(), 'lightshell-codex-'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: codexDir });
    writeFileSync(join(codexDir, 'a.txt'), 'one');
    execFileSync('git', ['add', '-A'], { cwd: codexDir });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'first'], { cwd: codexDir });
    c.send({ type: 'createTab', proj, kind: 'claude', agent: 'codex', cwd: codexDir });
    await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 4);
    const xt = c.projects[0].tabs[3];
    check('a Codex tab is named after it', xt.agent === 'codex' && xt.title === 'codex 1', xt);
    const turn = async (text: string, images?: { mime: string; data: string }[]) => {
      const seen: Ev['event'][] = [];
      const off = c.tap((m) => {
        if (m.type === 'claudeEvent' && m.tab === xt.id) seen.push(m.event);
      });
      const end = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === xt.id && m.event.k === 'result', 15_000);
      c.send({ type: 'claudeSend', proj, tab: xt.id, text, images });
      const result = (await end).event;
      await new Promise((r) => setTimeout(r, 400));
      off();
      // The last word on each entry: tool entries are sent again when their result arrives.
      const last = new Map<number, Ev['event']>();
      for (const e of seen) last.set(e.seq, e);
      return { result, events: [...last.values()] };
    };
    const textOf = (events: Ev['event'][]) => events.flatMap((e) => (e.k === 'text' ? [e.text] : [])).join('|');

    const first = await turn('write made.txt');
    const cmd = first.events.find((e) => e.k === 'tool' && e.name === 'Bash');
    const wrote = first.events.find((e) => e.k === 'tool' && e.name === 'Write');
    check('Codex answers, sandboxed to the project', textOf(first.events) === 'sandbox workspace-write; new; images 0; said: write made.txt', textOf(first.events));
    check('its reasoning is kept', first.events.some((e) => e.k === 'thinking' && e.text === 'thinking it over'));
    check('a command it ran is shown with its output', cmd?.k === 'tool' && (cmd.input as { command: string }).command === 'ls' && cmd.result === 'a.txt\n' && !cmd.isError, cmd);
    check('a file it made is shown as a file', wrote?.k === 'tool' && (wrote.input as { file_path: string }).file_path === join(codexDir, 'made.txt') && wrote.result === 'created', wrote);
    check('the turn ends well', first.result.k === 'result' && first.result.ok);
    const thread = c.projects[0].tabs[3].sessionId;
    check('its thread is kept for the tab', !!thread?.startsWith('thread-'), thread);

    c.send({ type: 'claudeMode', proj, tab: xt.id, mode: 'network' });
    await c.wait((m) => m.type === 'projects' && m.projects[0]?.tabs[3]?.mode === 'network');
    const second = await turn('look', [{ mime: 'image/png', data: 'iVBORw0KGgo=' }]);
    check('the next turn resumes the thread, in the new mode, with the picture', textOf(second.events) === `sandbox workspace-write+net; resumed ${thread}; images 1; said: look`, textOf(second.events));

    const failed = await turn('fail now');
    const why = failed.events.find((e) => e.k === 'error');
    check('a failed turn says why, and how to sign in', failed.result.k === 'result' && !failed.result.ok && why?.k === 'error' && /401/.test(why.text) && /codex login/.test(why.text), why);
    const crashed = await turn('crash now');
    const broke = crashed.events.find((e) => e.k === 'error');
    check('Codex going away mid-turn is reported', broke?.k === 'error' && /something broke inside/.test(broke.text), broke);

    const stopped = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === xt.id && m.event.k === 'result', 15_000);
    c.send({ type: 'claudeSend', proj, tab: xt.id, text: 'slow one' });
    await c.wait((m) => m.type === 'projects' && !!m.projects[0]?.tabs[3]?.busy);
    await new Promise((r) => setTimeout(r, 500));
    c.send({ type: 'claudeInterrupt', proj, tab: xt.id });
    const halt = (await stopped).event;
    check('a Codex turn can be stopped', halt.k === 'result' && !halt.ok && halt.subtype === 'interrupted', halt);
    const fine = await turn('still there');
    check('and the conversation goes on after', /resumed .*said: still there/.test(textOf(fine.events)), textOf(fine.events));
    c.send({ type: 'closeTab', proj, tab: xt.id });
    await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 3);
    clear(codexDir);
  }

  // ---- Tabs can be put in another order ----
  const ids = c.projects[0].tabs.map((t) => t.id);
  const want = [ids[2], ids[0], ids[1]];
  const moved = c.wait((m) => m.type === 'projects' && m.projects[0].tabs.map((t) => t.id).join() === want.join(), 3000).then(() => true, () => false);
  c.send({ type: 'orderTabs', proj, order: [ids[2], 'no-such-tab', ids[0]] });
  check('tabs can be reordered; unknown ids are dropped and unnamed tabs keep their place', await moved, c.projects[0].tabs.map((t) => t.id));

  c.send({ type: 'closeTab', proj, tab: ctab });
  await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 2);

  c.send({ type: 'closeTab', proj, tab: tab2 });
  await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 1);
  c.send({ type: 'deleteProject', proj });
  await c.wait((m) => m.type === 'projects' && m.projects.length === 0);
  check('tab and project can be deleted', c.projects.length === 0);

  // ---- A project's folder can be renamed, or the project pointed at another folder ----
  {
    type Moved = Extract<ServerMsg, { type: 'projectMoved' }>;
    type Made = Extract<ServerMsg, { type: 'projectMade' }>;
    const base = mkdtempSync(join(tmpdir(), 'lightshell-move-'));
    const was = join(base, 'old name');
    const now = join(base, 'new name');
    mkdirSync(join(was, 'sub'), { recursive: true });
    writeFileSync(join(was, 'sub', 'f.txt'), 'kept');
    selfGit(was, 'init', '-q');
    selfGit(was, 'add', '-A');
    selfGit(was, 'commit', '-qm', 'first');
    const made = c.wait<Made>((m) => m.type === 'projectMade');
    c.send({ type: 'createProject', name: 'movable', root: was, id: 9001 });
    const mp = (await made).proj!;
    const tabsOf = () => c.projects.find((p) => p.id === mp)!.tabs;
    const sh = await shellFirst(mp);
    await c.run(mp, sh, 'cd sub');
    const treeMade = c.wait<Extract<ServerMsg, { type: 'worktrees' }>>((m) => m.type === 'worktrees' && m.proj === mp && !!m.op);
    c.send({ type: 'worktreeAdd', proj: mp, name: 'side' });
    const sidePath = (await treeMade).op?.added ?? '';
    const sideBelow = relative(real(was), real(sidePath));
    const move = async (root: string, rename: boolean) => {
      const got = c.wait<Moved>((m) => m.type === 'projectMoved');
      c.send({ type: 'moveProject', proj: mp, root, rename, id: 9002 });
      return got;
    };
    check('a folder is not renamed onto one that exists', /already exists/.test((await move(base, true)).error ?? ''));
    check('nor into itself', /into itself/.test((await move(join(was, 'inner'), true)).error ?? ''));
    const r = await move(now, true);
    const proj2 = c.projects.find((p) => p.id === mp)!;
    check("a project's folder is renamed on disk", r.ok && r.root === now && !existsSync(was) && readFileSync(join(now, 'sub', 'f.txt'), 'utf8') === 'kept' && proj2.root === now, [r, proj2.root]);
    check('its tabs are at the same place inside it', tabsOf()[0].cwd === join(now, 'sub'), tabsOf()[0].cwd);
    if (!isPowerShell) {
      const where = await c.run(mp, sh, 'pwd');
      // (Git's bash on Windows names folders its own way: /tmp/…)
      check('and the shell starts again there', (windows ? where.out.trim().endsWith('/new name/sub') : where.out.trim() === join(now, 'sub')) && tabsOf()[0].nextSeq > 2, where.out);
    }
    const listed = c.wait<Extract<ServerMsg, { type: 'worktrees' }>>((m) => m.type === 'worktrees' && m.proj === mp && !m.op);
    c.send({ type: 'worktrees', proj: mp });
    const side2 = (await listed).list.find((w) => w.branch === 'side');
    const movedSide = join(now, sideBelow);
    check('worktrees inside the folder still work', !r.warning && !!sidePath && !sideBelow.startsWith('..') && real(side2?.path ?? '') === real(movedSide) && !side2?.missing && selfGit(movedSide, 'status', '--short') === '', [r.warning, side2, movedSide]);
    // Moved by other means: the project is pointed at where the folder is now.
    const third = join(base, 'third');
    // Windows does not let a folder be renamed while the tab's shell stands in it, by anyone.
    let renamed = true;
    try {
      renameSync(now, third);
    } catch (err) {
      if (!windows) throw err;
      renamed = false;
      console.log(`     (not moved by other means here: ${err instanceof Error ? err.message : String(err)})`);
    }
    if (renamed) {
      const p3 = await move(third, false);
      check('a project is pointed at a folder moved by other means', p3.ok && c.projects.find((p) => p.id === mp)!.root === third && tabsOf()[0].cwd === join(third, 'sub'), [p3, tabsOf()[0].cwd]);
    }
    check('a folder that is not there is refused', /not a directory/.test((await move(join(base, 'nowhere'), false)).error ?? ''));
    c.send({ type: 'deleteProject', proj: mp });
    await c.wait((m) => m.type === 'projects' && m.projects.length === 0);
    clear(base);

    // A Claude conversation is kept under its folder's path, and is put where it will be looked for.
    const cfg = mkdtempSync(join(tmpdir(), 'lightshell-claude-'));
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfg;
    mkdirSync(join(cfg, 'projects', '-tmp-a-b-c'), { recursive: true });
    writeFileSync(join(cfg, 'projects', '-tmp-a-b-c', 'abc-123.jsonl'), '{}');
    const { carryConversation } = await import('../src/claude.js');
    check(
      'a Claude conversation follows its folder',
      carryConversation('abc-123', '/tmp/a.b/c', '/tmp/x y/c') && readFileSync(join(cfg, 'projects', '-tmp-x-y-c', 'abc-123.jsonl'), 'utf8') === '{}' && !carryConversation('none', '/tmp/a.b/c', '/tmp/z') && !carryConversation('../x', '/tmp/a.b/c', '/tmp/z'),
    );
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
    clear(cfg);
  }

  // ---- updating lightshell itself ----
  if (canUpdate) {
    type Up = Extract<ServerMsg, { type: 'update' }>;
    const look = async () => {
      const got = c.wait<Up>((m) => m.type === 'update', 30_000);
      c.send({ type: 'updateCheck', fresh: true });
      return got;
    };
    let up = await look();
    check('a checkout that is current says so', up.state.install === 'git' && up.state.available === 0 && !!up.state.current && !up.state.blocked && up.state.supervised === true, up);
    writeFileSync(join(selfUp, 'broken'), '');
    selfGit(selfUp, 'add', '-A');
    selfGit(selfUp, 'commit', '--quiet', '-m', 'Break the build');
    selfGit(selfDir, 'fetch', '--quiet');
    up = await look();
    check('a newer version is found, with what is new', up.state.available === 1 && up.state.notes?.[0] === 'Break the build' && up.state.latest !== up.state.current, up);
    writeFileSync(join(selfDir, 'notes.txt'), 'mine\n');
    up = await look();
    check('changes in its folder stand in the way', /not committed/.test(up.state.blocked ?? ''), up);
    let refused = c.wait<Up>((m) => m.type === 'update' && !!m.problem);
    c.send({ type: 'updateRun' });
    check('and the update is refused', /not committed/.test((await refused).problem ?? ''));
    writeFileSync(join(selfDir, 'notes.txt'), 'one\n');
    let ended = c.wait<Up>((m) => m.type === 'update' && !!m.state.last, 90_000);
    c.send({ type: 'updateRun' });
    up = await ended;
    check(
      'an update whose build fails restarts nothing',
      up.state.last?.ok === false && /Build failed/.test(up.state.last.text) && /npm run build/.test(up.state.last.log ?? '') && !up.state.running && existsSync(join(selfDir, 'broken')),
      up,
    );
    up = await look();
    check('and the server goes on as before', up.state.available === 0, up);
    refused = c.wait<Up>((m) => m.type === 'update' && !!m.problem);
    c.send({ type: 'updateRun' });
    check('there is nothing to update to when it is current', /newest/.test((await refused).problem ?? ''));
    rmSync(join(selfUp, 'broken'));
    selfGit(selfUp, 'add', '-A');
    selfGit(selfUp, 'commit', '--quiet', '-m', 'Mend the build');
    selfGit(selfDir, 'fetch', '--quiet');
    const left = new Promise<number | null>((res) => server.proc.once('exit', res));
    ended = c.wait<Up>((m) => m.type === 'update' && !!m.state.running?.restarting, 90_000);
    c.send({ type: 'updateRun' });
    up = await ended;
    const code = await left;
    check('a good update stops the server to be started again', code === 75 && !existsSync(join(selfDir, 'broken')) && /npm run build/.test(up.state.running?.log ?? ''), [code, up]);
    c.close();
    server = await startServer();
    await c.connect(server.token);
    up = await look();
    check('the server that comes up says it was updated', up.state.last?.ok === true && /updated and restarted/.test(up.state.last.text), up);
  }

  // The work queue: its items are files in the project, and an agent's turn leaves its mark on them.
  {
    type Ans = Extract<ServerMsg, { type: 'workAnswer' }>;
    type Ev = Extract<ServerMsg, { type: 'claudeEvent' }>;
    type Ask = Extract<ClientMsg, { type: 'work' }>['ask'];
    const dir = mkdtempSync(join(tmpdir(), 'lightshell-work-'));
    const commit = (message: string) => {
      execFileSync('git', ['add', '-A'], { cwd: dir });
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', message], { cwd: dir });
    };
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    writeFileSync(join(dir, 'a.txt'), 'one');
    commit('first');
    c.send({ type: 'createProject', name: 'queue', root: dir });
    await c.wait((m) => m.type === 'projects' && m.projects.some((p) => p.name === 'queue'));
    const mine = () => c.projects.find((p) => p.name === 'queue')!;
    const proj = mine().id;
    let asked = 9000;
    const work = (ask: Ask) => {
      const id = ++asked;
      const got = c.wait<Ans>((m) => m.type === 'workAnswer' && m.id === id);
      c.send({ type: 'work', proj, id, ask });
      return got;
    };
    const one = (a: Ans) => a.items?.find((w) => w.id === 1);

    const made = await work({ q: 'add', title: 'Fix the login page', tags: ['Auth', 'ui'], body: 'The details.' });
    const file = join(dir, made.item?.file ?? 'none');
    check('an item of the work queue is a file in the project', made.ok && made.item?.id === 1 && made.item.tags.join() === 'auth,ui' && existsSync(file) && /status: todo/.test(readFileSync(file, 'utf8')), made);
    // Edited by hand, with a line that is not lightshell's.
    writeFileSync(file, readFileSync(file, 'utf8').replace('status: todo', 'status: todo\nowner: someone'));
    const second = await work({ q: 'add', title: 'Second thing' });
    await work({ q: 'update', item: 1, note: 'looked at it', rank: 5 });
    const listed = await work({ q: 'list' });
    check('the queue is read in its order, and a note is kept', listed.items?.map((w) => w.id).join() === '2,1' && !!one(listed)?.log.some((l) => /looked at it/.test(l)), listed);
    check('a line of the heading that is not lightshell\'s survives a change', /owner: someone/.test(readFileSync(file, 'utf8')), readFileSync(file, 'utf8'));
    check('an item without a title is refused', !(await work({ q: 'add', title: '  ' })).ok);

    const had = mine().tabs.length;
    c.send({ type: 'createTab', proj, kind: 'claude', agent: 'echo', cwd: dir });
    await c.wait((m) => m.type === 'projects' && m.projects.some((p) => p.id === proj && p.tabs.length === had + 1));
    const tab = mine().tabs[had].id;
    const given = await work({ q: 'give', item: 1, tab });
    check('an item given to an agent is being done, on the branch of that tab', given.item?.status === 'doing' && given.item.branch === 'main' && !!given.item.base && given.item.tab === tab, given);
    // Asked at once, not after the five minutes of work a real project waits for.
    await work({ q: 'settings', reportAfter: 0 });
    const shown: string[] = [];
    const unseen = c.tap((m) => {
      if (m.type === 'claudeEvent' && m.tab === tab) shown.push(`${m.event.k}:${'text' in m.event ? m.event.text : ''}`);
      if (m.type === 'claudeDelta' && m.tab === tab) shown.push(`delta:${m.text}`);
    });
    const ended = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'result');
    c.send({ type: 'claudeSend', proj, tab, text: 'write made.txt' });
    await ended;
    let after = await work({ q: 'list' });
    for (let i = 0; i < 20 && one(after)?.status !== 'review'; i++) {
      await new Promise((r) => setTimeout(r, 250));
      after = await work({ q: 'list' });
    }
    check('a turn that left changes puts the item up for review, saying what it left', one(after)?.status === 'review' && !!one(after)?.log.some((l) => /Echo ended its turn: 1 changed file not committed/.test(l)), one(after));
    // The turn changed a file and said nothing of where the item stands: the agent is asked, out of the conversation.
    for (let i = 0; i < 40 && !(one(after)?.progress && !mine().tabs.find((t) => t.id === tab)?.busy); i++) {
      await new Promise((r) => setTimeout(r, 250));
      after = await work({ q: 'list' });
    }
    const told = one(after)?.progress;
    check('an agent that says nothing of its progress is asked, and its answer is recorded', told?.steps.map((s) => `${s.done ? 'x' : ' '}${s.text}`).join() === 'xWrite the file, Have it looked at' && told.problems.join() === 'Nothing reads the file yet' && /Echo wrote/.test(told.standing), one(after));
    check('neither the question nor the answer is in the conversation', shown.length > 0 && !shown.some((l) => /PROGRESS REPORT|STANDING/.test(l)) && shown.filter((l) => l.startsWith('text')).length === 1 && shown.filter((l) => l.startsWith('user')).length === 1, shown);
    check('what the agent did in the turn was seen', one(after)?.activity?.tools === 1 && one(after)?.activity?.files.join() === 'made.txt' && one(after)?.activity?.over === true && /^Write made\.txt/.test(one(after)?.activity?.last ?? ''), one(after)?.activity);
    // A turn that changes nothing owes nothing; nor does any turn of a project that does not want the asking.
    await work({ q: 'update', item: 1, progress: { steps: [{ text: 'All of it', done: true }], problems: [], standing: 'Finished.' }, status: 'doing' });
    let over = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'result');
    c.send({ type: 'claudeSend', proj, tab, text: 'just talk' });
    await over;
    check('the setting is kept in the project', (await work({ q: 'settings', report: false })).settings?.report === false && /"report": false/.test(readFileSync(join(dir, '.lightshell', 'settings.json'), 'utf8')));
    check('and how long to wait', (await work({ q: 'settings', report: true, reportAfter: 30 })).settings?.reportAfter === 30);
    // (Once the turn before has said what it left, which takes git a while on a slow machine: said later, it would end what is begun here.)
    const settled = async () => {
      for (let i = 0; i < 40 && one(await work({ q: 'list' }))?.status === 'doing'; i++) await new Promise((r) => setTimeout(r, 250));
    };
    await new Promise((r) => setTimeout(r, 800));
    await settled();
    await work({ q: 'update', item: 1, status: 'doing' });
    over = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'result');
    c.send({ type: 'claudeSend', proj, tab, text: 'write made.txt' });
    await over;
    await new Promise((r) => setTimeout(r, 1200));
    after = await work({ q: 'list' });
    check('a turn that changed nothing, or a short one with every step recorded as done, is not asked', one(after)?.progress?.steps.map((x) => x.text).join() === 'All of it' && !shown.some((l) => /PROGRESS REPORT|STANDING/.test(l)), [one(after), shown]);
    // A file changed by a command the agent ran is counted too, though no call said which file.
    over = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'result');
    c.send({ type: 'claudeSend', proj, tab, text: 'shell bycommand.txt' });
    await over;
    for (let i = 0; i < 20 && !one(after)?.activity?.files.some((f) => f.endsWith('bycommand.txt')); i++) {
      await new Promise((r) => setTimeout(r, 250));
      after = await work({ q: 'list' });
    }
    check('a file changed by a shell command is counted among the files of the turn', one(after)?.activity?.files.filter((f) => f.endsWith('bycommand.txt')).length === 1 && !one(after)?.activity?.files.some((f) => f.includes('.lightshell')), one(after)?.activity);
    rmSync(join(dir, 'bycommand.txt'), { force: true });
    await new Promise((r) => setTimeout(r, 800));
    // An agent writes its steps anew each time; what was finished stays, whatever it leaves out.
    {
      const p = (...steps: string[]) => ({ steps: steps.map((s) => ({ text: s.slice(1), done: s[0] === 'x' })), problems: [], standing: '' });
      const after = (had: ReturnType<typeof p>, now: ReturnType<typeof p>) => mergeProgress(had, now)!.steps.map((s) => (s.done ? 'x' : ' ') + s.text).join('|');
      const had = p('xRead the parser', 'xFix the crash in captureStream', ' Write the tests', ' Update the readme');
      check('finished steps a report leaves out stay in their place', after(had, p('xWrite the tests', ' Publish it')) === 'xRead the parser|xFix the crash in captureStream|xWrite the tests|Publish it'.replace('|Publish', '| Publish'), after(had, p('xWrite the tests', ' Publish it')));
      check('a finished step told in other words is not there twice', after(had, p('xRead the parser', 'xFix the crash in captureStream (it was a null frame)', ' Write the tests')) === 'xRead the parser|xFix the crash in captureStream| Write the tests');
      check('steps that differ in a number are two', after(p('xPort phase 1'), p('xPort phase 2')) === 'xPort phase 1|xPort phase 2');
      check('a finished step is opened again by its own words only', after(had, p(' Read the parser')) === ' Read the parser|xFix the crash in captureStream' && after(p('xWrite the parser tests'), p(' Write the parser tests for phones')) === 'xWrite the parser tests| Write the parser tests for phones');
    }
    // Work that has begun with nothing recorded of it is asked about without waiting for the clock.
    await settled();
    await work({ q: 'update', item: 1, progress: null, status: 'doing' });
    over = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'result');
    c.send({ type: 'claudeSend', proj, tab, text: 'write made.txt' });
    await over;
    for (let i = 0; i < 40 && !(one(after)?.progress?.steps.length === 2 && !mine().tabs.find((t) => t.id === tab)?.busy); i++) {
      await new Promise((r) => setTimeout(r, 250));
      after = await work({ q: 'list' });
    }
    check('work that began with nothing recorded is asked about at once, long before the clock', one(after)?.progress?.steps.length === 2 && after.seen?.[tab]?.over === true, [one(after), after.seen]);
    unseen();
    commit('the work');
    const merged = await work({ q: 'list' });
    check('work whose commits are in the default branch is done', one(merged)?.status === 'done' && one(merged)?.evidence?.commits === 1 && one(merged)?.evidence?.merged === true, one(merged));
    // Work asked for in a session with no item being done becomes one, made from what was asked.
    over = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'result');
    c.send({ type: 'claudeSend', proj, tab, text: 'write other.txt\nand say so' });
    await over;
    let wanted = await work({ q: 'list' });
    for (let i = 0; i < 20 && !wanted.items?.some((w) => w.title === 'write other.txt' && w.status === 'review'); i++) {
      await new Promise((r) => setTimeout(r, 250));
      wanted = await work({ q: 'list' });
    }
    const fresh = wanted.items?.find((w) => w.title === 'write other.txt');
    check('work asked for in a session with no item becomes an item of the queue, being done by it', fresh?.tab === tab && fresh.status === 'review' && /and say so/.test(fresh.body) && fresh.log.some((l) => /Made from what was asked in the tab/.test(l)), wanted.items);
    over = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'result');
    c.send({ type: 'claudeSend', proj, tab, text: 'just talk some more' });
    await over;
    // Looking at work that waits: what it changed, and sending it back.
    if (fresh) {
      const look = await work({ q: 'review', item: fresh.id });
      check('what an item changed since it was started can be looked at', look.ok && look.review?.whole === true && look.review.files.map((f) => `${f.status} ${f.path}`).join() === 'A other.txt' && /^[0-9a-f]{40}$/.test(look.review.to), look);
      over = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'result');
      const heard = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'user');
      const back = await work({ q: 'back', item: fresh.id, note: 'It should say hello.' });
      const told = await heard;
      await over;
      check('an item sent back is being done again, and its session is told what is wanted', back.item?.status === 'doing' && told.event.k === 'user' && /It should say hello\./.test(told.event.text) && !!back.item.log.some((l) => /sent back: It should say hello/.test(l)), [back, told]);
      // An agent that goes to work in another checkout by itself is shown as being there.
      const added = c.wait<Extract<ServerMsg, { type: 'worktrees' }>>((m) => m.type === 'worktrees' && m.proj === proj && !!m.op);
      c.send({ type: 'worktreeAdd', proj, name: 'aside' });
      const aside = (await added).op?.added ?? '';
      const treeNow = () => mine().tabs.find((t) => t.id === tab)?.tree;
      const went = async (text: string, ok: () => boolean) => {
        const done = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'result');
        c.send({ type: 'claudeSend', proj, tab, text });
        await done;
        for (let i = 0; i < 20 && !ok(); i++) await new Promise((r) => setTimeout(r, 150));
      };
      await went(`write ${join(aside, 'elsewhere.txt')}`, () => !!treeNow());
      check('a tab whose agent writes in another worktree is shown as working there', !!aside && real(treeNow() ?? '') === real(aside), [aside, treeNow()]);
      await went(`write ${join(dir, 'back.txt')}`, () => !treeNow());
      check('and as back in its own folder when it writes there again', treeNow() === undefined, treeNow());
      // One that only runs commands there is seen as well, once it is clear that it works there.
      const inAside = `calls cd "${aside}" && git status`;
      await went(inAside, () => true);
      await new Promise((r) => setTimeout(r, 500));
      check('a single command in another worktree does not move the tab', treeNow() === undefined, treeNow());
      await went(inAside, () => true);
      await went(inAside, () => !!treeNow());
      check('a tab whose agent runs its commands in another worktree is shown as working there', real(treeNow() ?? '') === real(aside), treeNow());
      const users = c.wait<Extract<ServerMsg, { type: 'gitOverview' }>>((m) => m.type === 'gitOverview' && m.id === 7003);
      c.send({ type: 'gitOverview', proj, id: 7003 });
      const who = (await users).checkouts;
      check('the overview says who works in a worktree, and who did before', who.find((w) => w.branch === 'aside')?.users.some((u) => u.tab === tab && u.now) === true && who.find((w) => w.main)?.users.some((u) => u.tab === tab && !u.now && !!u.at) === true, who);
      await went(`write ${join(dir, 'back.txt')}`, () => !treeNow());
      // (Not by `git worktree remove`, which on Windows gives up at once when a program still stands in the folder.)
      clear(aside);
      selfGit(dir, 'worktree', 'prune');
      rmSync(join(dir, 'back.txt'), { force: true });
      // (What those two messages asked for became items of their own; they are not what is looked at here.)
      await new Promise((r) => setTimeout(r, 600));
      for (const w of (await work({ q: 'list' })).items ?? []) if (!wanted.items?.some((x) => x.id === w.id)) await work({ q: 'remove', item: w.id });
      check('sending back without saying why is refused', !(await work({ q: 'back', item: fresh.id, note: ' ' })).ok);
    }
    check('an agent that is not working cannot be asked how it is going', !(await work({ q: 'ask', tab })).ok);
    check('a message that changes nothing makes no item', (await work({ q: 'list' })).items?.length === wanted.items?.length);
    if (fresh) await work({ q: 'remove', item: fresh.id });
    const gone = await work({ q: 'remove', item: 2 });
    check('an item can be removed, and its file with it', gone.ok && !existsSync(join(dir, second.item?.file ?? 'none')) && (await work({ q: 'list' })).items?.length === 1, (await work({ q: 'list' })).items?.map((w) => [w.id, w.title, w.status, w.log]));

    // Priorities, sending the next item to an agent, and having one work through the queue.
    {
      const plain = await work({ q: 'add', title: 'Plain thing' });
      const stuck = await work({ q: 'add', title: 'A stuck thing', priority: 'low', tags: ['later'] });
      const urgent = await work({ q: 'add', title: 'Urgent thing', priority: 'high' });
      const ids = [plain, stuck, urgent].map((a) => a.item?.id ?? 0);
      let now = await work({ q: 'list' });
      const todo = () => now.items?.filter((w) => w.status === 'todo').map((w) => w.id).join();
      check('a high priority comes first in the queue and a low one last', todo() === [ids[2], ids[0], ids[1]].join() && /priority: high/.test(readFileSync(join(dir, urgent.item?.file ?? 'none'), 'utf8')), now.items);
      const got: string[] = [];
      const untap = c.tap((m) => {
        if (m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'user') got.push(m.event.text);
      });
      let ends = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'result');
      const sent = await work({ q: 'send', tab });
      await ends;
      check('the next item is given to an agent and sent to it', sent.item?.id === ids[2] && sent.item.status === 'doing' && sent.item.tab === tab && /^Please work on item \d+ of this project's work queue: Urgent thing/.test(got[0] ?? ''), [sent, got]);
      check('sending the next of a filter with nothing in it is refused', !(await work({ q: 'send', tab, filter: { tag: 'nosuch' } })).ok);
      const ran = await work({ q: 'run', tab, commit: true });
      const wait = async (ok: (a: Ans) => boolean | undefined) => {
        for (let i = 0; i < 60; i++) {
          now = await work({ q: 'list' });
          if (ok(now)) return;
          await new Promise((r) => setTimeout(r, 250));
        }
      };
      await wait((a) => a.run?.state === 'paused');
      const it = (n: number) => now.items?.find((w) => w.id === n);
      check('an agent works through the queue, one item after the other', ran.ok && now.run?.done.join() === String(ids[0]) && it(ids[0])?.status === 'review' && got.length === 3 && /Plain thing/.test(got[1]) && /ITEM DONE/.test(got[1]) && /commit the work/.test(got[1]), [now.run, got]);
      check('and stops at an item it cannot finish, saying why', now.run?.item === ids[1] && /echo is stuck/.test(now.run?.why ?? '') && it(ids[1])?.tab === tab, now.run);
      check('a second run is refused while one is on', !(await work({ q: 'run', tab })).ok);
      const more = await work({ q: 'add', title: 'One more thing', tags: ['later'] });
      await work({ q: 'runSet', how: 'go' });
      await wait((a) => a.run?.state === 'ended');
      check('carried on, it goes through what was added meanwhile and ends when nothing is left', now.run?.state === 'ended' && now.run.done.join() === [ids[0], ids[1], more.item?.id].join() && got.length === 4, [now.run, got]);
      await work({ q: 'runSet', how: 'end' });
      check('a run that is over can be dismissed', !(await work({ q: 'list' })).run);
      untap();
      for (const n of [...ids, more.item?.id ?? 0]) await work({ q: 'remove', item: n });
      // What an agent does with something broken that is not its item is the project's to say.
      const policy = await work({ q: 'settings', found: 'fix' });
      const fixBrief = await work({ q: 'brief', item: 1 });
      check('the policy for what is found along the way is kept in the project and told with an item', policy.settings?.found === 'fix' && /"found": "fix"/.test(readFileSync(join(dir, '.lightshell', 'settings.json'), 'utf8')) && /fix it right away when the fix is small/.test(fixBrief.text ?? '') && /take that item/.test(fixBrief.text ?? '') && /fix it as part of your item/.test(fixBrief.text ?? ''), [policy, fixBrief.text]);
      const back = await work({ q: 'settings', found: 'queue' });
      check('and by default such things go to the queue', back.settings?.found === 'queue' && /do not fix it now/.test((await work({ q: 'brief', item: 1 })).text ?? ''), back);
    }

    // Plans, progress, what a new session is told, the tests, and the issues on GitHub.
    const until = async (ok: (a: Ans) => boolean | undefined): Promise<Ans> => {
      let a = await work({ q: 'list' });
      for (let i = 0; i < 60 && !ok(a); i++) {
        await new Promise((r) => setTimeout(r, 250));
        a = await work({ q: 'list' });
      }
      return a;
    };
    const plan = await work({ q: 'planAdd', title: 'Portability', body: 'Run everywhere.' });
    const planFile = join(dir, plan.plan?.file ?? 'none');
    check('a plan is a document in the project', plan.ok && plan.plan?.id === 'portability' && plan.plan.status === 'active' && existsSync(planFile) && /Run everywhere\./.test(readFileSync(planFile, 'utf8')), plan);
    const part = await work({ q: 'add', title: 'Build on Windows', plan: 'portability' });
    const partId = part.item?.id ?? 0;
    const partFile = join(dir, part.item?.file ?? 'none');
    const it = (a: Ans) => a.items?.find((w) => w.id === partId);
    await work({ q: 'update', item: partId, progress: { steps: [{ text: 'Find what breaks', done: true }, { text: 'Fix the paths', done: false }], problems: ['The linker is missing'], standing: 'Half way there.' } });
    const written = readFileSync(partFile, 'utf8');
    check('progress is written in the item as a task list', /## Progress/.test(written) && /- \[x\] Find what breaks/.test(written) && /- \[ \] Fix the paths/.test(written) && /- Problem: The linker is missing/.test(written) && /Half way there\./.test(written), written);
    // An agent without the tools edits the file itself.
    writeFileSync(partFile, written.replace('- [ ] Fix the paths', '- [x] Fix the paths\n- [ ] Run the tests'));
    let now = await work({ q: 'list' });
    const p = it(now)?.progress;
    check('and read back when the file is edited by hand', it(now)?.plan === 'portability' && p?.steps.length === 3 && p.steps.filter((s) => s.done).length === 2 && p.problems.join() === 'The linker is missing' && p.standing === 'Half way there.', it(now));
    check('the plans come with the queue', now.plans?.length === 1 && now.plans[0].title === 'Portability' && !!now.folder, now.plans);
    let brief = await work({ q: 'brief', plan: 'portability' });
    check('a session started on a plan is told the plan and where its items stand', brief.ok && /Portability/.test(brief.text ?? '') && /Run everywhere\./.test(brief.text ?? '') && /Build on Windows/.test(brief.text ?? ''), brief);
    brief = await work({ q: 'brief', item: partId });
    check('one started on an item is told its progress and where to keep it', brief.ok && /Run the tests/.test(brief.text ?? '') && /The linker is missing/.test(brief.text ?? '') && (brief.text ?? '').includes(part.item?.file ?? 'none'), brief);
    let tied = await work({ q: 'attach', tab, plan: 'portability' });
    check('a session can be put on a plan', tied.ok && mine().tabs.find((t) => t.id === tab)?.plan === 'portability', [tied, mine().tabs]);
    check('but not on one that is not there', !(await work({ q: 'attach', tab, plan: 'nothing' })).ok);

    check('the test command is found or said', (await work({ q: 'settings', test: 'echo all fine' })).settings?.test === 'echo all fine' && /"test": "echo all fine"/.test(readFileSync(join(dir, '.lightshell', 'settings.json'), 'utf8')));
    await work({ q: 'test' });
    now = await until((a) => !!a.tests?.[0]?.last);
    check('a test run is kept with what it printed', now.tests?.[0]?.last?.ok === true && /all fine/.test(now.tests[0].last.tail) && !now.tests[0].last.stale && !now.tests[0].running, now.tests);
    writeFileSync(join(dir, 'later.txt'), 'changed since');
    now = await work({ q: 'list' });
    check('and is said to be old once the checkout changes', now.tests?.[0]?.last?.stale === true, now.tests);
    // (By node: what puts two commands on a line differs between sh and Windows' own shell.)
    await work({ q: 'settings', test: `node -e "console.log('broken');process.exit(3)"` });
    await work({ q: 'test' });
    now = await until((a) => a.tests?.[0]?.last?.ok === false);
    check('a failing run says so', now.tests?.[0]?.last?.exit === 3 && /broken/.test(now.tests[0].last.tail), now.tests);

    if (process.env.FAKE_GH_DIR) {
      type Issue = { number: number; title: string; body: string; state: string };
      const ghFile = join(process.env.FAKE_GH_DIR, 'state.json');
      const hub = () => JSON.parse(readFileSync(ghFile, 'utf8')) as { issues: Issue[] };
      const issue = (n: number | undefined) => hub().issues.find((i) => i.number === n);
      const sync = async () => {
        let r = await work({ q: 'mirror' });
        for (let i = 0; i < 40 && r.text === 'Already at it.'; i++) {
          await new Promise((res) => setTimeout(res, 250));
          r = await work({ q: 'mirror' });
        }
        return r;
      };
      check('the issues are left alone unless the project asks', !(await work({ q: 'mirror' })).ok);
      // An issue that was there before its item keeps its own text.
      execFileSync(process.execPath, [process.env.LIGHTSHELL_GH!, 'issue', 'create', '--title', 'Reported by someone', '--body', 'Their own words.'], { cwd: dir, env: process.env });
      const theirs = hub().issues.find((i) => i.title === 'Reported by someone')!.number;
      const adopted = await work({ q: 'add', title: 'Look at the report', issue: theirs });
      const adoptedId = adopted.item?.id ?? 0;
      const before = hub().issues.length;
      await work({ q: 'settings', mirror: true });
      now = await until((a) => !!it(a)?.issue && !!a.plans?.[0]?.issue && !!a.mirror?.at);
      await sync();
      now = await work({ q: 'list' });
      const mineIssue = issue(it(now)?.issue);
      const planIssue = issue(now.plans?.[0]?.issue);
      check('an item and a plan each get an issue, and what is done gets none', hub().issues.length === before + 2 && mineIssue?.title === 'Build on Windows' && planIssue?.title === 'Plan: Portability' && !one(now)?.issue, [hub().issues.map((i) => i.title), now.items]);
      check('the issue carries the progress, and the plan lists its items by issue', /- \[x\] Fix the paths/.test(mineIssue?.body ?? '') && /- Problem: The linker is missing/.test(mineIssue?.body ?? '') && (planIssue?.body ?? '').includes(`- [ ] #${mineIssue?.number}`), [mineIssue, planIssue]);
      check("an issue that was there first keeps its words", issue(theirs)?.body === 'Their own words.' && issue(theirs)?.title === 'Reported by someone' && now.items?.find((w) => w.id === adoptedId)?.issue === theirs, issue(theirs));
      await work({ q: 'update', item: partId, progress: { steps: [{ text: 'Find what breaks', done: true }, { text: 'Fix the paths', done: true }, { text: 'Run the tests', done: true }], problems: [], standing: 'All of it works.' } });
      await sync();
      check('a change of the item reaches its issue', /All of it works\./.test(issue(mineIssue?.number)?.body ?? '') && !/Problem/.test(issue(mineIssue?.number)?.body ?? ''), issue(mineIssue?.number));
      await work({ q: 'update', item: partId, status: 'done' });
      await work({ q: 'update', item: adoptedId, status: 'done' });
      await sync();
      check('finishing an item closes its issue', issue(mineIssue?.number)?.state === 'CLOSED' && issue(theirs)?.state === 'CLOSED' && issue(theirs)?.body === 'Their own words.' && issue(planIssue?.number)?.state === 'OPEN', hub().issues.slice(-3));
      execFileSync(process.execPath, [process.env.LIGHTSHELL_GH!, 'issue', 'reopen', String(mineIssue?.number)], { cwd: dir, env: process.env });
      execFileSync(process.execPath, [process.env.LIGHTSHELL_GH!, 'issue', 'close', String(planIssue?.number)], { cwd: dir, env: process.env });
      await sync();
      now = await work({ q: 'list' });
      check('reopening the issue puts the item back in the queue', it(now)?.status === 'todo' && !!it(now)?.log.some((l) => /reopened on GitHub/.test(l)), it(now));
      check('closing the issue of a plan finishes the plan', now.plans?.[0]?.status === 'done', now.plans);
      const said = await sync();
      check('and then the two agree', /already agree/.test(said.text ?? '') && !(await work({ q: 'list' })).mirror?.error, said);
      await work({ q: 'settings', mirror: false });
    }

    // A project that was not built with the queue: its documents are found, and brought in when asked.
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'ROADMAP.md'), '# Road to 2.0\n\nSome words.\n\n- [x] Old thing\n- [ ] Ship the **installer**\n- [ ] Build on Windows\n\n```\n- [ ] not a task, an example\n```\n');
    writeFileSync(join(dir, 'notes.md'), 'Nothing to do in here.\n');
    writeFileSync(join(dir, 'code.js'), '// TODO: tidy this\n// FIXME later\nlet x = 1;\n');
    let scan = (await work({ q: 'scan' })).scan;
    const road = scan?.docs.find((d) => d.file === 'docs/ROADMAP.md');
    check('a scan finds the documents that hold tasks, and the TODO comments', scan?.docs.length === 1 && road?.title === 'Road to 2.0' && road.open === 2 && road.done === 1 && road.fresh === 1 && scan.todoTotal === 2 && scan.todoFiles[0]?.file === 'code.js', scan);
    check('looking writes nothing', (await work({ q: 'list' })).plans?.length === 1);
    const took = await work({ q: 'scanTake', file: 'docs/ROADMAP.md' });
    now = await work({ q: 'list' });
    const roadPlan = now.plans?.find((x) => x.title === 'Road to 2.0');
    check('a document is brought in as a plan with its open tasks, less what the queue has', took.ok && !!roadPlan && /ROADMAP\.md/.test(roadPlan.body) && now.items?.filter((w) => w.plan === roadPlan.id).map((w) => w.title).join() === 'Ship the installer', [took, now.plans, now.items]);
    const again = await work({ q: 'scanTake', file: 'docs/ROADMAP.md' });
    scan = (await work({ q: 'scan' })).scan;
    check('bringing it in again adds nothing', again.ok && (await work({ q: 'list' })).items?.length === now.items?.length && scan?.docs[0]?.fresh === 0 && scan.docs[0].plan === roadPlan?.id, [again, scan]);
    const ask = await work({ q: 'scanBrief' });
    check('an agent can be asked for the deeper look, and is told what is there', ask.ok && /docs\/ROADMAP\.md/.test(ask.text ?? '') && /\.lightshell\/work/.test(ask.text ?? '') && /Road to 2\.0/.test(ask.text ?? ''), ask);
    check('a file that is not such a document is refused', !(await work({ q: 'scanTake', file: 'notes.md' })).ok);

    tied = await work({ q: 'planRemove', plan: 'portability' });
    now = await work({ q: 'list' });
    check('a plan that is removed lets go of its items and sessions', tied.ok && !existsSync(planFile) && !it(now)?.plan && !mine().tabs.find((t) => t.id === tab)?.plan && !!it(now), [it(now), mine().tabs]);
    clear(dir);
  }

  // What is idle is let go, and a tab's content goes only to the browsers that opened it.
  {
    type Ev = Extract<ServerMsg, { type: 'claudeEvent' }>;
    // A Tasks tab with the name it was given when it was called Work, as an older version left it.
    const older = c.projects.flatMap((p) => p.tabs.filter((t) => t.type === 'work').map((t) => ({ proj: p.id, tab: t.id })))[0];
    if (older) {
      c.send({ type: 'renameTab', ...older, title: 'work 1' });
      await c.wait((m) => m.type === 'projects' && m.projects.some((p) => p.tabs.some((t) => t.id === older.tab && t.title === 'work 1')));
    }
    c.close();
    await stopServer(server);
    process.env.LIGHTSHELL_AGENT_IDLE = '0.03';
    server = await startServer();
    delete process.env.LIGHTSHELL_AGENT_IDLE;
    await c.connect(server.token);
    const newer = c.projects.flatMap((p) => p.tabs).find((t) => t.id === older?.tab);
    check('a tab still called "work 1" is called "tasks" after an update', newer?.title === 'tasks', newer);
    c.send({ type: 'createProject', name: 'idle', root: dataDir });
    await c.wait((m) => m.type === 'projects' && m.projects.some((p) => p.name === 'idle'));
    const mine = () => c.projects.find((p) => p.name === 'idle')!;
    const proj = mine().id;
    const had = mine().tabs.length;
    c.send({ type: 'createTab', proj, kind: 'claude', agent: 'echo' });
    await c.wait((m) => m.type === 'projects' && m.projects.some((p) => p.id === proj && p.tabs.length === had + 1));
    const tab = mine().tabs[had].id;
    const say = async (text: string) => {
      const said = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'text');
      const ended = c.wait<Ev>((m) => m.type === 'claudeEvent' && m.tab === tab && m.event.k === 'result');
      c.send({ type: 'claudeSend', proj, tab, text });
      const e = (await said).event;
      await ended;
      return e.k === 'text' ? e.text : '';
    };

    const other = new Client();
    await other.connect(server.token);
    const got: string[] = [];
    const untap = other.tap((m) => {
      if ('tab' in m && m.tab === tab) got.push(m.type === 'claudeEvent' ? `event:${m.event.k}` : m.type);
    });
    const first = await say('one');
    const second = await say('two');
    await new Promise((r) => setTimeout(r, 300));
    check('a browser that has not opened a tab gets only what marks it', got.includes('event:result') && !got.includes('event:text') && !got.includes('claudeDelta'), got);
    got.length = 0;
    other.send({ type: 'openTab', proj, tab });
    const loaded = await other.wait<Extract<ServerMsg, { type: 'claudeHistory' }>>((m) => m.type === 'claudeHistory' && m.tab === tab);
    await new Promise((r) => setTimeout(r, 4000));
    const third = await say('three');
    await new Promise((r) => setTimeout(r, 300));
    untap();
    check('once it has opened the tab it gets all of it', loaded.events.some((e) => e.k === 'text') && got.includes('event:text') && got.includes('claudeDelta'), got);
    check('an idle agent is let go and the next message carries the conversation on', first.startsWith('echo') && second.startsWith('echo') && third.startsWith('again'), [first, second, third]);
    other.close();
  }

  // ---- A restart: a turn it cuts off is taken up again, and messages that waited are sent ----
  {
    type Hist = Extract<ServerMsg, { type: 'claudeHistory' }>;
    const root = join(dataDir, 'lasting');
    mkdirSync(root, { recursive: true });
    c.send({ type: 'createProject', name: 'lasting', root });
    await c.wait((m) => m.type === 'projects' && m.projects.some((p) => p.name === 'lasting'));
    const mine = () => c.projects.find((p) => p.name === 'lasting')!;
    const lp = mine().id;
    c.send({ type: 'createTab', proj: lp, kind: 'claude', agent: 'echo' });
    await c.wait((m) => m.type === 'projects' && !!m.projects.find((p) => p.id === lp)?.tabs.some((t) => t.type === 'claude'));
    const lt = mine().tabs.find((t) => t.type === 'claude')!.id;
    c.send({ type: 'openTab', proj: lp, tab: lt });
    // An agent that waits for the user says so in the list of tabs, for the project's overview.
    const asks = () => mine().tabs.find((t) => t.id === lt)?.asks;
    const wants = c.wait<Extract<ServerMsg, { type: 'claudeEvent' }>>((m) => m.type === 'claudeEvent' && m.tab === lt && m.event.k === 'tool' && m.event.perm === 'pending');
    const shownAsking = c.wait((m) => m.type === 'projects' && !!m.projects.find((p) => p.id === lp)?.tabs.find((t) => t.id === lt)?.asks);
    c.send({ type: 'claudeSend', proj: lp, tab: lt, text: 'ask npm install' });
    const wanted = (await wants).event;
    await shownAsking;
    check('a tab whose agent waits for an answer says for what', asks() === 'It asks to use Bash npm install', asks());
    const calm = c.wait((m) => m.type === 'projects' && m.projects.some((p) => p.id === lp && p.tabs.some((t) => t.id === lt && !t.asks && !t.busy)));
    if (wanted.k === 'tool') c.send({ type: 'claudePermission', proj: lp, tab: lt, id: wanted.id, decision: 'allow' });
    await calm;
    check('and no longer once it has it', !asks());
    c.send({ type: 'claudeSend', proj: lp, tab: lt, text: 'slow work' });
    await c.wait((m) => m.type === 'projects' && !!m.projects.find((p) => p.id === lp)?.tabs.find((t) => t.id === lt)?.busy);
    const queued = c.wait((m) => m.type === 'claudeQueue' && m.tab === lt && m.queued.length === 1);
    c.send({ type: 'claudeSend', proj: lp, tab: lt, text: 'later' });
    await queued;
    // A restart can wait for the agents, and the wait can be called off.
    type Upd = Extract<ServerMsg, { type: 'update' }>;
    let upd = c.wait<Upd>((m) => m.type === 'update' && !!m.state.waiting, 8000).then(() => true, () => false);
    c.send({ type: 'updateRun', restartOnly: true, whenIdle: true });
    check('a restart waits for an agent in the middle of a turn', await upd);
    upd = c.wait<Upd>((m) => m.type === 'update' && !m.state.waiting && !m.state.running, 8000).then(() => true, () => false);
    c.send({ type: 'updateRun', cancel: true });
    check('and the wait can be called off', await upd);
    await new Promise((r) => setTimeout(r, 300));
    c.close();
    await stopServer(server);
    server = await startServer();
    await c.connect(server.token);
    let events: Hist['events'] = [];
    for (let i = 0; i < 20 && !events.some((e) => e.k === 'text' && e.text.endsWith(': later')); i++) {
      await new Promise((r) => setTimeout(r, 500));
      const h = c.wait<Hist>((m) => m.type === 'claudeHistory' && m.tab === lt);
      c.send({ type: 'openTab', proj: lp, tab: lt });
      events = (await h).events;
    }
    const said = events.map((e) => (e.k === 'user' || e.k === 'text' || e.k === 'note' ? `${e.k}:${e.text.slice(0, 40)}` : e.k));
    const at = (test: (e: Hist['events'][number]) => boolean) => events.findIndex(test);
    const note = at((e) => e.k === 'note' && /restarted while Echo was working/.test(e.text));
    const asked = at((e) => e.k === 'user' && e.text.startsWith('(From lightshell'));
    const went = at((e) => e.k === 'text' && e.text.startsWith('again') && e.text.includes('(From lightshell'));
    const later = at((e) => e.k === 'user' && e.text === 'later');
    check('a turn cut off by a restart is taken up again', note >= 0 && asked > note && went > asked, said);
    check('and a message that was waiting is sent after it', later > went && at((e) => e.k === 'text' && e.text.endsWith(': later')) > later, said);

    // After a stop nobody asked for, what was cut off waits in a list, through restarts, for the user.
    const cutOf = () => mine().tabs.find((t) => t.id === lt)?.cut;
    const lasting = (test: (t: ProjectView['tabs'][number]) => boolean) => c.wait((m) => m.type === 'projects' && !!m.projects.find((p) => p.id === lp)?.tabs.some((t) => t.id === lt && test(t)));
    const rejoin = async () => {
      server = await startServer();
      await c.connect(server.token);
      // What is said in a tab goes only to those who have opened it.
      c.send({ type: 'openTab', proj: lp, tab: lt });
    };
    const workAndStop = async (how: NodeJS.Signals) => {
      const busy = lasting((t) => t.busy);
      c.send({ type: 'claudeSend', proj: lp, tab: lt, text: 'slow again' });
      await busy;
      await new Promise((r) => setTimeout(r, 300));
      c.close();
      await new Promise<void>((done) => {
        server.proc.removeAllListeners('exit');
        server.proc.once('exit', () => done());
        server.proc.kill(how);
      });
      await rejoin();
    };
    check('nothing is left in the list of what was cut off', cutOf() === undefined, cutOf());
    await workAndStop('SIGKILL');
    await new Promise((r) => setTimeout(r, 2000));
    const since = cutOf();
    check('a turn that a crash cut off is listed and not taken up by itself', since !== undefined && !mine().tabs.some((t) => t.busy), mine().tabs);
    c.close();
    await stopServer(server);
    await rejoin();
    await new Promise((r) => setTimeout(r, 2000));
    check('it is still listed after another restart', cutOf() === since && !mine().tabs.some((t) => t.busy), [since, cutOf()]);
    const back = c.wait<Extract<ServerMsg, { type: 'claudeEvent' }>>((m) => m.type === 'claudeEvent' && m.tab === lt && m.event.k === 'text' && m.event.text.includes('the user now asks you to carry on'));
    c.send({ type: 'cutResume', tabs: [{ proj: lp, tab: lt }] });
    await back;
    check('resuming it has the agent carry on, and takes it off the list', cutOf() === undefined, cutOf());
    await workAndStop('SIGKILL');
    const gone = lasting((t) => t.cut === undefined);
    const listed = cutOf() !== undefined;
    c.send({ type: 'cutResume', tabs: [{ proj: lp, tab: lt }], dismiss: true });
    await gone;
    check('and it can be dismissed instead', listed && !mine().tabs.some((t) => t.busy));
    // An agent that dies just before the server is told to stop was cut off as well.
    const died = lasting((t) => !t.busy && t.cut === undefined);
    c.send({ type: 'claudeSend', proj: lp, tab: lt, text: 'die' });
    await lasting((t) => t.busy);
    await died;
    await new Promise((r) => setTimeout(r, 300));
    const again = () => c.wait<Extract<ServerMsg, { type: 'claudeEvent' }>>((m) => m.type === 'claudeEvent' && m.tab === lt && m.event.k === 'text' && m.event.text.includes('was restarted while you were working'));
    c.close();
    await stopServer(server);
    await rejoin();
    await again();
    check('an agent that died just before a stop is taken up again', true);
    if (process.platform !== 'win32') {
      await lasting((t) => !t.busy);
      await workAndStop('SIGHUP');
      await again();
      check('closing the terminal is a stop like any other', true);
    }
    c.send({ type: 'deleteProject', proj: lp });
    await c.wait((m) => m.type === 'projects' && !m.projects.some((p) => p.id === lp));
  }

  // ---- Archived projects: put away with all their tabs, and brought back as they were ----
  {
    type Err = Extract<ServerMsg, { type: 'error' }>;
    type Hist = Extract<ServerMsg, { type: 'history' }>;
    const root = join(dataDir, 'shelf');
    mkdirSync(join(root, 'sub'), { recursive: true });
    c.send({ type: 'createProject', name: 'shelf', root });
    await c.wait((m) => m.type === 'projects' && m.projects.some((p) => p.name === 'shelf'));
    const mine = () => c.projects.find((p) => p.name === 'shelf');
    const ap = mine()!.id;
    c.send({ type: 'createTab', proj: ap, title: 'kept shell' });
    c.send({ type: 'createTab', proj: ap, kind: 'claude', agent: 'echo' });
    await c.wait((m) => m.type === 'projects' && m.projects.find((p) => p.id === ap)?.tabs.length === 3);
    const sh = mine()!.tabs.find((t) => t.type === 'shell')!.id;
    const ai = mine()!.tabs.find((t) => t.type === 'claude')!.id;
    await c.run(ap, sh, 'cd sub');
    await c.run(ap, sh, 'echo remember-me');

    const working = c.wait((m) => m.type === 'projects' && !!m.projects.find((p) => p.id === ap)?.tabs.some((t) => t.id === ai && t.busy));
    c.send({ type: 'claudeSend', proj: ap, tab: ai, text: 'slow thing' });
    await working;
    let err = c.wait<Err>((m) => m.type === 'error');
    c.send({ type: 'archiveProject', proj: ap, on: true });
    check('a project is not archived while an agent in it works', /is working/.test((await err).message) && !!mine());
    const calm = c.wait((m) => m.type === 'projects' && !!m.projects.find((p) => p.id === ap)?.tabs.every((t) => !t.busy));
    c.send({ type: 'claudeInterrupt', proj: ap, tab: ai });
    await calm;

    const plain = () => mine()!.tabs.map(({ id, title, cwd, nextSeq, sessionId }) => ({ id, title, cwd, nextSeq, sessionId }));
    const started = c.wait((m) => m.type === 'cmdStart' && m.tab === sh);
    c.send({ type: 'run', proj: ap, tab: sh, text: 'sleep 300' });
    await started;
    await c.wait((m) => m.type === 'projects');
    const was = plain();
    c.send({ type: 'archiveProject', proj: ap, on: true });
    await c.wait((m) => m.type === 'projects' && m.archived.some((p) => p.id === ap));
    check('an archived project is in the list of those only', !mine() && c.archived[0]?.name === 'shelf' && c.archived[0].tabs === 3 && c.archived[0].root === root, c.archived);
    err = c.wait<Err>((m) => m.type === 'error');
    c.send({ type: 'openTab', proj: ap, tab: sh });
    check('and nothing of it is started', /is archived/.test((await err).message));

    // It stays away through a restart of the server.
    c.close();
    await stopServer(server);
    server = await startServer();
    c = new Client();
    await c.connect(server.token);
    check('it is still archived after a restart', !mine() && c.archived.some((p) => p.id === ap), c.archived);
    c.send({ type: 'archiveProject', proj: ap, on: false });
    await c.wait((m) => m.type === 'projects' && m.projects.some((p) => p.id === ap));
    check('a restored project has its tabs as they were', !c.archived.length && JSON.stringify(plain()) === JSON.stringify(was) && mine()!.tabs.every((t) => !t.busy), [was, plain()]);
    const hist = c.wait<Hist>((m) => m.type === 'history' && m.tab === sh);
    c.send({ type: 'openTab', proj: ap, tab: sh });
    const cmds = (await hist).commands;
    check('with their history, and what ran marked as cut off', cmds.some((x) => /remember-me/.test(clean(x.output))) && cmds.at(-1)?.text === 'sleep 300' && cmds.at(-1)?.interrupted === true && cmds.at(-1)?.end !== undefined, cmds.at(-1));
    if (!isPowerShell) {
      const at = await c.run(ap, sh, 'pwd');
      check('and a shell starts again in its folder', at.out.endsWith('/shelf/sub'), at.out);
    }
    const said = c.wait<Extract<ServerMsg, { type: 'claudeEvent' }>>((m) => m.type === 'claudeEvent' && m.tab === ai && m.event.k === 'text');
    c.send({ type: 'claudeSend', proj: ap, tab: ai, text: 'hello' });
    const e = (await said).event;
    check('and an agent carries its conversation on', e.k === 'text' && e.text.startsWith('again'), e);
    await c.wait((m) => m.type === 'projects' && !!m.projects.find((p) => p.id === ap)?.tabs.every((t) => !t.busy));
    c.send({ type: 'archiveProject', proj: ap, on: true });
    await c.wait((m) => m.type === 'projects' && m.archived.length === 1);
    c.send({ type: 'deleteProject', proj: ap });
    await c.wait((m) => m.type === 'projects' && !m.archived.length);
    check('an archived project can be deleted', !mine());
  }

  // ---- Display tabs: a screen for windows, on a Linux server that has Xvfb ----
  const onPath = (name: string) => (process.env.PATH ?? '').split(':').some((d) => d && existsSync(join(d, name)));
  if (process.platform === 'linux' && onPath('Xvfb')) {
    const { inflateRawSync } = await import('node:zlib');
    type State = Extract<ServerMsg, { type: 'displayState' }>;
    type Frame = Extract<ServerMsg, { type: 'displayFrame' }>;
    const root = join(dataDir, 'screen');
    mkdirSync(root, { recursive: true });
    c.send({ type: 'createProject', name: 'screen', root });
    await c.wait((m) => m.type === 'projects' && m.projects.some((p) => p.name === 'screen'));
    const mine = () => c.projects.find((p) => p.name === 'screen')!;
    const sp = mine().id;
    c.send({ type: 'createTab', proj: sp, kind: 'display' });
    await c.wait((m) => m.type === 'projects' && !!m.projects.find((p) => p.id === sp)?.tabs.some((t) => t.type === 'display'));
    const dtab = mine().tabs.find((t) => t.type === 'display')!.id;
    let st = c.wait<State>((m) => m.type === 'displayState' && m.proj === sp);
    c.send({ type: 'displayOpen', proj: sp, tab: dtab });
    check('a project has no screen until one is started', (await st).state === null);
    st = c.wait<State>((m) => m.type === 'displayState' && m.proj === sp);
    const whole = c.wait<Frame>((m) => m.type === 'displayFrame' && m.proj === sp && m.full);
    c.send({ type: 'displayStart', proj: sp, width: 640, height: 480 });
    const on = await st;
    check('a screen starts at the size asked', on.state?.width === 640 && on.state.height === 480 && /^:\d+$/.test(on.state.display), on);
    const first = await whole;
    check('whoever looks gets the whole picture', first.rects.join() === '0,0,640,480' && inflateRawSync(Buffer.from(first.data, 'base64')).length === 640 * 480 * 4, first.rects);
    c.send({ type: 'createTab', proj: sp });
    await c.wait((m) => m.type === 'projects' && !!m.projects.find((p) => p.id === sp)?.tabs.some((t) => t.type === 'shell'));
    const shell = mine().tabs.find((t) => t.type === 'shell')!.id;
    const said = await c.run(sp, shell, 'echo "d=$DISPLAY"');
    check('a shell opened after it has its windows go there', said.out === `d=${on.state?.display}`, said.out);
    if (onPath('xsetroot')) {
      const part = c.wait<Frame>((m) => m.type === 'displayFrame' && m.proj === sp && !m.full, 10_000).catch(() => undefined);
      await c.run(sp, shell, "xsetroot -solid '#00ff00'");
      const f = await part;
      const px = f && inflateRawSync(Buffer.from(f.data, 'base64'));
      check('what a program draws is sent as the parts that changed', !!f && !!px && px.length === f.rects.reduce((n, r) => n + r[2] * r[3] * 4, 0) && [...px.subarray(0, 4)].join() === '0,255,0,255', f?.rects);
    }
    st = c.wait<State>((m) => m.type === 'displayState' && m.proj === sp && m.state === null);
    c.send({ type: 'closeTab', proj: sp, tab: dtab });
    check('the screen ends when its last tab is closed', (await st).state === null);
    // The same shell, open since before: its next command has a new screen.
    st = c.wait<State>((m) => m.type === 'displayState' && m.proj === sp && !!m.state);
    const now = await c.run(sp, shell, 'echo "d=$DISPLAY,$XAUTHORITY"');
    const anew = (await st).state;
    check('a command in a shell has a screen without one being asked for', now.out === `d=${anew?.display},${anew?.env.XAUTHORITY}` && now.cmd.exit === 0, now.out);
    check('and no Display tab is made while nothing opens a window', !mine().tabs.some((t) => t.type === 'display'));
    await c.run(sp, shell, 'export DISPLAY=:77');
    const kept = await c.run(sp, shell, 'false; echo "$?"; echo "d=$DISPLAY"');
    check('what the user sets in the shell stays', kept.out.endsWith('d=:77'), kept.out);
    const prog = ['xclock', 'xeyes', 'xterm'].find(onPath);
    if (prog) {
      // As the first command there is a screen for: its window opens the moment the screen is there.
      st = c.wait<State>((m) => m.type === 'displayState' && m.proj === sp && m.state === null);
      c.send({ type: 'displayStop', proj: sp });
      await st;
      const shown = c.wait<Extract<ServerMsg, { type: 'tabRevealed' }>>((m) => m.type === 'tabRevealed' && m.proj === sp, 15_000).catch(() => undefined);
      await c.run(sp, shell, `${prog} >/dev/null 2>&1 &`);
      const to = await shown;
      check('a window that a command opens is shown in a Display tab', !!to && to.from === shell && mine().tabs.some((t) => t.id === to.tab && t.type === 'display'), to);
    }
    c.send({ type: 'deleteProject', proj: sp });
    await c.wait((m) => m.type === 'projects' && !m.projects.some((p) => p.id === sp));
  }

  c.close();
  await stopServer(server);
}

main()
  .catch((err) => {
    console.error(err);
    failures++;
  })
  .finally(() => {
    for (const proc of started) proc.kill();
    try {
      clear(dataDir);
    } catch {
      /* the database files may still be mapped on Windows */
    }
    console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
  });
