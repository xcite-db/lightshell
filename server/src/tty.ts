// How the program running in a shell tab reads its keyboard, asked of the terminal itself.
//
// A program that wants a password turns the terminal's echo off; one that reads single keys
// (ssh once it is connected, a REPL with line editing, a menu drawn with arrow keys) also turns
// line-by-line input off. `stty` can read both of another terminal, so no guessing from what the
// program printed is needed. Windows has no such thing to ask.
import { execFile } from 'node:child_process';

/** `line`: typed text is echoed and sent a line at a time; `hidden`: the same, without echo; `keys`: every key goes to the program at once. */
export type TtyMode = 'line' | 'hidden' | 'keys';

/** Reads the answer of `stty -a`. */
export function parseStty(out: string): TtyMode {
  const flags = new Set(out.split(/[\s;]+/));
  if (flags.has('-icanon')) return 'keys';
  return flags.has('-echo') ? 'hidden' : 'line';
}

/** The mode of the terminal with this device name, or undefined when it cannot be told. */
export function ttyMode(pts: string | undefined): Promise<TtyMode | undefined> {
  if (!pts || process.platform === 'win32') return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile('stty', ['-a', process.platform === 'linux' ? '-F' : '-f', pts], { timeout: 2000 }, (err, stdout) => resolve(err ? undefined : parseStty(stdout)));
  });
}
