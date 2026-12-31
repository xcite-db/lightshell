// One Claude agent session per Claude tab, driven through the Agent SDK.
//
// The SDK runs the Claude Code executable as a child process and exchanges
// typed messages with it. A locally installed `claude` is used when one is
// found; otherwise the copy bundled with the SDK. Credentials and settings are
// whatever that executable already uses on this machine; lightshell never
// reads or stores them.
//
// The session is kept in streaming-input mode so one process serves the whole
// conversation, can be interrupted, and can ask for tool approvals.

import { randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  createSdkMcpServer,
  query,
  type AccountInfo,
  type McpServerConfig,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import type { AgentCallbacks, AgentKind, AgentSession } from './agents.js';
import { BACKEND_FREE, BACKEND_SERVER, backendTools } from './backendtools.js';
import { BROWSER_READ_ONLY, BROWSER_SERVER, browserTools } from './browsertools.js';
import { WORK_READ_ONLY, WORK_RECORD, WORK_SERVER, workTools } from './worktools.js';
import type { ClaudeMode, ClaudeTask, ImageData, SlashCmd, StatusSection } from './protocol.js';

/** The tool Claude uses to ask the user multiple-choice questions. */
const QUESTION_TOOL = 'AskUserQuestion';
const RESULT_CHARS = 20_000;
const INPUT_CHARS = 50_000;
/** Finished subagents and background commands stay listed up to this many. */
const KEEP_TASKS = 30;
const PROMPT_CHARS = 4000;
/** A paused subagent waits inside a hook; Claude Code would let it go on when the hook's time is up. */
const PAUSE_LIMIT_SECONDS = 30 * 24 * 3600;
const WORKTREE_TOOLS = new Set(['EnterWorktree', 'ExitWorktree']);

/** What Claude Code calls a kind of task, as the name shown for it. */
function taskKind(type: string | undefined): string {
  if (!type || type === 'local_agent' || type === 'subagent') return 'agent';
  if (type === 'local_bash' || type === 'shell') return 'shell';
  return type.replace(/^local_/, '').replace(/_/g, ' ');
}

let located: string | null | undefined;

/** A locally installed Claude Code executable, or undefined to use the bundled one. */
export function findClaude(): string | undefined {
  if (located !== undefined) return located ?? undefined;
  const override = process.env.LIGHTSHELL_CLAUDE;
  if (override) return (located = override);
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const dirs = [...(process.env.PATH ?? '').split(delimiter), join(homedir(), '.local', 'bin')];
  for (const dir of dirs) {
    if (!dir) continue;
    const p = join(dir, name);
    if (existsSync(p)) return (located = p);
  }
  located = null;
  return undefined;
}

// ---------- subscription or API ----------
//
// Claude Code takes whatever credential it finds. With a subscription whose sign-in has expired it
// goes on, without a word, with an API key or a Claude Console sign-in it finds on the machine, and
// those are billed per use. A session that is to stay on the subscription is therefore started
// without them, so that an expired sign-in is an error and not a bill.

/** Variables that hold, or lead to, a credential billed per use. */
const API_VARS = /^ANTHROPIC_(API_KEY|AUTH_TOKEN|PROFILE|IDENTITY_TOKEN|IDENTITY_TOKEN_FILE|FEDERATION_RULE_ID)$/;
let nowhere: string | undefined;

/** The environment for a session that may use the subscription and nothing else. */
export function planEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !API_VARS.test(k)));
  // The Console sign-in is looked for in this folder; an empty one has none.
  if (!nowhere || !existsSync(nowhere)) {
    const made = (nowhere = mkdtempSync(join(tmpdir(), 'lightshell-no-console-')));
    process.once('exit', () => {
      try {
        rmdirSync(made);
      } catch {
        /* gone, or no longer empty */
      }
    });
  }
  out.ANTHROPIC_CONFIG_DIR = nowhere;
  return out;
}

/** What Claude would be billed to per use if it were let, in words; undefined when nothing is seen. */
export function apiAround(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.ANTHROPIC_API_KEY) return 'the API key in ANTHROPIC_API_KEY';
  if (env.ANTHROPIC_AUTH_TOKEN) return 'the token in ANTHROPIC_AUTH_TOKEN';
  const dir = env.ANTHROPIC_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'anthropic');
  try {
    if (readdirSync(join(dir, 'credentials')).length) return `the Claude Console sign-in in ${dir}`;
  } catch {
    /* there is none */
  }
  return undefined;
}

/** What an account that is billed per use is billed to; undefined for a subscription, or for no account at all. */
export function apiOf(a: Pick<AccountInfo, 'apiKeySource' | 'apiProvider'>): string | undefined {
  if (a.apiProvider && a.apiProvider !== 'firstParty') return `the provider ${a.apiProvider}`;
  switch (a.apiKeySource) {
    case undefined:
    case 'none':
      return undefined;
    case 'ANTHROPIC_API_KEY':
      return 'the API key in ANTHROPIC_API_KEY';
    case 'apiKeyHelper':
      return 'the API key that the apiKeyHelper of the Claude Code settings gives';
    case '/login managed key':
      return 'the Claude Console API key that Claude Code has saved';
    default:
      return `an API key (${a.apiKeySource})`;
  }
}

/** The Claude Code that comes with the SDK, for when none is installed. */
function bundledClaude(): string | undefined {
  const find = createRequire(import.meta.url).resolve;
  for (const libc of ['', '-musl']) {
    try {
      return find(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${libc}/claude${process.platform === 'win32' ? '.exe' : ''}`);
    } catch {
      /* not this one */
    }
  }
  return undefined;
}

/** For a turn that had begun its work when the sign-in ran out. */
const CARRY_ON_SIGNED_IN =
  '(From lightshell, not typed by the user.) Your turn was cut off because the Claude sign-in had expired. The user has dealt with that. Carry on from where you were.';

/** Calls of the SDK that its types do not declare; older versions may lack them. */
interface Undeclared {
  getStatus?(): Promise<{ sections?: { title?: string; rows?: { label?: string; key?: string; value?: unknown }[] }[] }>;
  askSideQuestion?(question: string, opts?: { history?: { question: string; response: string }[] }): Promise<{ response: string; synthetic?: boolean } | null>;
}

/**
 * Claude Code keeps each conversation under the folder it was held in, and resumes it only from there.
 * When that folder gets a new path, this puts a copy of the conversation where it will be looked for.
 * It reaches into Claude Code's own files, so nothing rests on it: a conversation that is not found
 * afterwards starts anew, as one from another machine does.
 */
export function carryConversation(sessionId: string, from: string, to: string): boolean {
  if (!/^[\w-]+$/.test(sessionId)) return false;
  const home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  // Its name for a folder: the path with everything but letters and digits made a dash.
  const dirOf = (path: string) => join(home, 'projects', path.replace(/[^a-zA-Z0-9]/g, '-'));
  try {
    const file = join(dirOf(from), `${sessionId}.jsonl`);
    if (!existsSync(file)) return false;
    mkdirSync(dirOf(to), { recursive: true });
    const there = join(dirOf(to), `${sessionId}.jsonl`);
    if (!existsSync(there)) copyFileSync(file, there);
    // What its subagents said is kept beside it, in a folder of the same name.
    const side = join(dirOf(from), sessionId);
    if (existsSync(side) && !existsSync(join(dirOf(to), sessionId))) cpSync(side, join(dirOf(to), sessionId), { recursive: true });
    return true;
  } catch {
    return false;
  }
}

/** Unbounded async queue feeding user messages to the SDK. */
class Inbox<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiter: ((r: IteratorResult<T>) => void) | undefined;
  private ended = false;

  push(item: T): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w({ value: item, done: false });
    } else this.items.push(item);
  }

  end(): void {
    this.ended = true;
    this.waiter?.({ value: undefined, done: true });
    this.waiter = undefined;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiter = resolve));
      },
    };
  }
}

interface Pending {
  tool: string;
  input: Record<string, unknown>;
  resolve: (r: PermissionResult) => void;
  suggestions?: PermissionUpdate[];
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}\n… (${(s.length - max).toLocaleString()} more characters)` : s;
}

/** Text of a tool result, whose content is a string or a list of blocks. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return clip(content, RESULT_CHARS);
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === 'object') {
      const b = block as { type?: string; text?: string };
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      else if (b.type) parts.push(`[${b.type}]`);
    }
  }
  return clip(parts.join('\n'), RESULT_CHARS);
}

/** Tool input with very long strings shortened, so one huge write does not bloat storage. */
function trimInput(input: unknown): unknown {
  if (JSON.stringify(input ?? null).length <= INPUT_CHARS) return input;
  if (!input || typeof input !== 'object') return input;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) out[k] = typeof v === 'string' ? clip(v, 8000) : v;
  return out;
}

/** Goes with a message sent during a turn, after the user's own words; it is not shown in the conversation. */
const MEANWHILE =
  '(A note from the development environment, not from the user: the message above was sent while you were working. If it asks something, answer that now, in text the user can read, before your next tool call; look something up first only if the answer needs it. Do not leave the answer for the end of the work, and do not let it replace the work: carry on with that afterwards, unless the message says otherwise. If it asks for a change or for more work, say in a sentence how you take it, and carry on. Do not mention this note.)'

/** For when Claude read such a message and went on working without a word to the user. */
const answerNow = (text: string): string =>
  `A note from the development environment: the user sent you this message while you were working, and you have gone on without a word to them:\n\n${text.slice(0, 2000)}\n\nReply to it now, in text the user can read, before your next tool call: answer what it asks, or say how you take it. Then carry on with your work. Do not mention this note.`;

export class ClaudeSession implements AgentSession {
  busy = false;
  private inbox = new Inbox<SDKUserMessage>();
  private q: Query;
  private pending = new Map<string, Pending>();
  private closing = false;
  private dead = false;
  private idleTimer: NodeJS.Timeout | undefined;
  /** Commands that only make sense in Claude Code's own terminal. */
  private terminalOnly = new Set<string>();
  private askedCommands = false;
  /** The plan last put to the user for approval. */
  private proposed = '';
  private tasks = new Map<string, ClaudeTask>();
  /** Subagents the user paused. */
  private paused = new Set<string>();
  /** Paused subagents that are waiting before a tool call, and what lets each of them go on. */
  private held = new Map<string, (() => void)[]>();
  /** Running tasks the user deleted: hidden, and forgotten once they have ended. */
  private removed = new Set<string>();
  /** Calls of the tools that move Claude between worktrees, by tool-call id. */
  private treeCalls = new Map<string, string>();

  constructor(
    cwd: string,
    resume: string | undefined,
    mode: ClaudeMode,
    private cb: AgentCallbacks,
    /** Extra tools for this session, and the names among them that need no approval. */
    extra: { mcpServers?: Record<string, McpServerConfig>; allow?: Set<string>; model?: string; plan?: boolean; env?: Record<string, string>; owed?: (when: 'during' | 'end') => Promise<string | undefined>; planned?: (plan: string) => Promise<string | undefined> } = {},
  ) {
    this.plan = !!extra.plan;
    const env = { ...process.env, ...extra.env };
    this.q = query({
      prompt: this.inbox,
      options: {
        cwd,
        resume,
        permissionMode: mode,
        model: extra.model,
        includePartialMessages: true,
        // Each message comes back when Claude takes it up, which is how `steer` learns it was read.
        extraArgs: { 'replay-user-messages': null },
        // Given at all, this is the whole environment and not an addition to it.
        env: this.plan ? planEnv(env) : env,
        pathToClaudeCodeExecutable: findClaude(),
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        mcpServers: extra.mcpServers,
        hooks: {
          PreToolUse: [{ timeout: PAUSE_LIMIT_SECONDS, hooks: [(input, _id, opts) => this.gate(input.agent_id, opts.signal).then(() => ({}))] }],
          // Long at an item of the queue with nothing recorded of it: told once in a while to record where it stands,
          PostToolUse: [
            {
              timeout: 10,
              hooks: [
                async (input) => {
                  if (input.hook_event_name !== 'PostToolUse' || input.agent_id) return {};
                  // A plan the user approved is kept with the project's plans, and the agent told so.
                  // (The hook is not given the plan; it is what the approval was asked for.)
                  const plan = input.tool_name === 'ExitPlanMode' ? this.proposed : '';
                  if (plan) this.proposed = '';
                  const kept = plan.trim() ? await extra.planned?.(plan).catch(() => undefined) : undefined;
                  if (kept) return { hookSpecificOutput: { hookEventName: 'PostToolUse' as const, additionalContext: kept } };
                  // The user's message goes first: a note that is not to be mentioned, read beside it, had it passed over.
                  if (this.steered.size) return {};
                  const left = this.unanswered;
                  this.unanswered = undefined;
                  if (left) return { hookSpecificOutput: { hookEventName: 'PostToolUse' as const, additionalContext: answerNow(left) } };
                  if (!extra.owed) return {};
                  const note = await extra.owed('during').catch(() => undefined);
                  return note ? { hookSpecificOutput: { hookEventName: 'PostToolUse' as const, additionalContext: note } } : {};
                },
              ],
            },
          ],
          // and held once at the end of the turn, should that still be owed.
          Stop: [
            {
              timeout: 20,
              hooks: [
                async (input) => {
                  if (input.hook_event_name !== 'Stop' || input.stop_hook_active || !extra.owed) return {};
                  const reason = await extra.owed('end').catch(() => undefined);
                  return reason ? { decision: 'block' as const, reason } : {};
                },
              ],
            },
          ],
        },
        canUseTool: (tool, input, opts) =>
          new Promise<PermissionResult>((resolve) => {
            if (tool === 'ExitPlanMode' && typeof input.plan === 'string') this.proposed = input.plan;
            if (extra.allow?.has(tool)) return resolve({ behavior: 'allow' });
            const id = opts.toolUseID;
            this.pending.set(id, { tool, input, resolve, suggestions: opts.suggestions });
            opts.signal.addEventListener('abort', () => {
              if (!this.pending.delete(id)) return;
              this.cb.permissionDone(id, 'expired');
              resolve({ behavior: 'deny', message: 'The request was cancelled.' });
            });
            this.cb.permission({
              id,
              tool,
              input: trimInput(input),
              title: opts.title,
              always: tool !== QUESTION_TOOL && !!opts.suggestions?.length && !opts.suppressAlwaysAllowRule,
            });
          }),
      },
    });
    this.ready = this.q.accountInfo().then<boolean, boolean>(
      (a) => {
        this.api = apiOf(a);
        if (this.api) return !this.plan;
        if (a.subscriptionType) {
          this.cb.subscribed();
          // Started before it was known to be on the subscription: the next process is held to it.
          this.renew = !this.plan;
        }
        return true;
      },
      () => true, // it says itself what is wrong
    );
    void this.pump();
  }

  /** Whether this session may use the subscription and nothing else. */
  private plan: boolean;
  /** Settles once it is known what the session is billed to; false when that is not allowed. Nothing is sent before. */
  private ready: Promise<boolean>;
  private api: string | undefined;
  private renew = false;
  /** Counts turns, so that one stopped before its message went out is not sent after all. */
  private turn = 0;
  /** The message of the turn under way, and whether it has reached Claude and Claude has begun on it. */
  private asked: { text: string; images: ImageData[]; sent: boolean; begun: boolean } | undefined;

  /** The session cannot go on without the user's word; what it was asked is handed back, to be sent again after. */
  private stuck(why: 'expired' | 'api'): void {
    const a = this.asked;
    this.asked = undefined;
    this.cb.signIn({ why, source: why === 'api' ? this.api : apiAround(), retry: a && (a.begun ? { text: CARRY_ON_SIGNED_IN, images: [] } : { text: a.text, images: a.images }) });
    // A new process is needed to pick up a sign-in made after this one started.
    this.close();
  }

  get alive(): boolean {
    return !this.dead && !this.closing;
  }

  send(text: string, images: ImageData[] = []): void {
    if (this.dead) throw new Error('the Claude session has ended');
    if (this.busy) throw new Error('Claude is still working on the previous message');
    this.busy = true;
    const asked: NonNullable<typeof this.asked> = { text, images, sent: false, begun: false };
    this.asked = asked;
    const turn = ++this.turn;
    void this.ready.then((ok) => {
      if (this.dead || this.closing || turn !== this.turn) return;
      if (!ok) return this.stuck('api');
      asked.sent = true;
      this.inbox.push(this.message(text, images));
    });
  }

  /** Messages handed over during a turn that Claude has not taken up yet, by the uuid each went with. */
  private steered = new Map<string, { ref: number; text: string }>();
  /** What the user sent during the turn, once Claude has read it and until it says something to them. */
  private unanswered: string | undefined;

  /**
   * Claude Code reads a message sent during a turn after the tool call under way, and starts a
   * turn with it when the turn ends first. Commands are left to wait: they are not for mid-turn.
   * Left to itself it often takes such a message as a remark on its work, and a question in it goes unanswered.
   */
  steer(ref: number, text: string, images: ImageData[] = []): boolean {
    if (this.dead || this.closing || !this.busy || text.trimStart().startsWith('/')) return false;
    const uuid = randomUUID();
    this.steered.set(uuid, { ref, text });
    const message = { ...this.message(text.trim() ? `${text}\n\n${MEANWHILE}` : text, images), uuid } as SDKUserMessage;
    // After the message that began the turn, should that still be held back.
    void this.ready.then((ok) => ok && !this.closing && this.inbox.push(message));
    return true;
  }

  private message(text: string, images: ImageData[]): SDKUserMessage {
    return {
      type: 'user',
      message: {
        role: 'user',
        content: images.length
          ? [
              ...images.map((i) => ({
                type: 'image' as const,
                source: { type: 'base64' as const, media_type: i.mime, data: i.data },
              })),
              ...(text.trim() ? [{ type: 'text' as const, text }] : []),
            ]
          : text,
      },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
    } as SDKUserMessage;
  }

  async interrupt(): Promise<void> {
    if (this.dead || !this.busy) return;
    if (this.asked && !this.asked.sent) {
      this.turn++;
      this.cb.event({ k: 'result', ok: false, subtype: 'interrupted', ms: 0, cost: 0, turns: 0 });
      return this.turnOver();
    }
    for (const id of [...this.pending.keys()]) this.decide(id, 'deny');
    await this.q.interrupt().catch(() => undefined);
    // The CLI normally ends the turn with a result; do not stay busy if it doesn't.
    this.idleTimer ??= setTimeout(() => this.turnOver(), 5000);
  }

  decide(id: string, decision: 'allow' | 'always' | 'deny'): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    if (decision !== 'deny' && p.tool === QUESTION_TOOL) return this.answer(id, {});
    this.pending.delete(id);
    if (decision === 'deny') {
      p.resolve({
        behavior: 'deny',
        message: p.tool === QUESTION_TOOL ? 'The user chose not to answer these questions.' : 'The user declined this action.',
      });
    }
    else if (decision === 'always') p.resolve({ behavior: 'allow', updatedPermissions: p.suggestions });
    else p.resolve({ behavior: 'allow' });
    this.cb.permissionDone(id, decision);
    return true;
  }

  /** Answers an AskUserQuestion call; nswers maps each question's text to the chosen answer. */
  answer(id: string, answers: Record<string, string>): boolean {
    const p = this.pending.get(id);
    if (!p || p.tool !== QUESTION_TOOL) return false;
    this.pending.delete(id);
    p.resolve({ behavior: 'allow', updatedInput: { ...p.input, answers } });
    this.cb.permissionDone(id, 'allow', answers);
    return true;
  }

  /** What Claude Code's own /status shows. */
  async status(): Promise<StatusSection[]> {
    await this.ready;
    const q = this.q as Query & Undeclared;
    if (q.getStatus) {
      const s = await q.getStatus();
      const out = (s.sections ?? []).map((x) => ({
        title: String(x.title ?? ''),
        // (The address is for Claude Code's sessions among themselves.)
        rows: (x.rows ?? []).filter((r) => r.label && r.key !== 'peer_address').map((r) => ({ label: String(r.label), value: String(r.value ?? '') })),
      }));
      if (out.some((x) => x.rows.length)) return [...out, this.billing()];
    }
    const a = await this.q.accountInfo();
    const rows = [['Email', a.email], ['Organization', a.organization], ['Plan', a.subscriptionType], ['API key', a.apiKeySource]];
    return [{ title: 'Account', rows: rows.flatMap(([label, value]) => (label && value ? [{ label, value }] : [])) }, this.billing()];
  }

  private billing(): StatusSection {
    const other = this.plan ? apiAround() : undefined;
    return {
      title: 'lightshell',
      rows: [
        { label: 'Billing', value: this.api ? `Per use, to ${this.api}${this.plan ? ' · not allowed; nothing is sent' : ''}` : this.plan ? 'Held to your Claude subscription' : 'Whatever Claude Code finds' },
        ...(other ? [{ label: 'Not used', value: other }] : []),
      ],
    };
  }

  /** Side questions of this session and their answers, so that one can follow up on another. */
  private asides: { question: string; response: string }[] = [];

  /** Answers a question from what is in the conversation, beside the work and without a trace in it. */
  async btw(question: string): Promise<string> {
    if (!(await this.ready)) {
      this.stuck('api');
      throw new Error('Not asked: that would have been billed per use. Ask again once that is settled below.');
    }
    const q = this.q as Query & Undeclared;
    if (!q.askSideQuestion) throw new Error('This version of the Claude Agent SDK cannot ask side questions.');
    const r = await q.askSideQuestion(question, { history: this.asides.slice(-10) });
    if (!r) throw new Error('Claude had no answer.');
    // Not from Claude but from Claude Code, about what went wrong.
    if (r.synthetic) {
      if (!this.busy && /not logged in|\/login|session expired|failed to authenticate/i.test(r.response)) this.stuck('expired');
      throw new Error(r.response.replace(/^\((.*)\)$/s, '$1'));
    }
    this.asides.push({ question, response: r.response });
    return r.response;
  }

  /** Switches model for the turns that follow; undefined goes back to the default. */
  async setModel(model: string | undefined): Promise<void> {
    if (!this.dead) await this.q.setModel(model);
  }

  async setMode(mode: string): Promise<void> {
    if (!this.dead) await this.q.setPermissionMode(mode as ClaudeMode).catch(() => undefined);
  }

  /** The plan's limits are read from Anthropic; one read serves every tab for this long. */
  private static quotaRead = 0;

  /** Reads how full the context is and what is left of the plan's limits. */
  private measure(): void {
    if (this.dead || this.closing) return;
    void this.q.getContextUsage({ detail: 'summary' }).then(
      (u) => {
        if (u.maxTokens > 0) this.cb.context({ tokens: u.totalTokens, max: u.maxTokens, pct: Math.max(0, Math.min(100, u.percentage)) });
      },
      () => undefined,
    );
    if (Date.now() - ClaudeSession.quotaRead < 20_000) return;
    ClaudeSession.quotaRead = Date.now();
    void this.q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }).then(
      (u) => {
        if (!u.rate_limits_available || !u.rate_limits) return this.cb.quota(null);
        const win = (w: { utilization: number | null; utilization_precise?: number | null; resets_at: string | null } | null | undefined) => {
          const used = w?.utilization_precise ?? w?.utilization;
          if (typeof used !== 'number') return undefined;
          const resets = w?.resets_at ? Date.parse(w.resets_at) : NaN;
          return { used: Math.max(0, Math.min(100, used)), ...(Number.isFinite(resets) ? { resets } : {}) };
        };
        this.cb.quota({ session: win(u.rate_limits.five_hour), week: win(u.rate_limits.seven_day), plan: u.subscription_type ?? undefined, at: Date.now() });
      },
      () => {
        ClaudeSession.quotaRead = 0;
      },
    );
  }

  get taskList(): ClaudeTask[] {
    const out: ClaudeTask[] = [];
    for (const t of this.tasks.values()) {
      if (this.removed.has(t.id)) continue;
      const paused = t.status === 'running' && t.kind === 'agent' && this.pausedBy(t.id) !== undefined;
      out.push(paused ? { ...t, paused: true, held: this.held.has(t.id) } : t);
    }
    return out;
  }

  /** The paused subagent that keeps this one waiting: itself, or the one that started it. */
  private pausedBy(id: string): string | undefined {
    let cur: string | undefined = id;
    for (let depth = 0; cur && depth < 20; depth++) {
      if (this.paused.has(cur)) return cur;
      cur = this.tasks.get(cur)?.parent;
    }
    return undefined;
  }

  /**
   * Runs before every tool call. One made by a paused subagent waits here until the subagent is resumed or stopped.
   * Claude Code has no pause of its own; this is the one point where a subagent can be kept waiting and go on unharmed.
   */
  private async gate(agent: string | undefined, signal: AbortSignal): Promise<void> {
    if (!agent || this.dead || signal.aborted || this.pausedBy(agent) === undefined) return;
    await new Promise<void>((resolve) => {
      this.held.set(agent, [...(this.held.get(agent) ?? []), resolve]);
      // The subagent was stopped, or the turn it works for was interrupted.
      signal.addEventListener(
        'abort',
        () => {
          const rest = (this.held.get(agent) ?? []).filter((go) => go !== resolve);
          if (rest.length) this.held.set(agent, rest);
          else if (this.held.delete(agent)) this.reportTasks();
          resolve();
        },
        { once: true },
      );
      this.reportTasks();
    });
  }

  /** Lets waiting subagents go on; all of them, or only those that nothing pauses any more. */
  private release(all = false): void {
    for (const [agent, waiting] of this.held) {
      if (!all && this.pausedBy(agent) !== undefined) continue;
      this.held.delete(agent);
      for (const go of waiting) go();
    }
  }

  /** Pauses or resumes a running subagent. A paused one finishes the step it is in, then waits. */
  pauseTask(id: string, paused: boolean): void {
    const t = this.tasks.get(id);
    if (this.dead || t?.status !== 'running') throw new Error('this subagent is no longer running');
    if (t.kind !== 'agent') throw new Error('only subagents can be paused');
    if (paused) this.paused.add(id);
    else this.paused.delete(id);
    this.reportTasks();
  }

  /** Stops one subagent or background command. */
  async stopTask(id: string): Promise<void> {
    if (this.dead) return;
    if (this.tasks.get(id)?.status !== 'running') throw new Error('this task is no longer running');
    await this.q.stopTask(id);
  }

  /** Takes a task off the list. One that still runs is stopped first. */
  async removeTask(id: string): Promise<void> {
    const t = this.tasks.get(id);
    if (!t) return;
    if (t.status === 'running' && !this.dead) {
      // Hidden from now on, and forgotten when Claude Code reports its end.
      this.removed.add(id);
      this.reportTasks();
      await this.q.stopTask(id).catch(() => undefined);
      return;
    }
    this.tasks.delete(id);
    this.reportTasks();
  }

  /** Stops waiting for a task the turn is blocked on; it keeps running in the background. */
  async backgroundTask(id: string): Promise<void> {
    const t = this.tasks.get(id);
    if (this.dead || !t || t.status !== 'running') throw new Error('this task is no longer running');
    if (t.background) return;
    if (!t.tool || !(await this.q.backgroundTasks(t.tool))) throw new Error('this task could not be moved to the background');
  }

  private patchTask(id: string, patch: Partial<ClaudeTask>): void {
    const cur = this.tasks.get(id);
    if (!cur) return;
    const next = { ...cur, ...patch };
    if (next.status !== 'running' && next.ended === undefined) next.ended = Date.now();
    // A command Claude waited for is over with its tool call; only subagents and background work stay listed.
    if (next.status !== 'running' && next.kind !== 'agent' && !next.background) this.tasks.delete(id);
    else this.tasks.set(id, next);
    this.reportTasks();
  }

  private reportTasks(): void {
    for (const id of this.paused) if (this.tasks.get(id)?.status !== 'running') this.paused.delete(id);
    for (const id of this.removed) {
      if (this.tasks.get(id)?.status === 'running') continue;
      this.removed.delete(id);
      this.tasks.delete(id);
    }
    this.release();
    const done = [...this.tasks.values()].filter((t) => t.status !== 'running');
    for (const t of done.slice(0, Math.max(0, done.length - KEEP_TASKS))) this.tasks.delete(t.id);
    this.cb.tasks(this.taskList);
  }

  /** Subagents, background commands and the like, as Claude Code reports them starting, moving on and ending. */
  private handleTask(m: Extract<SDKMessage, { type: 'system' }>): boolean {
    switch (m.subtype) {
      case 'task_started': {
        if (m.ambient || m.skip_transcript) return true;
        const old = this.tasks.get(m.task_id);
        // A command a subagent runs and waits for is one step of its work, not a task of its own.
        if (!old && m.parent_task_id && !m.is_backgrounded && taskKind(m.task_type) !== 'agent') return true;
        // Claude started a deleted one again: it is listed again.
        this.removed.delete(m.task_id);
        this.tasks.set(m.task_id, {
          id: m.task_id,
          kind: taskKind(m.task_type),
          agent: m.subagent_type ?? old?.agent,
          description: m.description || old?.description || '',
          status: 'running',
          background: !!m.is_backgrounded,
          tool: m.tool_use_id ?? old?.tool,
          parent: m.parent_task_id ?? old?.parent,
          started: old?.started ?? Date.now(),
          tokens: old?.tokens,
          toolUses: old?.toolUses,
          prompt: m.prompt?.slice(0, PROMPT_CHARS) || old?.prompt,
        });
        this.reportTasks();
        return true;
      }
      case 'task_progress':
        // Here the description is what the task is doing right now, not what it is for.
        this.patchTask(m.task_id, {
          tokens: m.usage.total_tokens,
          toolUses: m.usage.tool_uses,
          lastTool: m.last_tool_name ?? this.tasks.get(m.task_id)?.lastTool,
          ...(m.summary || m.description ? { summary: (m.summary || m.description).slice(0, 300) } : {}),
        });
        return true;
      case 'task_updated': {
        const p = m.patch;
        const status = p.status === 'completed' || p.status === 'failed' ? p.status : p.status === 'killed' ? 'stopped' : undefined;
        this.patchTask(m.task_id, {
          ...(status ? { status } : {}),
          ...(p.description ? { description: p.description } : {}),
          ...(p.is_backgrounded !== undefined ? { background: p.is_backgrounded } : {}),
          ...(p.error ? { summary: p.error.slice(0, 300) } : {}),
        });
        return true;
      }
      case 'task_notification':
        this.patchTask(m.task_id, {
          status: m.status,
          // For one that completed, the summary is a note to Claude about where the report went.
          summary: m.status === 'completed' ? undefined : m.summary?.slice(0, 300) || this.tasks.get(m.task_id)?.summary,
          ...(m.usage ? { tokens: m.usage.total_tokens, toolUses: m.usage.tool_uses } : {}),
        });
        // A subagent may have made or removed a worktree of its own.
        this.cb.worktree(null);
        return true;
      case 'background_tasks_changed': {
        // The full set of what runs in the background: add what is new, end what has left without a word.
        const live = new Set<string>();
        for (const t of m.tasks) {
          if (t.ambient) continue;
          live.add(t.task_id);
          const cur = this.tasks.get(t.task_id);
          if (cur?.status === 'running') {
            if (!cur.background) this.tasks.set(t.task_id, { ...cur, background: true });
          } else if (!cur) {
            this.tasks.set(t.task_id, {
              id: t.task_id,
              kind: taskKind(t.task_type),
              agent: t.subagent_type,
              description: t.description,
              status: 'running',
              background: true,
              parent: t.parent_task_id,
              started: Date.now(),
            });
          }
        }
        for (const t of this.tasks.values()) {
          if (t.status === 'running' && t.background && !live.has(t.id)) this.tasks.set(t.id, { ...t, status: 'stopped', ended: Date.now() });
        }
        this.reportTasks();
        return true;
      }
      default:
        return false;
    }
  }

  /** A turn Claude starts by itself still counts as working, so messages sent meanwhile wait for it. */
  private wake(): void {
    if (this.busy || this.dead || this.closing) return;
    this.busy = true;
    this.cb.woke();
  }

  /** Set when Claude Code reported that it is not signed in. */
  authFailed = false;

  close(): void {
    if (this.dead) return;
    this.closing = true;
    this.inbox.end();
    try {
      this.q.close();
    } catch {
      /* already gone */
    }
  }

  private turnOver(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.unanswered = undefined;
    this.asked = undefined;
    if (!this.busy) return;
    this.busy = false;
    this.cb.idle();
  }

  private async pump(): Promise<void> {
    let error: string | undefined;
    try {
      for await (const m of this.q) this.handle(m);
    } catch (err) {
      if (!this.closing) error = err instanceof Error ? err.message : String(err);
    }
    this.dead = true;
    clearTimeout(this.idleTimer);
    for (const [id, p] of this.pending) {
      p.resolve({ behavior: 'deny', message: 'The session ended.' });
      this.cb.permissionDone(id, 'expired');
    }
    this.pending.clear();
    this.busy = false;
    this.paused.clear();
    this.release(true);
    if (this.tasks.size) {
      // Nothing outlives the process.
      for (const t of this.tasks.values()) if (t.status === 'running') this.tasks.set(t.id, { ...t, status: 'stopped', ended: Date.now() });
      this.cb.tasks(this.taskList);
    }
    this.cb.closed(this.closing ? undefined : (error ?? 'the Claude process exited'));
  }

  private handle(m: SDKMessage): void {
    switch (m.type) {
      case 'system':
        if (this.handleTask(m)) break;
        if (m.subtype === 'init') {
          // Said at the start of every turn: a key that came up since the session began is no more allowed than before.
          const api = apiOf({ apiKeySource: m.apiKeySource });
          if (this.plan && api) {
            this.api = api;
            this.stuck('api');
            break;
          }
          this.cb.started({ sessionId: m.session_id, model: m.model });
          this.terminalOnly = new Set(m.terminal_slash_commands ?? []);
          this.measure();
          if (!this.askedCommands) {
            this.askedCommands = true;
            void this.q.supportedCommands().then((list) => this.reportCommands(list), () => undefined);
            void this.q.supportedModels().then(
              (list) => this.cb.models(list.map((x) => ({ value: x.value, name: x.displayName || x.value, description: x.description?.slice(0, 200) }))),
              () => undefined,
            );
          }
        } else if (m.subtype === 'commands_changed') this.reportCommands(m.commands);
        else if (m.subtype === 'local_command_output') {
          if (m.content.trim()) this.cb.event({ k: 'text', text: m.content });
        } else if (m.subtype === 'compact_boundary') {
          const c = m.compact_metadata as { pre_tokens?: number; post_tokens?: number };
          const k = (n: number) => `${Math.round(n / 1000)}k`;
          this.cb.event({
            k: 'note',
            text:
              'The conversation was compacted: earlier messages were replaced by a summary' +
              (c?.pre_tokens && c.post_tokens ? ` (${k(c.pre_tokens)} → ${k(c.post_tokens)} tokens).` : '.'),
          });
          this.measure();
        }
        break;
      case 'stream_event': {
        if (m.parent_tool_use_id) break;
        const ev = m.event;
        if (ev.type === 'message_start') this.wake();
        if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') this.cb.delta(ev.delta.text);
        break;
      }
      case 'assistant': {
        const parent = m.parent_tool_use_id ?? undefined;
        if (m.error === 'authentication_failed') this.authFailed = true;
        if (!parent) this.wake();
        if (!m.error && this.asked) this.asked.begun = true;
        for (const block of m.message.content) {
          if (block.type === 'text') {
            // With an error, the text is only Claude Code's own short notice; ours replaces it.
            if (block.text.trim() && !m.error) {
              if (!parent) this.unanswered = undefined;
              this.cb.event({ k: 'text', text: block.text, parent });
            }
          } else if (block.type === 'thinking') {
            if (block.thinking.trim()) this.cb.event({ k: 'thinking', text: block.thinking, parent });
          } else if (block.type === 'tool_use') {
            if (!parent && WORKTREE_TOOLS.has(block.name)) this.treeCalls.set(block.id, block.name);
            this.cb.event({ k: 'tool', id: block.id, name: block.name, input: trimInput(block.input), parent });
          }
        }
        // (What to do about a sign-in is asked when the turn is over.)
        if (m.error && m.error !== 'authentication_failed') this.cb.event({ k: 'error', text: describeError(m.error) });
        break;
      }
      case 'user': {
        if ('isReplay' in m && m.isReplay) {
          const sent = this.steered.get(m.uuid);
          if (!sent) break;
          this.steered.delete(m.uuid);
          // Taken up after the turn it was sent in: it starts one.
          this.wake();
          if (sent.text.trim()) this.unanswered = this.unanswered ? `${this.unanswered}\n\n${sent.text}` : sent.text;
          this.cb.taken(sent.ref);
          break;
        }
        const content = m.message.content;
        if (!Array.isArray(content)) break;
        for (const block of content) {
          if (block.type === 'tool_result') {
            this.cb.toolResult(block.tool_use_id, resultText(block.content), !!block.is_error);
            const moved = this.treeCalls.get(block.tool_use_id);
            if (moved) {
              this.treeCalls.delete(block.tool_use_id);
              const path = (m.tool_use_result as { worktreePath?: unknown } | undefined)?.worktreePath;
              if (block.is_error) continue;
              if (moved === 'ExitWorktree') this.cb.worktree(undefined);
              else this.cb.worktree(typeof path === 'string' && path ? path : null);
            }
          }
        }
        break;
      }
      case 'result':
        // A background task that ended can close a turn in which Claude said nothing.
        if (!this.busy && m.subtype === 'success' && !m.is_error) break;
        this.cb.event({
          k: 'result',
          ok: m.subtype === 'success' && !m.is_error,
          subtype: m.subtype,
          ms: m.duration_ms,
          cost: m.total_cost_usd,
          turns: m.num_turns,
          errors: m.subtype === 'success' ? undefined : m.errors,
        });
        if (this.authFailed) this.stuck('expired');
        this.turnOver();
        this.measure();
        if (this.renew && ![...this.tasks.values()].some((t) => t.status === 'running')) this.close();
        break;
      default:
        // Not in every SDK version's message types: /clear started a fresh conversation.
        if ((m as { type: string }).type === 'conversation_reset') {
          this.cb.event({ k: 'note', text: 'The conversation was cleared. Claude no longer remembers the messages above.' });
        }
        break;
    }
  }

  private reportCommands(list: SlashCommand[]): void {
    const seen = new Set<string>();
    const out: SlashCmd[] = [];
    for (const c of list) {
      if (!c.name || seen.has(c.name) || this.terminalOnly.has(c.name) || /\s/.test(c.name)) continue;
      seen.add(c.name);
      out.push({ name: c.name, description: (c.description ?? '').slice(0, 300), hint: c.argumentHint || undefined });
    }
    this.cb.commands(out);
  }
}

function describeError(code: string): string {
  switch (code) {
    case 'billing_error':
      return 'The Claude account has a billing problem.';
    case 'rate_limit':
      return 'The Claude account hit a usage limit. Try again later.';
    case 'overloaded':
      return 'Claude is overloaded right now. Try again in a moment.';
    default:
      return `Claude reported an error: ${code}`;
  }
}

/** Claude Code, through Anthropic's Agent SDK. */
export const claudeAgent: AgentKind = {
  id: 'claude',
  name: 'Claude',
  glyph: '✳',
  about: 'Ask Claude to work on the project',
  images: true,
  steers: true,
  reports: true,
  own: [
    { name: 'login', description: 'Sign in to Claude, in a shell tab' },
    { name: 'status', description: 'Account, billing, version and model of this session' },
    { name: 'btw', description: 'Ask something on the side, also while Claude works; it stays out of the conversation', hint: '<question>' },
  ],
  login: (shell) => {
    const path = findClaude() ?? bundledClaude();
    if (!path) throw new Error('Claude Code was not found on the server. Install it with: npm install -g @anthropic-ai/claude-code');
    return `${shell === 'powershell' ? `& '${path.replace(/'/g, "''")}'` : `'${path.replace(/'/g, `'\\''`)}'`} auth login --claudeai`;
  },
  models: true,
  commands: true,
  modes: [
    { id: 'default', label: 'Ask first', hint: 'Claude asks before it edits files or runs commands' },
    { id: 'acceptEdits', label: 'Accept edits', hint: 'File edits are applied without asking; commands still ask' },
    { id: 'plan', label: 'Plan only', hint: 'Claude investigates and proposes a plan without changing anything' },
    { id: 'auto', label: 'Auto', hint: 'A safety check approves routine actions by itself; Claude asks only when the check cannot decide' },
  ],
  start: (opts, cb) =>
    new ClaudeSession(opts.cwd, opts.resume, opts.mode as ClaudeMode, cb, {
      mcpServers: {
        [BROWSER_SERVER]: createSdkMcpServer(browserTools(opts.browser)),
        ...(opts.work ? { [WORK_SERVER]: createSdkMcpServer(workTools(opts.work)) } : {}),
        ...(opts.backend ? { [BACKEND_SERVER]: createSdkMcpServer(backendTools(opts.backend)) } : {}),
      },
      allow: new Set([...BACKEND_FREE, ...BROWSER_READ_ONLY, ...WORK_READ_ONLY, ...WORK_RECORD]),
      model: opts.model,
      env: opts.env,
      plan: opts.plan,
      owed: opts.work?.owed,
      planned: opts.work?.planned,
    }),
  async ask({ cwd, system, prompt, signal, plan }) {
    const once = async (model: string | undefined) => {
      const stop = new AbortController();
      signal.addEventListener('abort', () => stop.abort(), { once: true });
      const q = query({
        prompt,
        options: { cwd, model, env: plan ? planEnv(process.env) : undefined, abortController: stop, systemPrompt: system, tools: [], maxTurns: 1, persistSession: false, settingSources: [], pathToClaudeCodeExecutable: findClaude() },
      });
      let text = '';
      for await (const m of q) {
        if (plan && m.type === 'system' && m.subtype === 'init' && apiOf({ apiKeySource: m.apiKeySource })) {
          stop.abort();
          throw new Error('Claude is not signed in to your subscription now. Sign in with /login in a Claude tab.');
        }
        if (m.type !== 'result') continue;
        if (m.subtype !== 'success' || m.is_error) throw new Error('Claude did not answer.');
        text = m.result;
      }
      return text;
    };
    // A small job: the small model answers sooner and for less. Where the account has none, the default one does it.
    const small = process.env.LIGHTSHELL_SMALL_MODEL ?? 'haiku';
    if (!small.trim()) return once(undefined);
    try {
      return await once(small.trim());
    } catch (err) {
      if (signal.aborted) throw err;
      return once(undefined);
    }
  },
};
