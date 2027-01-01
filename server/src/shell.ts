// One long-lived shell per tab, running on a PTY.
//
// The shell is a real interactive shell (so .bashrc, aliases, cd and exported
// variables behave normally), but the UI is command blocks, not a terminal.
// To cut the PTY stream into blocks, the shell is taught to print invisible
// markers (OSC 633, the same family VS Code uses):
//
//   C          a command is about to run
//   D;<code>   the command finished with this exit code
//   P;<dir>    current working directory
//   A          the shell is back at its prompt
//
// Only text between C and D is command output; prompts and the echo of what
// we type into the shell are dropped.
//
// Commands are not typed into the shell verbatim. The text is written to a
// file and the shell is told to eval that file, which keeps multi-line
// commands intact and guarantees the C marker even for a syntax error.

import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import pty from 'node-pty';

const MARK = '\x1b]633;';
const BEL = '\x07';

export type ShellKind = 'bash' | 'powershell';

export interface ShellSpec {
  kind: ShellKind;
  path: string;
}

/** Picks the shell to run: $LIGHTSHELL_SHELL, else bash, else PowerShell on Windows. */
export function detectShell(): ShellSpec {
  const override = process.env.LIGHTSHELL_SHELL;
  if (override) {
    const name = basename(override).toLowerCase();
    const kind: ShellKind = name.includes('powershell') || name.includes('pwsh') ? 'powershell' : 'bash';
    return { kind, path: override };
  }
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')];
    for (const root of roots) {
      if (!root) continue;
      const p = join(root, 'Git', 'bin', 'bash.exe');
      if (existsSync(p)) return { kind: 'bash', path: p };
    }
    return { kind: 'powershell', path: 'powershell.exe' };
  }
  for (const p of ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash']) {
    if (existsSync(p)) return { kind: 'bash', path: p };
  }
  return { kind: 'bash', path: 'bash' };
}

/** Variables that send password questions to a window on the desktop. */
const ASKPASS = ['SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'GIT_ASKPASS', 'SUDO_ASKPASS'];

const BASH_RC = String.raw`# lightshell shell integration (generated)
if [ -f ~/.bashrc ]; then . ~/.bashrc; fi
unset HISTFILE SSH_ASKPASS SSH_ASKPASS_REQUIRE GIT_ASKPASS SUDO_ASKPASS
__ls_last=0
__ls_prompt() {
  local __e=$?
  __ls_last=$__e
  local __d="$PWD"
  if [ -n "$__LS_WIN" ]; then __d=$(cygpath -w "$PWD" 2>/dev/null || printf %s "$PWD"); fi
  printf '\033]633;D;%s\007\033]633;P;%s\007\033]633;A\007' "$__e" "$__d"
  return $__e
}
# Restores $? so a command can still read the previous command's status.
__ls_st() { return $__ls_last; }
if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then
  PROMPT_COMMAND=(__ls_prompt "${'$'}{PROMPT_COMMAND[@]}")
else
  PROMPT_COMMAND="__ls_prompt${'$'}{PROMPT_COMMAND:+; $PROMPT_COMMAND}"
fi
PS0=$'\033]633;C\007'
PS1=''
PS2=''
bind 'set enable-bracketed-paste off' 2>/dev/null
`;

const BASH_RUN = ' [ -f "$__LS_CMDFILE.env" ] && . "$__LS_CMDFILE.env"; __ls_c=$(<"$__LS_CMDFILE"); __ls_st; eval "$__ls_c"\r';

const PS_RC = String.raw`
$global:__ls_err0 = $null
function global:prompt {
  $code = 0
  if ($global:LASTEXITCODE) { $code = $global:LASTEXITCODE }
  elseif ($global:Error.Count -gt 0 -and -not [object]::ReferenceEquals($global:Error[0], $global:__ls_err0)) { $code = 1 }
  $e = [char]27; $b = [char]7
  [Console]::Write("$e]633;D;$code$b$e]633;P;$($PWD.ProviderPath)$b$e]633;A$b")
  return ' '
}
function global:__ls_run {
  [Console]::Write("$([char]27)]633;C$([char]7)")
  $global:LASTEXITCODE = 0
  if ($global:Error.Count -gt 0) { $global:__ls_err0 = $global:Error[0] } else { $global:__ls_err0 = $null }
  Invoke-Expression ([IO.File]::ReadAllText($env:__LS_CMDFILE))
}
`;

const PS_RUN = '. __ls_run\r';

/** A program named the Windows way at the start of a command: .\\prog.exe, ..\\tools\\x, C:\\dir\\prog. */
const WINDOWS_PROGRAM = /^(\s*)((?:\.{1,2}|[A-Za-z]:)\\[^\s'"`$|&;<>()*?]*)/;

/**
 * A command as Git Bash on Windows can run it. Bash drops the backslashes of `.\\prog.exe` and then
 * finds no `.prog.exe`, so the path of the program that starts the command is written with slashes.
 */
export function forWindowsBash(text: string): string {
  return text.replace(WINDOWS_PROGRAM, (_all, space: string, path: string) => space + path.replaceAll('\\', '/'));
}

export interface CommandEnd {
  /** null when the shell died instead of returning to its prompt. */
  exit: number | null;
  cwd: string;
}

export interface ShellEvents {
  output: [data: string];
  end: [result: CommandEnd];
  cwd: [cwd: string];
  /** The shell process is gone; the session cannot be used again. */
  exit: [];
}

type State = 'starting' | 'idle' | 'sent' | 'running';

let scratchDir: string | undefined;

function scratch(): string {
  if (!scratchDir) {
    scratchDir = join(tmpdir(), `lightshell-${process.pid}`);
    mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    process.on('exit', () => {
      try {
        rmSync(scratchDir!, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    });
  }
  return scratchDir;
}

export class ShellSession extends EventEmitter<ShellEvents> {
  cwd: string;
  private proc: pty.IPty;
  private state: State = 'starting';
  private buf = '';
  private pendingExit: number | null = null;
  private queued: string | undefined;
  private cmdFile: string;
  private dead = false;

  constructor(
    private spec: ShellSpec,
    id: string,
    cwd: string,
    cols = 120,
    rows = 40,
  ) {
    super();
    this.cwd = existsSync(cwd) ? cwd : process.cwd();
    const dir = scratch();
    this.cmdFile = join(dir, `${id}.cmd`).replaceAll('\\', '/');

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    Object.assign(env, {
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LIGHTSHELL: '1',
      __LS_CMDFILE: this.cmdFile,
      // Long output reads better in a block than in a pager; run `less` yourself when you want one.
      PAGER: 'cat',
      GIT_PAGER: 'cat',
    });

    // Programs must ask for passwords in the tab, not in a window on the server's own screen,
    // which someone at another computer never sees.
    for (const name of ASKPASS) delete env[name];

    let args: string[];
    if (spec.kind === 'bash') {
      const rc = join(dir, 'bashrc').replaceAll('\\', '/');
      writeFileSync(rc, BASH_RC, { mode: 0o600 });
      if (process.platform === 'win32') env.__LS_WIN = '1';
      args = ['--rcfile', rc, '-i'];
    } else {
      const encoded = Buffer.from(PS_RC, 'utf16le').toString('base64');
      args = ['-NoLogo', '-NoExit', '-EncodedCommand', encoded];
    }

    this.proc = pty.spawn(spec.path, args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: this.cwd,
      env,
    });
    this.proc.onData((d) => this.onData(d));
    this.proc.onExit(() => this.onExit());
  }

  get busy(): boolean {
    return this.state === 'sent' || this.state === 'running' || this.queued !== undefined;
  }

  /** The device name of the terminal the shell runs on; undefined on Windows. */
  get pts(): string | undefined {
    const name = (this.proc as { ptsName?: unknown }).ptsName;
    return typeof name === 'string' && name.startsWith('/') ? name : undefined;
  }

  /** False only while a command has the terminal: before and after, the shell itself reads the keyboard. */
  get atPrompt(): boolean {
    return this.state !== 'running';
  }

  get alive(): boolean {
    return !this.dead;
  }

  /** Variables to set in the shell before its next command, and what they were last set for. */
  private setting: string | undefined;
  private setFor: string | undefined;

  /**
   * Has the shell export these from its next command on. Done once for each `id`, so what the
   * user sets afterwards stays; and after .bashrc, which may set the same ones.
   */
  export(id: string, vars: Record<string, string>): void {
    if (this.setFor === id || this.spec.kind !== 'bash') return;
    this.setFor = id;
    this.setting = Object.entries(vars).map(([k, v]) => `export ${k}='${v.replaceAll("'", "'\\''")}'\n`).join('');
  }

  /** Starts a command. The caller must not start another until `end` fires. */
  run(text: string): void {
    if (this.dead) throw new Error('shell has exited');
    if (this.busy) throw new Error('a command is already running');
    if (this.state === 'starting') {
      this.queued = text;
      return;
    }
    this.send(text);
  }

  /** Sends keyboard input to the running command. */
  write(data: string): void {
    if (!this.dead && this.state === 'running') this.proc.write(data);
  }

  interrupt(): void {
    if (!this.dead && this.busy) this.proc.write('\x03');
  }

  resize(cols: number, rows: number): void {
    if (this.dead) return;
    try {
      this.proc.resize(Math.max(20, Math.min(500, cols | 0)), Math.max(5, Math.min(200, rows | 0)));
    } catch {
      /* the PTY may already be closing */
    }
  }

  kill(): void {
    if (this.dead) return;
    try {
      this.proc.kill();
    } catch {
      /* already gone */
    }
  }

  private send(text: string): void {
    writeFileSync(this.cmdFile, this.spec.kind === 'bash' && process.platform === 'win32' ? forWindowsBash(text) : text, { mode: 0o600 });
    if (this.setting !== undefined) writeFileSync(`${this.cmdFile}.env`, this.setting, { mode: 0o600 });
    else rmSync(`${this.cmdFile}.env`, { force: true });
    this.setting = undefined;
    this.pendingExit = null;
    this.state = 'sent';
    this.proc.write(this.spec.kind === 'bash' ? BASH_RUN : PS_RUN);
  }

  private onData(data: string): void {
    this.buf += data;
    for (;;) {
      const at = this.buf.indexOf(MARK);
      if (at < 0) {
        // Keep back a tail that could be the start of a marker split across reads.
        let keep = 0;
        for (let n = Math.min(MARK.length - 1, this.buf.length); n > 0; n--) {
          if (this.buf.endsWith(MARK.slice(0, n))) {
            keep = n;
            break;
          }
        }
        this.text(this.buf.slice(0, this.buf.length - keep));
        this.buf = this.buf.slice(this.buf.length - keep);
        return;
      }
      this.text(this.buf.slice(0, at));
      const close = this.buf.indexOf(BEL, at);
      if (close < 0) {
        this.buf = this.buf.slice(at);
        return;
      }
      const body = this.buf.slice(at + MARK.length, close);
      this.buf = this.buf.slice(close + 1);
      this.marker(body);
    }
  }

  private text(s: string): void {
    if (s && this.state === 'running') this.emit('output', s);
  }

  private marker(body: string): void {
    const kind = body[0];
    const arg = body.slice(2);
    if (kind === 'C') {
      if (this.state === 'sent') this.state = 'running';
    } else if (kind === 'D') {
      if (this.state === 'running' || this.state === 'sent') {
        const n = Number.parseInt(arg, 10);
        this.pendingExit = Number.isNaN(n) ? null : n;
      }
    } else if (kind === 'P') {
      if (arg && arg !== this.cwd) {
        this.cwd = arg;
        this.emit('cwd', arg);
      }
    } else if (kind === 'A') {
      const wasRunning = this.state === 'running' || this.state === 'sent';
      this.state = 'idle';
      if (wasRunning) this.emit('end', { exit: this.pendingExit, cwd: this.cwd });
      if (this.queued !== undefined) {
        const text = this.queued;
        this.queued = undefined;
        this.send(text);
      }
    }
  }

  private onExit(): void {
    if (this.dead) return;
    this.dead = true;
    const wasBusy = this.busy;
    this.queued = undefined;
    this.state = 'idle';
    if (wasBusy) this.emit('end', { exit: null, cwd: this.cwd });
    this.emit('exit');
    try {
      rmSync(this.cmdFile, { force: true });
      rmSync(`${this.cmdFile}.env`, { force: true });
    } catch {
      /* best effort */
    }
  }
}
