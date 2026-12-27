// The tools an agent gets for the project's backend on XCiteDB. They reach the sandbox of the
// checkout the agent works in. The one thing they see of live is which functions failed there.

import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { BackendAct, BackendCall, BackendCallResult, BackendChange, BackendCheck, BackendRun, BackendState, BackendWhere, BackendWhy, BackendWrong, CpView } from './protocol.js';
import { failed, text, type ToolSet } from './toolset.js';

export const BACKEND_SERVER = 'backend';
const name = (t: string) => `mcp__${BACKEND_SERVER}__${t}`;
/** These look, or change only the sandbox by what is in the project's files already. */
export const BACKEND_FREE = new Set(['status', 'diff', 'data', 'runs', 'check_access', 'live_errors', 'apply', 'what_failed', 'explain_access', 'run_tests'].map(name));

/** What the tools do their work with; bound to one agent tab. */
export interface BackendApi {
  state(): BackendState;
  compare(): Promise<CpView>;
  diff(id: string, where: BackendWhere): Promise<string>;
  data(path: string): Promise<string>;
  runs(fn: string): Promise<BackendRun[]>;
  tryOut(fn: string, input: string, person?: string): Promise<{ text: string; run: BackendRun }>;
  check(): Promise<BackendCheck>;
  apply(): Promise<{ changes: BackendChange[]; refused: string[] }>;
  viewAs(person: string | null): Promise<string>;
  liveErrors(): Promise<{ fn: string; text: string; at: number }[]>;
  wrong(): Promise<BackendWrong[]>;
  why(o: { person?: string; path: string; action: BackendAct; reason?: string }): Promise<BackendWhy>;
  runTests(fn?: string): Promise<{ calls: BackendCall[]; results: BackendCallResult[] }>;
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

const wrongText = (w: BackendWrong): string =>
  [
    `${when(w.at)} ${w.kind === 'run' ? `${w.what} FAILED` : w.kind === 'refused' ? `REFUSED ${w.what}` : `ERROR ${w.what}`}${w.count > 1 ? `, ${w.count} times` : ''}${w.who ? ` (${w.who})` : ''}`,
    `  ${w.text}`,
    w.reason ? `  Reason: ${w.reason}` : '',
    w.fix ? `  What XCiteDB says would help: ${w.fix}` : '',
    w.input ? `  Input: ${w.input.slice(0, 1000)}` : '',
    ...w.logs.map((l) => `  [${l.level}] ${l.text}`),
  ]
    .filter(Boolean)
    .join('\n');
export const testsText = (r: { calls: BackendCall[]; results: BackendCallResult[] }): string => {
  const bad = r.results.filter((x) => !x.ok).length;
  return [
    bad ? `${bad} of ${r.results.length} FAILED.` : `All ${r.results.length} are as expected.`,
    ...r.results.map((x) => {
      const c = r.calls.find((k) => k.id === x.id)!;
      return x.ok ? `- ok: ${c.fn}: ${c.name}` : [`- FAILED: ${c.fn}: ${c.name} (${c.file})`, `  ${x.why}`, x.got && !x.why?.includes(x.got) ? `  It gave: ${x.got.slice(0, 1500)}` : '', ...x.logs.map((l) => `  [${l.level}] ${l.text}`)].filter(Boolean).join('\n');
    }),
  ].join('\n');
};

const STANDS: Record<string, string> = { new: 'not deployed yet', changed: 'the files differ', theirs: 'was CHANGED ON THE SERVER since it was deployed', gone: 'deployed, but no longer in the files', only: 'on the server only, not in the files', blocked: 'XCiteDB would REFUSE it', unused: 'its file does nothing' };
export function statusText(s: BackendState, v: CpView): string {
  const out: string[] = [];
  if (!s.connected) return 'This project is not connected to XCiteDB.';
  out.push(s.box ? `Sandbox: ${s.box.name}${s.box.shared ? ' (shared with another checkout)' : ''}. Test people: ${s.box.people.map((p) => `${p.name} <${p.email}>`).join(', ')}` : 'This checkout has no sandbox yet. The user can make one in the Backend tab.');
  if (s.own) out.push('The app itself uses the keys in the project’s own files, not the sandbox.');
  if (!v.base) out.push('There is no ./xcitedb folder yet.');
  if (v.problem) out.push(`Not compared: ${v.problem}`);
  for (const [where, name] of [['sandbox', 'The sandbox'], ['live', 'Live']] as const) {
    if (!v[where]) continue;
    if (v[where].error) out.push(`${name} could not be compared: ${v[where].error}`);
    else if (!v.problem) {
      const off = v.items.filter((i) => i[where] && i[where].is !== 'same');
      out.push(off.length ? `${name}, against the files:` : `${name} has what the files say.`);
      for (const i of off) out.push(`- ${i.id}: ${STANDS[i[where]!.is]}.${[i[where]!.why, i[where]!.fix].filter(Boolean).map((t) => ` ${t}`).join('')}`);
    }
  }
  const files = v.items.filter((i) => i.file);
  out.push(`In the files:${files.length ? '' : ' nothing'}`, ...files.map((i) => `- ${i.id}${i.says ? `: ${i.says}` : ''}${i.risky ? ' RISKY: open to people who are not signed in' : ''}`));
  return out.join('\n');
}

const READS = { annotations: { readOnlyHint: true } };

export function backendTools(b: BackendApi): ToolSet {
  const go = async (f: () => Promise<string>) => f().then(text, failed);
  return {
    name: BACKEND_SERVER,
    version: '1.0.0',
    instructions: [
      "These tools show and try the project's backend on XCiteDB, in the sandbox that belongs to this checkout. status also compares with live. Nothing here changes live: the user deploys there with a button of their own.",
      'Functions, access rules and settings are files under ./xcitedb. After changing them call apply, then try_function or check_access to see that they do what was meant.',
      'When something was refused or failed, look at what_failed first: it has the errors, what the functions logged, and the reasons given. explain_access tells which rule decides.',
      'Tests of functions are calls kept in xcitedb/calls/<function>.json, and run_tests runs them, each in a fresh, empty session that gets the files as they are, with no need to apply first: {"calls":[{"name":"What should happen","as":"Alice","input":{},"before":{"/path":{"data":"there before"}},"expect":{"answer":{"part":"of the answer"}},"data":{"/path":{"part":"of what is there afterwards"}}}]}. as is Alice, Bob, or left out for somebody not signed in; {{Alice}} anywhere stands for her user id, and {{any}} for a value that differs each time. expect is an answer (what it has besides does not matter), {"error":"part of the message"}, or {} for just working. Nothing is sent to other services in a test, unless "outside" names a profile in xcitedb/control-plane/profiles with the answers they give; the user has to put such a profile on live first. When you change what a function does, change or add its calls too.',
      'The sandbox has made-up people to try things as. The Browser tab can be shown as one of them with view_as.',
    ].join(' '),
    tools: [
      tool('status', "Show how the backend's functions, access rules and settings in ./xcitedb stand against this checkout's sandbox and against live: what is not deployed yet, what was changed on a server, and what XCiteDB would refuse and why.", {}, () => go(async () => statusText(b.state(), await b.compare())), READS),
      tool('diff', 'Show what differs between the files of one element and what a server has.', { id: z.string().describe('As status lists it, such as function/createInvoice or policy/editors.'), where: z.enum(['sandbox', 'live']) }, ({ id, where }) => go(() => b.diff(id, where)), READS),
      tool('data', 'Read data in the sandbox: the document at a path, or what is in a folder.', { path: z.string().describe('Such as /posts or /posts/1. / lists the top folders.') }, ({ path }) => go(() => b.data(path)), READS),
      tool('runs', 'Show the latest runs of a function in the sandbox: who called it, the error if it failed, and what it logged.', { function: z.string() }, (a) => go(async () => (await b.runs(a.function)).slice(0, 10).map(runText).join('\n') || 'It has not run yet.'), READS),
      tool('check_access', 'Find out who can read, change and delete what in the sandbox, by trying it as somebody who is not signed in and as another signed-in person. Do this after changing a rule.', {}, () => go(async () => checkText(await b.check())), READS),
      tool('live_errors', 'Show which functions failed on the published app in the last day.', {}, () => go(async () => (await b.liveErrors()).map((e) => `${when(e.at)} ${e.fn}: ${e.text}`).join('\n') || 'None failed.'), READS),
      tool('what_failed', "Show what went wrong in the sandbox in the last days: functions that failed, with their logs, and requests that were refused, with the reason. The same thing again and again is told once.", {}, () => go(async () => (await b.wrong()).slice(0, 15).map(wrongText).join('\n\n') || 'Nothing went wrong.'), READS),
      tool(
        'explain_access',
        'Find out whether somebody may do something in the sandbox, and which rule decides.',
        { path: z.string().describe('The place of the data, such as /posts/1.'), action: z.enum(['read', 'write', 'delete', 'list']), person: z.string().optional().describe('The test person; leave out for somebody who is not signed in.') },
        (a) =>
          go(async () => {
            const w = await b.why(a);
            return [w.says, w.id ? `It is decided by ${w.id}${w.rule ? `: ${w.rule}` : ''}` : ''].filter(Boolean).join('\n');
          }),
        READS,
      ),
      tool('run_tests', "Run the calls that are kept as tests in xcitedb/calls, all or those of one function, against the checkout's files as they are now. Each runs in a fresh session; the sandbox and live are not touched.", { function: z.string().optional() }, (a) =>
        go(async () => {
          const r = await b.runTests(a.function);
          return r.calls.length ? testsText(r) : 'No calls are kept as tests yet. Write some in xcitedb/calls/<function>.json.';
        }),
        READS,
      ),
      tool('apply', "Deploy the checkout's ./xcitedb folder to its sandbox: functions, rules, triggers, settings and the rest. What is no longer in the files is removed there.", {}, () => go(async () => {
        const got = await b.apply();
        return [got.changes.map(changeText).join('\n') || (got.refused.length ? '' : 'The sandbox has everything already.'), got.refused.length ? `XCiteDB REFUSED:\n${got.refused.map((r) => `- ${r}`).join('\n')}` : ''].filter(Boolean).join('\n');
      })),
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
