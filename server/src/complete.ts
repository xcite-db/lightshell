// Tab completion for the command line of a shell tab.
//
// The command line is a text box in the browser, not the shell's own line
// editor, so completion is worked out here: program names for the first word
// of a command, file and folder names for everything else. It does not know
// about per-program completions (git branches, npm scripts).

import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { ShellKind } from './shell.js';

export interface Completion {
  /** The part of the line to replace. */
  from: number;
  to: number;
  items: { insert: string; label: string; dir?: boolean }[];
}

const WIN = process.platform === 'win32';
const MAX = 300;
const BUILTINS = ['alias', 'bg', 'cd', 'command', 'echo', 'eval', 'exec', 'exit', 'export', 'fg', 'history', 'jobs', 'kill', 'printf', 'pwd', 'read', 'set', 'source', 'test', 'time', 'type', 'ulimit', 'umask', 'unalias', 'unset', 'wait'];

let programs: { at: number; path: string; names: string[] } | undefined;

function programNames(): string[] {
  const path = process.env.PATH ?? '';
  if (programs && programs.path === path && Date.now() - programs.at < 30_000) return programs.names;
  const names = new Set<string>(BUILTINS);
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    try {
      for (const name of readdirSync(dir)) {
        if (!WIN) names.add(name);
        else {
          const m = /^(.+)\.(exe|cmd|bat|com|ps1)$/i.exec(name);
          if (m) names.add(m[1]);
          else if (!name.includes('.')) names.add(name);
        }
      }
    } catch {
      /* a PATH entry that does not exist */
    }
  }
  programs = { at: Date.now(), path, names: [...names].sort() };
  return programs.names;
}

interface Word {
  start: number;
  /** The word with quoting removed. */
  value: string;
  quote: '' | '"' | "'";
  /** True when the word is where a program name goes. */
  first: boolean;
}

/** Finds the word the cursor is in, reading the line the way the shell would. */
function wordAt(line: string, pos: number, kind: ShellKind): Word {
  const esc = kind === 'bash' ? '\\' : '`';
  let w: Word = { start: 0, value: '', quote: '', first: true };
  let inWord = false;
  let first = true;
  for (let i = 0; i < pos; i++) {
    const c = line[i];
    if (!inWord) {
      if (c === ' ' || c === '\t' || c === '\n') continue;
      if ('|;&('.includes(c)) {
        first = true;
        continue;
      }
      inWord = true;
      w = { start: i, value: '', quote: '', first };
    }
    if (w.quote) {
      if (c === w.quote) w.quote = '';
      else w.value += c;
    } else if (c === '"' || c === "'") w.quote = c;
    else if (c === esc && i + 1 < pos) w.value += line[++i];
    else if (c === ' ' || c === '\t' || c === '\n' || '|;&('.includes(c)) {
      inWord = false;
      first = '|;&('.includes(c);
      // `sudo ls`, `time make`: the next word is still a program.
      if (!first && w.first && ['sudo', 'time', 'exec', 'command', 'nohup', 'xargs', 'env'].includes(w.value)) first = true;
    } else w.value += c;
  }
  if (!inWord) return { start: pos, value: '', quote: '', first };
  return w;
}

function quoteFor(text: string, w: Word, kind: ShellKind): string {
  if (w.quote) return w.quote + text;
  if (kind === 'powershell') return /[\s'"`$&;|(){}]/.test(text) ? `'${text.replaceAll("'", "''")}'` : text;
  // A leading ~ must stay unquoted to mean the home folder.
  const tilde = /^~(?=\/|$)/.test(text) ? '~' : '';
  return tilde + text.slice(tilde.length).replace(/[\s'"`$&;|()<>*?#!\\[\]{}]/g, '\\$&');
}

/** Where a typed folder is on disk: `~`, and on Windows the `/c/...` form Git Bash uses. */
function onDisk(typed: string, cwd: string): string {
  let p = typed;
  if (p === '~' || /^~[\\/]/.test(p)) p = join(homedir(), p.slice(1));
  if (WIN) {
    const drive = /^\/([a-zA-Z])(\/|$)/.exec(p);
    if (drive) p = `${drive[1]}:/${p.slice(drive[0].length)}`;
  }
  const absolute = WIN ? /^([a-zA-Z]:[\\/]|[\\/])/.test(p) : p.startsWith('/');
  return absolute ? p : join(cwd, p);
}

export function complete(line: string, pos: number, cwd: string, kind: ShellKind): Completion {
  pos = Math.max(0, Math.min(line.length, pos | 0));
  const w = wordAt(line, pos, kind);
  const done = (items: Completion['items']): Completion => ({ from: w.start, to: pos, items: items.slice(0, MAX) });
  const same = (name: string, prefix: string) => (WIN ? name.toLowerCase().startsWith(prefix.toLowerCase()) : name.startsWith(prefix));

  const slash = Math.max(w.value.lastIndexOf('/'), WIN ? w.value.lastIndexOf('\\') : -1);
  if (w.first && slash < 0 && !w.value.startsWith('~') && !w.value.startsWith('.')) {
    if (!w.value) return done([]);
    return done(
      programNames()
        .filter((n) => same(n, w.value))
        .map((n) => ({ insert: quoteFor(n, w, kind), label: n })),
    );
  }

  const typedDir = w.value === '~' ? '~/' : w.value.slice(0, slash + 1);
  const prefix = w.value === '~' ? '' : w.value.slice(slash + 1);
  let names: string[];
  const folder = onDisk(typedDir || '.', cwd);
  try {
    names = readdirSync(folder);
  } catch {
    return done([]);
  }
  const items: Completion['items'] = [];
  for (const name of names.sort((a, b) => a.localeCompare(b))) {
    if (!same(name, prefix)) continue;
    if (name.startsWith('.') && !prefix.startsWith('.')) continue;
    let dir = false;
    try {
      dir = statSync(join(folder, name)).isDirectory();
    } catch {
      /* a broken link still completes as a file */
    }
    items.push({ insert: quoteFor(typedDir + name, w, kind) + (dir ? '/' : ''), label: name + (dir ? '/' : ''), dir });
    if (items.length >= MAX) break;
  }
  return done(items);
}
