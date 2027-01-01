// Coding agents: what an agent tab talks to.
//
// lightshell does not know how any particular agent works. Each one is an AgentKind: a name,
// what it can do, and a `start` that opens a session for one tab. A session takes messages and
// reports what happens through AgentCallbacks, in lightshell's own terms (conversation entries,
// approval requests, the end of a turn), which the manager stores and sends to the browsers.
//
// To add an agent, write a module that exports an AgentKind (`export default` or `export const
// agent`) and either register it below, beside Claude, or name the module's file in
// LIGHTSHELL_AGENTS (several are separated like PATH entries). server/test/echo-agent.ts is a
// complete small one to start from. Only `send`, `interrupt` and `close` must be written;
// everything else is optional and the tab simply does not offer it.
//
// For history's sake an agent tab has the type "claude" and its messages are named claude…,
// whichever agent it runs; the tab's `agent` field says which.

import { delimiter, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BackendApi } from './backendtools.js';
import type { BrowserPage } from './browser.js';
import type { WorkApi } from './work.js';
import { claudeAgent } from './claude.js';
import { codexAgent } from './codex.js';
import type { AgentInfo, AgentMode, ClaudeContext, ClaudeEventBody, ClaudeQuota, ClaudeTask, ImageData, ModelChoice, SlashCmd, StatusSection } from './protocol.js';
import type { ShellKind } from './shell.js';

/** The agent of tabs that name none: every tab made before there was a choice. */
export const DEFAULT_AGENT = 'claude';

/** One entry of a tab's conversation, as an agent reports it. */
export type AgentEventBody = ClaudeEventBody;

/** The agent wants to use a tool and waits for the person's word. */
export interface PermissionAsk {
  id: string;
  tool: string;
  input: unknown;
  title?: string;
  /** Whether "always allow" can be offered for this call. */
  always: boolean;
}

/** What a session tells lightshell. A session calls the ones it has something to say with. */
export interface AgentCallbacks {
  /** A new conversation entry: the reply's text, a tool call, the result that ends a turn. */
  event(body: AgentEventBody): void;
  /** A piece of the reply being written, ahead of its `text` entry. */
  delta(text: string): void;
  /** What a tool call, reported earlier as a `tool` entry with this id, came back with. */
  toolResult(id: string, result: string, isError: boolean): void;
  permission(ask: PermissionAsk): void;
  permissionDone(id: string, decision: 'allow' | 'always' | 'deny' | 'expired', answers?: Record<string, string>): void;
  /** The session exists on the agent's side. `sessionId` is what `resume` is given after a restart. */
  started(info: { sessionId: string; model: string }): void;
  /** The slash commands this session can run. */
  commands(list: SlashCmd[]): void;
  /** The models this session can be switched to. */
  models(list: ModelChoice[]): void;
  /** The account is a subscription. Sessions started from now on get `plan`, until the user allows otherwise. */
  subscribed(): void;
  /**
   * The session cannot go on until the user has signed in, or allowed that it is billed per use; it
   * closes. `source`: what it would be billed to. `retry`: the message to send again after.
   */
  signIn(ask: { why: 'expired' | 'api'; source?: string; retry?: { text: string; images: ImageData[] } }): void;
  /** The current turn is over; the session is ready for the next message. */
  idle(): void;
  /** How full the context window is now. */
  context(c: ClaudeContext): void;
  /** What is used of the plan's limits; null when the account has none. */
  quota(q: ClaudeQuota | null): void;
  /** The agent started a turn by itself, for example to report what a background task found. */
  woke(): void;
  /** The agent has read a message it was handed during a turn (see `steer`); `ref` is the one given then. */
  taken(ref: number): void;
  /** The subagents and background commands changed. */
  tasks(list: ClaudeTask[]): void;
  /**
   * The agent moved its work into a worktree (its path) or back out of one (undefined).
   * null: where it works is unchanged, but the repository's worktrees may have changed.
   */
  worktree(path: string | undefined | null): void;
  /** The session is gone. `error` is set when it did not end on request. */
  closed(error?: string): void;
}

/** One tab's conversation with an agent. */
export interface AgentSession {
  /** In the middle of a turn. */
  readonly busy: boolean;
  /** False once the session has ended; the next message then starts a new one. */
  readonly alive: boolean;
  /** Set when the agent said it is not signed in. */
  readonly authFailed?: boolean;
  /** Starts a turn. Not called while `busy`; `images` only when the kind takes them. */
  send(text: string, images: ImageData[]): void;
  /**
   * Hands the agent a message during a turn, to read at its next step instead of after the turn.
   * `taken(ref)` follows once it has; if the turn ends first, the message starts the next turn
   * and `taken` follows then. False when it cannot be handed over now: it then waits for the turn to end.
   */
  steer?(ref: number, text: string, images: ImageData[]): boolean;
  /** Stops the turn under way. */
  interrupt(): Promise<void>;
  close(): void;

  /** Answers an approval request. False when it is no longer waiting. */
  decide?(id: string, decision: 'allow' | 'always' | 'deny'): boolean;
  /** Answers questions the agent put to the person, by question text. */
  answer?(id: string, answers: Record<string, string>): boolean;
  /** What the agent says of its account and setup, for /status. */
  status?(): Promise<StatusSection[]>;
  /** Answers a question beside the work, for /btw. Called during a turn too. */
  btw?(question: string): Promise<string>;
  /** Switches model for the turns that follow; undefined goes back to the default. */
  setModel?(model: string | undefined): Promise<void>;
  /** Switches to another of the kind's modes. */
  setMode?(mode: string): Promise<void>;
  /** Subagents and background commands. */
  readonly taskList?: ClaudeTask[];
  pauseTask?(id: string, paused: boolean): void;
  stopTask?(id: string): Promise<void>;
  removeTask?(id: string): Promise<void>;
  backgroundTask?(id: string): Promise<void>;
}

/** What a new session is given. */
export interface AgentStart {
  /** The folder to work in. */
  cwd: string;
  /** The `sessionId` an earlier session of this tab reported, to carry the conversation on. */
  resume?: string;
  /** One of the kind's modes; '' when it has none. */
  mode: string;
  /** The model the person picked, if any. */
  model?: string;
  /** To be paid for with the user's subscription and nothing else: when that fails, `signIn` is called. */
  plan?: boolean;
  /** More for the environment of what the agent runs, as the variables of the project's screen. */
  env?: Record<string, string>;
  /** The project's Browser tab, for an agent that can be given tools to drive it. */
  browser(): Promise<BrowserPage>;
  /** The project's work queue, when it has one, for an agent that can be given tools to read and add to it. */
  work?: WorkApi;
  /** The project's backend on XCiteDB, when it has one, for an agent that can be given tools to look at it. */
  backend?: BackendApi;
}

export interface AgentKind {
  /** Kept in every tab of this kind: lower-case letters, digits and dashes, never changed later. */
  id: string;
  /** As shown to people: "Claude". */
  name: string;
  /** One character for the tab bar. */
  glyph?: string;
  /** A few words for the new-tab menu. */
  about?: string;
  /** Pictures can be attached to a message. */
  images?: boolean;
  /** Its sessions read a message sent during a turn at their next step (`steer`). */
  steers?: boolean;
  /** Its sessions ask `work.owed` before a turn ends and have the agent do what it says, so lightshell need not ask afterwards. */
  reports?: boolean;
  /** Its sessions report models to pick from (the `models` callback), and slash commands (`commands`). */
  models?: boolean;
  commands?: boolean;
  /** Commands lightshell answers itself, of `login`, `status` and `btw`: those its sessions, or `login`, can do. */
  own?: SlashCmd[];
  /** The command that signs in to the agent, for a shell of this kind. */
  login?(shell: ShellKind): string;
  /** How much the agent may do without asking, for the person to choose from; the first is the default. */
  modes?: AgentMode[];
  /** Why the agent cannot be used on this machine (not installed), or undefined when it can. */
  unavailable?(): string | undefined;
  start(opts: AgentStart, cb: AgentCallbacks): AgentSession;
  /** One answer to one question, with no tools and no conversation; used for commit messages. */
  ask?(opts: { cwd: string; system: string; prompt: string; signal: AbortSignal; plan?: boolean }): Promise<string>;
}

const kinds = new Map<string, AgentKind>();

export function registerAgent(kind: AgentKind): void {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(kind.id)) throw new Error(`"${kind.id}" cannot be the id of an agent: use lower-case letters, digits and dashes`);
  if (kinds.has(kind.id)) throw new Error(`two agents are called "${kind.id}"`);
  kinds.set(kind.id, kind);
}

// The agents that come with lightshell. The first is the one a new tab gets when none is named.
registerAgent(claudeAgent);
registerAgent(codexAgent);

/** Every agent lightshell knows, the default first. */
export function agentKinds(): AgentKind[] {
  return [...kinds.values()];
}

export function agentKind(id: string | undefined): AgentKind | undefined {
  return kinds.get(id ?? DEFAULT_AGENT);
}

/** The first agent that can answer a single question, for the small jobs that are not conversations. */
export function askingAgent(): AgentKind | undefined {
  return agentKinds().find((k) => k.ask && !k.unavailable?.());
}

/** The agents as the browsers are told about them. */
export function agentInfos(): AgentInfo[] {
  return agentKinds().map((k) => ({
    id: k.id,
    name: k.name,
    glyph: k.glyph,
    about: k.about,
    images: !!k.images,
    steers: !!k.steers,
    models: !!k.models,
    commands: !!k.commands,
    modes: k.modes ?? [],
    unavailable: k.unavailable?.(),
  }));
}

/** Registers the agents of the modules named in LIGHTSHELL_AGENTS. */
export async function loadAgents(paths = process.env.LIGHTSHELL_AGENTS ?? ''): Promise<void> {
  for (const p of paths.split(delimiter)) {
    if (!p.trim()) continue;
    const file = resolve(p.trim());
    let mod: { default?: unknown; agent?: unknown };
    try {
      mod = (await import(pathToFileURL(file).href)) as typeof mod;
    } catch (err) {
      throw new Error(`the agent module ${file} could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
    }
    const kind = (mod.agent ?? mod.default) as AgentKind | undefined;
    if (!kind || typeof kind.id !== 'string' || typeof kind.name !== 'string' || typeof kind.start !== 'function') {
      throw new Error(`the agent module ${file} exports no agent: it needs "export default" (or "export const agent") with id, name and start`);
    }
    registerAgent(kind);
  }
}
