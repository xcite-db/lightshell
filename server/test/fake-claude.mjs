#!/usr/bin/env node
// Stands in for Claude Code in the smoke test, as far as signing in and paying go. Like the real
// one it uses the subscription while its sign-in is good, and otherwise whatever is billed per use:
// a key in the environment, or a Console sign-in under ANTHROPIC_CONFIG_DIR (which it does not
// tell of). The file "plan" in FAKE_CLAUDE_DIR says how the sign-in is; "billed" lists what was
// answered per use.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const dir = process.env.FAKE_CLAUDE_DIR;
const args = process.argv.slice(2);
if (args[0] === 'auth') {
  writeFileSync(join(dir, 'plan'), 'good');
  console.log(`signed in (${args.slice(1).join(' ')})`);
  process.exit(0);
}
const good = () => readFileSync(join(dir, 'plan'), 'utf8') === 'good';
const key = process.env.ANTHROPIC_API_KEY;
const console_ = existsSync(join(process.env.ANTHROPIC_CONFIG_DIR ?? '/nonexistent', 'credentials'));
// Which it is, is settled when the program starts.
const how = key ? 'key' : good() ? 'plan' : console_ ? 'console' : 'none';
const session_id = `fake-${process.pid}`;
const uuid = () => crypto.randomUUID();
const say = (m) => process.stdout.write(JSON.stringify({ session_id, uuid: uuid(), ...m }) + '\n');
const answer = (r, response) => process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: r.request_id, response } }) + '\n');

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const m = JSON.parse(line);
  if (m.type === 'control_request') {
    const q = m.request;
    if (q.subtype === 'initialize')
      answer(m, { commands: [{ name: 'compact', description: 'x', argumentHint: '' }], agents: [], output_style: 'default', available_output_styles: [], models: [], account: { apiProvider: 'firstParty', ...(how === 'key' ? { apiKeySource: 'ANTHROPIC_API_KEY' } : how === 'plan' ? { subscriptionType: 'Claude Max' } : {}) } });
    else if (q.subtype === 'get_status') answer(m, { sections: [{ title: 'Session', rows: [{ label: 'Login method', value: how }] }] });
    else if (q.subtype === 'side_question') answer(m, { response: `aside: ${q.question}`, synthetic: false });
    else answer(m, {});
    continue;
  }
  if (m.type !== 'user') continue;
  const text = typeof m.message.content === 'string' ? m.message.content : '';
  say({ type: 'system', subtype: 'init', apiKeySource: how === 'key' ? 'ANTHROPIC_API_KEY' : 'none', cwd: process.cwd(), tools: [], mcp_servers: [], model: 'fake', permissionMode: 'default', slash_commands: [], output_style: 'default', skills: [], plugins: [], claude_code_version: '2.1.358' });
  const ok = how === 'key' || how === 'console' || (how === 'plan' && good());
  if (ok && how !== 'plan') appendFileSync(join(dir, 'billed'), `${how}: ${text}\n`);
  // "slow …" leaves time to ask something meanwhile.
  if (text.startsWith('slow')) await new Promise((r) => setTimeout(r, 1500));
  say({ type: 'assistant', parent_tool_use_id: null, ...(ok ? {} : { error: 'authentication_failed' }), message: { id: uuid(), type: 'message', role: 'assistant', model: 'fake', content: [{ type: 'text', text: ok ? `${how}: ${text}` : 'Not logged in' }], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  say({ type: 'result', subtype: 'success', is_error: !ok, result: '', duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {}, modelUsage: {}, permission_denials: [] });
}
