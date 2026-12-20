// Programs that install.sh installed for this person alone (Node.js, gh, a browser) live in
// ~/.lightshell/tools/bin, which is not on PATH unless they put it there.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

export const toolsBin = join(process.env.LIGHTSHELL_TOOLS || join(homedir(), '.lightshell', 'tools'), 'bin');

/** Puts that folder first on PATH, for the server and for everything it starts (shells, gh, Claude). */
export function useLocalTools(): void {
  const dirs = (process.env.PATH ?? '').split(delimiter);
  if (existsSync(toolsBin) && !dirs.includes(toolsBin)) process.env.PATH = [toolsBin, ...dirs].join(delimiter);
}
