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

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  query,
  type McpServerConfig,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeEventBody, ClaudeMode, ImageData, ModelChoice, SlashCmd } from './protocol.js';

/** The tool Claude uses to ask the user multiple-choice questions. */
const QUESTION_TOOL = 'AskUserQuestion';
const RESULT_CHARS = 20_000;
const INPUT_CHARS = 50_000;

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

export interface PermissionAsk {
  id: string;
  tool: string;
  input: unknown;
  title?: string;
  /** Whether "always allow" can be offered for this call. */
  always: boolean;
}

export interface ClaudeCallbacks {
  /** A new conversation entry. */
  event(body: ClaudeEventBody): void;
  /** A piece of the reply being written. */
  delta(text: string): void;
  toolResult(id: string, result: string, isError: boolean): void;
  permission(ask: PermissionAsk): void;
  permissionDone(id: string, decision: 'allow' | 'always' | 'deny' | 'expired', answers?: Record<string, string>): void;
  started(info: { sessionId: string; model: string }): void;
  /** The slash commands this session can run. */
  commands(list: SlashCmd[]): void;
  /** The models this session can be switched to. */
  models(list: ModelChoice[]): void;
  /** The current turn is over; the session is ready for the next message. */
  idle(): void;
  /** The process is gone. `error` is set when it did not end on request. */
  closed(error?: string): void;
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

export class ClaudeSession {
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

  constructor(
    cwd: string,
    resume: string | undefined,
    mode: ClaudeMode,
    private cb: ClaudeCallbacks,
    /** Extra tools for this session, and the names among them that need no approval. */
    extra: { mcpServers?: Record<string, McpServerConfig>; allow?: Set<string>; model?: string } = {},
  ) {
    this.q = query({
      prompt: this.inbox,
      options: {
        cwd,
        resume,
        permissionMode: mode,
        model: extra.model,
        includePartialMessages: true,
        pathToClaudeCodeExecutable: findClaude(),
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        mcpServers: extra.mcpServers,
        canUseTool: (tool, input, opts) =>
          new Promise<PermissionResult>((resolve) => {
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
    void this.pump();
  }

  get alive(): boolean {
    return !this.dead && !this.closing;
  }

  send(text: string, images: ImageData[] = []): void {
    if (this.dead) throw new Error('the Claude session has ended');
    if (this.busy) throw new Error('Claude is still working on the previous message');
    this.busy = true;
    this.inbox.push({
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
    } as SDKUserMessage);
  }

  async interrupt(): Promise<void> {
    if (this.dead || !this.busy) return;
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

  /** Switches model for the turns that follow; undefined goes back to the default. */
  async setModel(model: string | undefined): Promise<void> {
    if (!this.dead) await this.q.setModel(model);
  }

  async setMode(mode: ClaudeMode): Promise<void> {
    if (!this.dead) await this.q.setPermissionMode(mode).catch(() => undefined);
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
    this.cb.closed(this.closing ? undefined : (error ?? 'the Claude process exited'));
  }

  private handle(m: SDKMessage): void {
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          this.cb.started({ sessionId: m.session_id, model: m.model });
          this.terminalOnly = new Set(m.terminal_slash_commands ?? []);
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
        }
        break;
      case 'stream_event': {
        if (m.parent_tool_use_id) break;
        const ev = m.event;
        if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') this.cb.delta(ev.delta.text);
        break;
      }
      case 'assistant': {
        const parent = m.parent_tool_use_id ?? undefined;
        if (m.error === 'authentication_failed') this.authFailed = true;
        for (const block of m.message.content) {
          if (block.type === 'text') {
            // With an error, the text is only Claude Code's own short notice; ours replaces it.
            if (block.text.trim() && !m.error) this.cb.event({ k: 'text', text: block.text, parent });
          } else if (block.type === 'thinking') {
            if (block.thinking.trim()) this.cb.event({ k: 'thinking', text: block.thinking, parent });
          } else if (block.type === 'tool_use') {
            this.cb.event({ k: 'tool', id: block.id, name: block.name, input: trimInput(block.input), parent });
          }
        }
        if (m.error) this.cb.event({ k: 'error', text: describeError(m.error) });
        break;
      }
      case 'user': {
        const content = m.message.content;
        if (!Array.isArray(content)) break;
        for (const block of content) {
          if (block.type === 'tool_result') {
            this.cb.toolResult(block.tool_use_id, resultText(block.content), !!block.is_error);
          }
        }
        break;
      }
      case 'result':
        this.cb.event({
          k: 'result',
          ok: m.subtype === 'success' && !m.is_error,
          subtype: m.subtype,
          ms: m.duration_ms,
          cost: m.total_cost_usd,
          turns: m.num_turns,
          errors: m.subtype === 'success' ? undefined : m.errors,
        });
        this.turnOver();
        // A new process is needed to pick up a sign-in made after this one started.
        if (this.authFailed) this.close();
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
    case 'authentication_failed':
return [
        'Claude Code is not signed in on the computer that runs lightshell, so it could not answer.',
        '',
        'To fix it, open a terminal on that computer and do one of these:',
        '  1. Run "claude", type /login and finish signing in in the browser.',
        '     If the command is not found, install it first: npm install -g @anthropic-ai/claude-code',
        '  2. Or set ANTHROPIC_API_KEY, then restart lightshell from that terminal.',
        '',
        'Then send your message again. Signing in to the Claude desktop app does not count:',
        'Claude Code keeps its own sign-in.',
      ].join('\n');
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
