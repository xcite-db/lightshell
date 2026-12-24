// Which checkout of a repository an agent works in, told from what it is seen doing. An agent can
// go to another worktree without saying so: by a `cd` in front of its shell commands, or by naming
// files there by their full path. Its tab would then be shown on a branch it does not work on.

import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

const SHELLS = /^(bash|powershell|shell)$/i;
const WRITES = /^(edit|write|multiedit|notebookedit|delete|apply_patch)$/i;

/** One word of a command line as the shell would read it; undefined when only the shell can tell ($VAR, `…`). */
function word(raw: string): string | undefined {
  const quoted = /^'([^']*)'$/.exec(raw);
  if (quoted) return quoted[1];
  const text = raw.replace(/^"(.*)"$/s, '$1');
  if (/[$`*?]/.test(text) || !text || text === '-') return undefined;
  // (A backslash is part of a path on Windows.)
  const plain = process.platform === 'win32' ? text : text.replace(/\\(.)/g, '$1');
  return plain === '~' ? homedir() : plain.startsWith('~/') ? homedir() + plain.slice(1) : plain;
}

const WORD = `("[^"\\n]*"|'[^'\\n]*'|(?:\\\\.|[^\\s;&|()<>"'\\\\]|\\\\)+)`;
const GOES = new RegExp(`(?:^|[;&|(\\n{]|\\b(?:then|do|else)\\s)\\s*(?:(?:builtin\\s+)?(?:cd|pushd|Set-Location)\\s+(?:--\\s+)?${WORD}|git\\s+-C\\s+${WORD})`, 'g');

/**
 * The folders a shell command goes to, in order: where it `cd`s, and where it has git work with -C.
 * `sure`: it names the folder in full. Where a relative one leads depends on where the shell stood,
 * which is taken to be `cwd`.
 */
export function commandDirs(command: string, cwd: string): { dir: string; sure: boolean }[] {
  // What is written into a file or fed to a program (a here-document) is not run here.
  const text = command.slice(0, 20_000).replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?(?:\n\s*\2(?=\n|$)|$)/g, ' $3\n');
  const out: { dir: string; sure: boolean }[] = [];
  let at = cwd;
  let known = false;
  for (const m of text.matchAll(GOES)) {
    const to = word(m[1] ?? m[2]);
    if (to === undefined) continue;
    const dir = isAbsolute(to) ? resolve(to) : resolve(at, to);
    const sure: boolean = known || isAbsolute(to);
    if (m[1] !== undefined) {
      at = dir;
      known = sure;
    }
    out.push({ dir, sure });
  }
  return out;
}

/** How many of an agent's last steps are looked at, and how many of them make it work somewhere. */
const LOOK = 5;
const MOST = 3;

export interface Step {
  /** Folders or files the step was in; see commandDirs for `sure`. */
  paths: { dir: string; sure: boolean }[];
  /** It changed a file there, which says more than running a command. */
  wrote: boolean;
}

/** What a tool call says of where the agent is; undefined when nothing. */
export function stepOf(name: string, input: unknown, cwd: string): Step | undefined {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (SHELLS.test(name) && typeof i.command === 'string') {
    const paths = commandDirs(i.command, cwd);
    return paths.length ? { paths, wrote: false } : undefined;
  }
  const file = [i.file_path, i.path, i.notebook_path].find((x) => typeof x === 'string' && x) as string | undefined;
  return file && WRITES.test(name) ? { paths: [{ dir: resolve(cwd, file), sure: true }], wrote: true } : undefined;
}

/** Follows one agent from checkout to checkout. */
export class Trail {
  private last: string[] = [];

  /** The agent was in this checkout for a step. Answers the one it works in, once that is clear. */
  step(checkout: string, wrote: boolean): string | undefined {
    // A look at another checkout is not going there: that takes a file written, or several steps.
    for (let n = wrote ? MOST : 1; n > 0; n--) this.last.push(checkout);
    this.last = this.last.slice(-LOOK);
    return this.last.filter((x) => x === checkout).length >= MOST ? checkout : undefined;
  }
}
