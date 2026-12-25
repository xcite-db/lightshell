// The tools an agent gets for the project's backend on XCiteDB. They reach the sandbox of the
// checkout the agent works in. The one thing they see of live is which functions failed there.

import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { BackendChange, BackendCheck, BackendRun, BackendState, BackendView } from './protocol.js';
import { failed, text, type ToolSet } from './toolset.js';

export const BACKEND_SERVER = 'backend';
const name = (t: string) => `mcp__${BACKEND_SERVER}__${t}`;
/** These look, or change only the sandbox by what is in the project's files already. */
export const BACKEND_FREE = new Set(['status', 'data', 'runs', 'check_access', 'live_errors', 'apply'].map(name));

/** What the tools do their work with; bound to one agent tab. */
export interface BackendApi {
  state(): BackendState;
  view(): Promise<BackendView>;
  data(path: string): Promise<string>;
  runs(fn: string): Promise<BackendRun[]>;
  tryOut(fn: string, input: string, person?: string): Promise<{ text: string; run: BackendRun }>;
  check(): Promise<BackendCheck>;
  apply(): Promise<BackendChange[]>;
  viewAs(person: string | null): Promise<string>;
  liveErrors(): Promise<{ fn: string; text: string; at: number }[]>;
}

const when = (at: number) => new Date(at).toISOString().replace('T', ' ').slice(0, 19);
const runText = (r: BackendRun): string =>
  [`${when(r.at)} ${r.ok ? 'worked' : 'FAILED'}${r.ms !== undefined ? ` in ${r.ms} ms` : ''}${r.who ? ` as ${r.who}` : ''}`, r.error ? `  ${r.error}` : '', ...r.logs.map((l) => `  [${l.level}] ${l.text}`)].filter(Boolean).join('\n');
export const checkText = (c: BackendCheck): string =>
  [
    ...(c.bad.length ? ['Not safe:', ...c.bad.map((b) => `- ${b}`)] : ['Nothing unsafe was found.']),
    ...(c.look.length ? ['Worth a look, if it is not meant so:', ...c.look.map((b) => `- ${b}`)] : []),
    '',
    'place | not signed in | another signed-in person',
    ...c.rows.map((r) => `${r.path} | ${r.visitor} | ${r.other}`),
  ].join('\n');
const changeText = (c: BackendChange) => `- ${c.kind} ${c.name}: ${c.how}${c.says ? ` (${c.says})` : ''}${c.risky ? ' — RISKY: open to people who are not signed in' : ''}`;

const READS = { annotations: { readOnlyHint: true } };

export function backendTools(b: BackendApi): ToolSet {
  const go = async (f: () => Promise<string>) => f().then(text, failed);
  return {
    name: BACKEND_SERVER,
    version: '1.0.0',
    instructions: [
      "These tools show and try the project's backend on XCiteDB: data, people, functions and access rules, in the sandbox that belongs to this checkout. Nothing here reaches live data; the user publishes with a button of their own.",
      'Functions and rules are files under ./xcitedb. After changing them call apply, then try_function or check_access to see that they do what was meant.',
      'When a call was refused or a function failed, look at runs first: it has the error and what the function logged.',
      'The sandbox has made-up people to try things as. The Browser tab can be shown as one of them with view_as.',
    ].join(' '),
    tools: [
      tool('status', 'Show the backend of this checkout: its sandbox, test people, functions, access rules in plain words, and the top folders of its data.', {}, () =>
        go(async () => {
          const s = b.state();
          if (!s.box) return 'This checkout has no sandbox yet. The user can make one in the Backend tab.';
          const v = await b.view();
          return [
            `Sandbox: ${s.box.name}${s.box.shared ? ' (shared with another checkout)' : ''}`,
            `Test people: ${s.box.people.map((p) => `${p.name} <${p.email}>`).join(', ')}`,
            `Data: ${v.folders.map((f) => f.path).join(', ') || 'none yet'}`,
            `Functions:${v.functions.length ? '' : ' none'}`,
            ...v.functions.map((f) => `- ${f.name}${f.about ? `: ${f.about}` : ''} (${f.runs} recent runs, ${f.failed} failed)`),
            `Rules of the project:${v.rules.some((r) => !r.builtIn) ? '' : ' none'}`,
            ...v.rules.filter((r) => !r.builtIn).map((r) => `- ${r.id}: ${r.says}${r.risky ? ' RISKY' : ''}`),
            `Built in: ${v.rules.filter((r) => r.builtIn).length} rules that keep people's own space private.`,
          ].join('\n');
        }), READS),
      tool('data', 'Read data in the sandbox: the document at a path, or what is in a folder.', { path: z.string().describe('Such as /posts or /posts/1. / lists the top folders.') }, ({ path }) => go(() => b.data(path)), READS),
      tool('runs', 'Show the latest runs of a function in the sandbox: who called it, the error if it failed, and what it logged.', { function: z.string() }, (a) => go(async () => (await b.runs(a.function)).slice(0, 10).map(runText).join('\n') || 'It has not run yet.'), READS),
      tool('check_access', 'Find out who can read, change and delete what in the sandbox, by trying it as somebody who is not signed in and as another signed-in person. Do this after changing a rule.', {}, () => go(async () => checkText(await b.check())), READS),
      tool('live_errors', 'Show which functions failed on the published app in the last day.', {}, () => go(async () => (await b.liveErrors()).map((e) => `${when(e.at)} ${e.fn}: ${e.text}`).join('\n') || 'None failed.'), READS),
      tool('apply', "Bring the functions, rules, triggers and settings of the checkout's ./xcitedb folder into its sandbox.", {}, () => go(async () => (await b.apply()).map(changeText).join('\n') || 'The sandbox has everything already.')),
      tool(
        'try_function',
        'Call a function in the sandbox as the app would, with the access rules on.',
        { function: z.string(), input: z.string().optional().describe('The input, as JSON.'), person: z.string().optional().describe('The test person to call it as; leave out for somebody who is not signed in.') },
        (a) =>
          go(async () => {
            const r = await b.tryOut(a.function, a.input ?? '', a.person);
            return [runText(r.run), r.text ? `Answer: ${r.text}` : ''].filter(Boolean).join('\n');
          }),
      ),
      tool('view_as', 'Show the Browser tab as one of the test people, signed in when the page has a sign-in form, or as the ordinary browser again.', { person: z.string().nullable().describe('The name of a test person, or null.') }, ({ person }) => go(() => b.viewAs(person))),
    ],
  };
}

/** The same tools without those that change something. */
export const readingOnly = (s: ToolSet): ToolSet => ({ ...s, tools: s.tools.filter((t) => t.annotations?.readOnlyHint) });
