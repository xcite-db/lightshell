#!/usr/bin/env node
// Stands in for the Codex command line tool in the smoke test: it takes the arguments
// lightshell passes to `codex exec --experimental-json`, reads the message from standard input,
// and prints events of the shapes the real one prints.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const say = (e) => process.stdout.write(JSON.stringify(e) + '\n');
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const text = readFileSync(0, 'utf8');
const resumed = args.includes('resume') ? args[args.length - 1] : undefined;
const cwd = after('--cd') ?? process.cwd();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

if (args[0] !== 'exec' || args[1] !== '--experimental-json') {
  console.error('unexpected arguments: ' + args.join(' '));
  process.exit(2);
}
if (resumed === 'gone-thread') {
  console.error('Error: no rollout found for thread id gone-thread');
  process.exit(1);
}
if (!resumed) say({ type: 'thread.started', thread_id: 'thread-' + process.pid });
say({ type: 'turn.started' });
if (text.startsWith('crash')) {
  console.error('something broke inside');
  process.exit(3);
}
if (text.startsWith('fail')) {
  say({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } });
  process.exit(1);
}
if (text.startsWith('slow')) await wait(60_000);
say({ type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'thinking it over' } });
say({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'ls', aggregated_output: '', status: 'in_progress' } });
await wait(250);
say({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'ls', aggregated_output: 'a.txt\n', exit_code: 0, status: 'completed' } });
const file = /^write (\S+)/.exec(text)?.[1];
if (file) {
  const kind = existsSync(join(cwd, file)) ? 'update' : 'add';
  writeFileSync(join(cwd, file), 'written by codex\n');
  say({ type: 'item.completed', item: { id: 'f1', type: 'file_change', changes: [{ path: join(cwd, file), kind }], status: 'completed' } });
}
say({ type: 'item.started', item: { id: 'm1', type: 'agent_message', text: 'sandbox ' } });
const images = args.filter((a, i) => args[i - 1] === '--image').length;
const reply = `sandbox ${after('--sandbox')}${args.some((a) => a.includes('network_access=true')) ? '+net' : ''}; ${resumed ? 'resumed ' + resumed : 'new'}; images ${images}; said: ${text}`;
say({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: reply } });
say({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0 } });
