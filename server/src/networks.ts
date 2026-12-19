// `npm run networks`: looks at and changes, on the terminal, which networks other computers
// may connect on. It works on the saved decisions, so it can be used while the server runs
// (which picks the changes up within a few seconds) or while it does not.

import { createInterface } from 'node:readline';
import type { Lan } from './lan.js';

/** What the server prints so that a decision is never a dead end. */
export const CHANGE_HINT = 'To change which networks other computers may connect on: npm run networks';

function list(lan: Lan): ReturnType<Lan['view']> {
  const networks = lan.view();
  if (!networks.length) {
    console.log('No network is remembered, and this computer is not on one lightshell can recognise.');
    return networks;
  }
  console.log('Networks other computers may connect on:');
  const width = Math.max(...networks.map((n) => n.name.length));
  networks.forEach((n, i) => {
    const state = n.state === 'new' ? 'not decided' : n.state;
    console.log(`  ${i + 1}. ${n.name.padEnd(width)}  ${state.padEnd(11)}  ${n.here ? `this computer is on it now (${n.subnet})` : ''}`.trimEnd());
  });
  return networks;
}

export async function networksMenu(lan: Lan, hasPassword: boolean): Promise<void> {
  let networks = list(lan);
  if (!networks.length) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log('Run this in a terminal to change them.');
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let closed = false;
  let pending: ((v: string | null) => void) | undefined;
  rl.on('SIGINT', () => rl.close());
  rl.on('close', () => {
    closed = true;
    pending?.(null);
  });
  const ask = (question: string) =>
    new Promise<string | null>((resolve) => {
      if (closed) return resolve(null);
      pending = resolve;
      rl.question(question, (text) => resolve(text.trim().toLowerCase()));
    });
  let changed = false;
  for (;;) {
    const pick = await ask('\nNumber of the network to change, or Enter to finish: ');
    if (!pick) break;
    const n = networks[Number(pick) - 1];
    if (!n) {
      console.log(`There is no network ${pick} in the list.`);
      continue;
    }
    const allow = n.here || n.state === 'blocked' ? 'a = allow, ' : '';
    const what = await ask(`"${n.name}": ${allow}b = block, f = forget (lightshell asks again), Enter = leave as it is: `);
    if (what === null) break;
    if (!what) continue;
    const to = what === 'a' && allow ? true : what === 'b' ? false : what === 'f' ? null : undefined;
    if (to === undefined) {
      console.log('Nothing was changed: type a, b or f.');
      continue;
    }
    if (to && !hasPassword) {
      console.log('Other computers sign in with a password, and none is set. Set one first: npm start -- --set-password');
      continue;
    }
    await lan.decide(n.id, to);
    changed = true;
    console.log('');
    networks = list(lan);
    if (!networks.length) break;
  }
  if (!closed) rl.close();
  else process.stdout.write('\n');
  if (changed) console.log('Saved. A running server follows within a few seconds.');
}
