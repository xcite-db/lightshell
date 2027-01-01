// Ties storage and shell sessions together: projects, tabs, running commands.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs';
import { homedir, totalmem } from 'node:os';
import type { BrowserHost, BrowserPage, PageEvents, KeyInput, MouseInput } from './browser.js';
import { Displays, shellScreens, type Screen } from './display.js';
import { agentKind, agentKinds, DEFAULT_AGENT, type AgentKind, type AgentSession } from './agents.js';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { describeFile, fileOp, listDir, resolvePath, writeText, type FileOp } from './files.js';
import type {
  ArchivedProject,
  ClaudeEvent,
  ClaudeEventBody,
  ClaudeContext,
  ClaudeMode,
  ClaudeQuota,
  ClaudeTask,
  ClientMsg,
  DisplayInput,
  CommandRec,
  GhAsk,
  WorkAsk,
  WorkFilter,
  WorkItem,
  WorkRun,
  WorkPlan,
  WorkTest,
  GitAsk,
  CommandWithOutput,
  ImageData,
  ProjectMeta,
  ProjectView,
  ModelChoice,
  ServerMsg,
  SlashCmd,
  TabMeta,
  TabType,
  Worktree,
  XciteAsk,
  BackendAnswer,
  BackendAsk,
  BackendState,
} from './protocol.js';
import { checkAccess, docOf, folderOf, functionsOf, liveErrors, runsOf, stateOf, tryOut } from './backend.js';
import type { BackendApi } from './backendtools.js';
import { health, isSite, look, publish, publishedOf, publishRun, undo } from './publish.js';
import { applyToBox, compare, deploy, diff as cpDiff, goBack, hasBundle, part, putProfile, savePart, secrets, setSecret, take, versionDiff, versions } from './controlplane.js';
import { tryCopy, whyOf, wrongOf } from './xcitedebug.js';
import { callsOf, dropCall, forgetAnswers, keepCall, runCalls } from './xcitetests.js';
import { boxOf, dropBox } from './xcitebox.js';
import { changesOf } from './xciterules.js';
import { giveBox, giveLiveKey, hasKeys, xciteCode, xciteConnect, xciteResend, xciteSignIn, xciteSignOut, xciteSignUp, xciteState } from './xcitedb.js';
import { complete, type Completion } from './complete.js';
import {
  addWorktree,
  gitAddRemote,
  gitBranches,
  gitBranchWork,
  gitOverview,
  gitChangesText,
  gitDeleteBranch,
  gitDiscard,
  gitFiles,
  gitIsMerged,
  gitLastCommitTime,
  canon,
  gitRange,
  gitRel,
  gitTreeWithout,
  gitRangeDiff,
  gitSnapshot,
  gitHead,
  gitWorkDone,
  gitLog,
  gitShow,
  gitStash,
  gitStashPop,
  gitClone,
  gitCommit,
  gitDiff,
  gitFetch,
  gitFetchSoon,
  gitInit,
  gitMergeAbort,
  gitMergeFromMain,
  gitMergeToMain,
  gitNewBranch,
  gitPull,
  gitPush,
  GitRefusal,
  gitSummary,
  gitSwitch,
  listWorktrees,
  removeWorktree,
  repairWorktrees,
  type GitResult,
} from './git.js';
import { stepOf, Trail, type Step } from './where.js';
import { addPlan, addWork, listPlans, listWork, PLAN_DIR, readSettings, foundPolicy, matches, removePlan, removeWork, updatePlan, updateWork, WORK_DIR, workBrief, writeSettings, type WorkApi, type WorkPatch } from './work.js';
import { mirrorWork } from './mirror.js';
import { guessTest, TestRuns } from './worktest.js';
import { scanBrief, scanWork, takeDoc } from './workscan.js';
import { plannedWords } from './worktools.js';
import { holdAsk, parseReport, progressSum, reportAsk, runNote, START_AFTER, startAsk, tellAsk, toolLabel, TurnWatch } from './workwatch.js';
import {
  ghAccount,
  ghClone,
  ghIssue,
  ghIssueComment,
  ghIssueCreate,
  ghIssues,
  ghIssueState,
  ghPublish,
  ghPull,
  ghPullCheckout,
  ghPullComment,
  ghPullCreate,
  ghPullDiff,
  ghPullLog,
  ghPullMerge,
  ghPulls,
  ghPullView,
  ghRun,
  ghRunCancel,
  ghRunLog,
  ghRunRerun,
  ghRuns,
  ghWorkflowFile,
  ghWorkflowRun,
  ghWorkflows,
} from './github.js';
import { ttyMode, type TtyMode } from './tty.js';
import { commitMessage, turnsOf, withIssue, type Turn, type Why } from './suggest.js';
import { carryConversation } from './claude.js';
import { ShellSession, type ShellSpec } from './shell.js';
import type { Store } from './store.js';

/** About this much of one command's output is kept: past it the oldest goes, so a long session keeps its latest. */
const OUTPUT_CAP = 8 * 1024 * 1024;
/** The oldest output is dropped this much at a time, not chunk by chunk. */
const OUTPUT_SLACK = 1024 * 1024;
/** Output is written to storage in chunks of at most this size... */
const CHUNK_CHARS = 16 * 1024;
/** ...or after this long, whichever comes first. */
const CHUNK_MS = 100;
/** How much of one command's output is sent when a tab's history is loaded. */
const HISTORY_OUTPUT_CHARS = 200_000;
const HISTORY_PAGE = 50;
const EVENT_PAGE = 300;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_IMAGES = 8;
/** base64 characters; the API refuses larger images. */
const MAX_IMAGE_CHARS = 5 * 1024 * 1024;

interface Queued {
  id: number;
  text: string;
  images: ImageData[];
  /** The agent has it already and reads it at its next step; it is not ours to send again. */
  handed?: boolean;
  /** The user asked that it wait for the turn to end. */
  wait?: boolean;
  /** It is in the conversation already: the agent could not take it then, and gets it again. */
  said?: boolean;
}

interface Running {
  rec: CommandRec;
  chunk: number;
  pending: string;
  stored: number;
  timer: NodeJS.Timeout | undefined;
  /** A full-screen program has the screen; its drawing is passed on but not stored. */
  screen: boolean;
  /** The end of the last read, held back because it may be the start of a screen switch. */
  carry: string;
  /** A full-screen program has come and gone during this command. */
  hadScreen?: boolean;
  /** How the command reads its keyboard, as last told to the clients. `keys` stays until it ends. */
  mode: TtyMode;
  /** Looks at the terminal again, soon after output and now and then. */
  look?: NodeJS.Timeout;
  watch?: NodeJS.Timeout;
}

/** What a terminal opened in the middle of a command is given of the output so far. */
const REPLAY_CHARS = 200_000;

/** Minutes from an environment variable; 0 switches the thing off. */
function minutes(name: string, fallback: number): number {
  const n = Number(process.env[name] ?? '');
  return (process.env[name]?.trim() && Number.isFinite(n) && n >= 0 ? n : fallback) * 60_000;
}
/** The memory this server can count on: the machine's, or less where a container sets a limit. */
const TOTAL_MEMORY = (() => {
  const limit = process.constrainedMemory?.() ?? 0;
  return limit > 0 && limit < totalmem() ? limit : totalmem();
})();
const GB = 1024 ** 3;
/** How long idle things are kept depends on how much room the machine has. */
const ROOM = TOTAL_MEMORY >= 16 * GB ? 'large' : TOTAL_MEMORY >= 8 * GB ? 'medium' : 'small';
/**
 * An agent's process is let go after this long with nothing to do; the next message starts one
 * again that carries the conversation on. Each holds a hundred megabytes or two while it lives.
 */
const AGENT_IDLE_MS = minutes('LIGHTSHELL_AGENT_IDLE', { large: 30, medium: 15, small: 8 }[ROOM]);
/** A Browser tab's page is closed after this long with nobody looking and no agent using it; the browser goes with the last one. */
const BROWSER_IDLE_MS = minutes('LIGHTSHELL_BROWSER_IDLE', { large: 15, medium: 10, small: 5 }[ROOM]);
/**
 * With less memory than this left to be had, idle things are let go after a minute instead.
 * In megabytes in LIGHTSHELL_LOW_MEMORY; 0 switches it off.
 */
const LOW_MEMORY = (() => {
  const n = Number(process.env.LIGHTSHELL_LOW_MEMORY ?? '');
  return process.env.LIGHTSHELL_LOW_MEMORY?.trim() && Number.isFinite(n) && n >= 0 ? n * 1024 * 1024 : Math.min(1.5 * GB, TOTAL_MEMORY * 0.15);
})();
const PRESSED_IDLE_MS = 60_000;

/** Memory that can be had without swapping, where the system gives a figure that means that. */
function memoryLeft(): number | undefined {
  // On macOS the figure is what is free, which is little on a machine that is doing fine.
  if (process.platform === 'darwin') return undefined;
  try {
    const n = process.availableMemory?.();
    return typeof n === 'number' && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** Settled tool calls a running session keeps at hand; storage has them all. */
const KEEP_TOOLS = 100;

/** Windows repaints the normal screen when a full-screen program leaves, which shows the hidden line that started the command. */
const START_ECHO = / ?__ls_c=\$\(<"\$__LS_CMDFILE"\); __ls_st; eval "\$__ls_c"|^\s*\. __ls_run\s*$/gm;

/** How programs take over and give back the whole screen. */
const SCREEN_SWITCH = /\x1b\[\?(?:1049|1047|47)([hl])/g;
const PARTIAL_SWITCH = /\x1b(?:\[(?:\?[0-9]{0,4})?)?$/;

/** One connected client, for messages that go only to whoever is looking at something. */
export interface Viewer {
  send(msg: ServerMsg): void;
  /** Bytes waiting to be sent to this client. */
  backlog(): number;
}

/** An agent's slash commands, with those lightshell answers itself. */
const withOwn = (agent: string, list: SlashCmd[]): SlashCmd[] => {
  const own = agentKind(agent)?.own ?? [];
  return [...list.filter((c) => !own.some((o) => o.name === c.name)), ...own];
};

const newId = () => randomBytes(5).toString('hex');

/** A turn with this many tool calls is work, whether or not it has changed a file. */
const LONG_TURN_CALLS = 12;
/** A turn that a restart cut off is taken up again by itself when the server is back within this long. */
const CARRY_ON_WITHIN_MS = 15 * 60_000;
const CARRY_ON =
  '(From lightshell, not typed by the user.) The lightshell server was restarted while you were working, which cut your turn off. ' +
  'A command, background task or subagent that was running at that moment was stopped and may have to be started again. Carry on from where you were.';
/** For one the user takes up again, which may be days after. */
const CARRY_ON_LATER =
  '(From lightshell, not typed by the user.) The lightshell server stopped while you were working, which cut your turn off, and the user now asks you to carry on. ' +
  'It may have been a while: files may have changed since, so look at how things stand first. ' +
  'A command, background task or subagent that was running at that moment was stopped and may have to be started again.';
/**
 * An agent whose program dies in the middle of a turn counts as working for this much longer: when
 * the computer shuts down, the agents may be ended before the server is told to stop.
 */
const LINGER_MS = 10_000;
const key = (proj: string, tab: string) => `${proj}#${tab}`;

/** The name a Tasks tab starts with; a project mostly has one, which needs no number. */
const tasksTitle = (n: number): string => (n > 1 ? `tasks ${n}` : 'tasks');

/** The checkout a file or folder is in: the innermost, as worktrees may be kept inside the main one. */
function checkoutOf(trees: Worktree[], path: string): string | undefined {
  return trees.filter((w) => gitRel(w.path, path) !== undefined || canon(w.path) === canon(path)).sort((a, b) => b.path.length - a.path.length)[0]?.path;
}

/** Takes a step of an agent whose tab was opened in `cwd` along its trail; answers the checkout it works in when that is clear. */
function stepAlong(trail: Trail, trees: Worktree[], cwd: string, step: Step): string | undefined {
  const home = checkoutOf(trees, cwd);
  const been = new Set<string>();
  for (const p of step.paths) {
    const at = checkoutOf(trees, p.dir);
    // A folder named in short may as well be in the checkout the agent has been moved to.
    if (at && (p.sure || at !== home)) been.add(at);
  }
  let where: string | undefined;
  for (const at of been) where = trail.step(at, step.wrote) ?? where;
  return where;
}

export class Manager {
  private sessions = new Map<string, ShellSession>();
  private running = new Map<string, Running>();
  /** Tab records as last written; storage commits lag a few milliseconds behind. */
  private tabCache = new Map<string, TabMeta>();
  /** Agent tabs: the session each one talks to, while there is one. */
  private agents = new Map<string, AgentSession>();
  /** Claude tabs: text of the reply being written, per tab. */
  private live = new Map<string, string>();
  /** Claude tabs: stored tool events of the running session, by tool-call id. */
  private tools = new Map<string, Map<string, ClaudeEvent>>();
  /** Claude tabs: messages sent while a turn was running, delivered when it ends. */
  private queue = new Map<string, Queued[]>();
  private queueId = 0;
  /**
   * Set while a restart waits for the agents to finish: no new turn is started, and what is sent
   * waits for the server that comes next. A function is what to do once all of them are idle.
   */
  private held: (() => void) | true | undefined;
  /** Agent tabs in the middle of a turn, kept in the store so that a server that stops can say which were cut off. */
  private working = new Set<string>();
  /** Those that broke off a moment ago and are still in `working`; see LINGER_MS. */
  private lingering = new Map<string, NodeJS.Timeout>();
  /** Agent tabs whose turn a stop of the server cut off, and when; kept until each is taken up again or dismissed. */
  private cut = new Map<string, number>();
  /** Of those, the ones to take up without being asked. */
  private cutJustNow = new Set<string>();
  /** Tabs in the turn that takes the work up again, with what `cut` said: should it fail, they go back there. */
  private resuming = new Map<string, number>();
  /** Tabs whose turn the user stopped. */
  private halted = new Set<string>();
  /** Claude tabs: slash commands each tab's session reported, and the latest list from any tab. */
  private commands = new Map<string, SlashCmd[]>();
  /** By agent, as last reported and kept across restarts: commands, models, and what is used of the plan's limits. */
  private lastCommands = new Map<string, SlashCmd[]>();
  private models = new Map<string, ModelChoice[]>();
  private quota = new Map<string, ClaudeQuota>();
  /** Claude tabs: how full each session's context was when last measured. */
  private contexts = new Map<string, ClaudeContext>();
  /** The projects' screens, and the clients each is being shown to. */
  private displays = new Displays();
  private watchers = new Map<string, Set<Viewer>>();
  /** Browser tabs: the clients each page is being streamed to. */
  private viewers = new Map<string, Set<Viewer>>();
  private stopping = false;
  /** When each agent session last did something, and each Browser tab's page was last used. */
  private agentUsed = new Map<string, number>();
  private pageUsed = new Map<string, number>();
  private sweeper: NodeJS.Timeout | undefined;

  constructor(
    private store: Store,
    private shell: ShellSpec,
    private broadcast: (msg: ServerMsg) => void,
    private browser: BrowserHost,
  ) {
    for (const { id } of agentKinds()) {
      this.lastCommands.set(id, withOwn(id, store.getMeta<SlashCmd[]>(`${id}Commands`) ?? []));
      this.models.set(id, store.getMeta<ModelChoice[]>(`${id}Models`) ?? []);
      const quota = store.getMeta<ClaudeQuota>(`${id}Quota`);
      if (quota) this.quota.set(id, quota);
    }
    // From before this was kept: only a subscription has limits to show.
    if (this.quota.has(DEFAULT_AGENT) && store.getMeta('claudePlan') === undefined) void store.putMeta('claudePlan', true);
    this.recover();
    this.findCut();
    this.renameWorkTabs();
    // After the browsers have had a moment to connect: they are told what happens as it does.
    setTimeout(() => this.carryOn(), 1500).unref();
    const shortest = Math.min(AGENT_IDLE_MS || Infinity, BROWSER_IDLE_MS || Infinity);
    if (Number.isFinite(shortest)) {
      this.sweeper = setInterval(() => this.sweep(), Math.max(1000, Math.min(LOW_MEMORY ? PRESSED_IDLE_MS / 2 : 60_000, shortest / 2)));
      this.sweeper.unref();
    }
  }

  /** Tasks tabs were called Work before: one that still has the name it was given then gets the new one. */
  private renameWorkTabs(): void {
    for (const p of this.openProjects())
      for (const t of this.store.listTabs(p.id)) {
        const n = t.type === 'work' && /^work (\d+)$/.exec(t.title)?.[1];
        if (n) void this.saveTab({ ...t, title: tasksTitle(Number(n)) });
      }
  }

  /** Commands left open by a crash or reboot are closed as interrupted. */
  private recover(): void {
    for (const p of this.openProjects()) {
      for (const t of this.store.listTabs(p.id)) {
        const last = this.store.getCommand(p.id, t.id, t.nextSeq - 1);
        if (last && last.end === undefined) {
          void this.store.putCommand(p.id, t.id, {
            ...last,
            end: Date.now(),
            exit: null,
            interrupted: true,
          });
        }
      }
    }
  }

  /** Adds the turns that the server before this one cut off to those still waiting to be taken up again. */
  private findCut(): void {
    const working = this.store.getMeta<string[]>('working') ?? [];
    const stopped = this.store.getMeta<number>('stopped') ?? 0;
    const soon = Date.now() - stopped < CARRY_ON_WITHIN_MS;
    for (const [k, at] of Object.entries(this.store.getMeta<Record<string, number>>('cut') ?? {})) {
      const [proj, tab] = k.split('#');
      if (this.store.getTab(proj, tab)) this.cut.set(k, at);
    }
    for (const k of working) {
      const [proj, tab] = k.split('#');
      const t = this.store.getTab(proj, tab);
      // Without a session there is no conversation to carry on.
      if (t?.type !== 'claude' || !t.sessionId) continue;
      // After a crash, the last thing that happened in the tab says when.
      this.cut.set(k, stopped || (this.store.listEvents(proj, tab, Infinity, 1)[0]?.ts ?? Date.now()));
      if (soon) this.cutJustNow.add(k);
      else this.addEvent(proj, tab, { k: 'note', text: `The server stopped while ${this.kindOf(t).name} was working, which cut its turn off. Resume it from the list at the top, or send a message for it to carry on.` });
    }
    this.keepCut();
    void this.store.putMeta('working', []);
    void this.store.putMeta('stopped', 0);
  }

  private keepCut(): void {
    void this.store.putMeta('cut', Object.fromEntries(this.cut));
  }

  /**
   * What a server that stopped left for this one: messages that were waiting, which are sent now,
   * and turns it cut off, which are taken up again when it stopped on purpose and not long ago.
   * The others wait in `cut` for the user.
   */
  private carryOn(): void {
    if (this.stopping) return;
    for (const p of this.openProjects()) {
      for (const t of this.store.listTabs(p.id)) {
        if (t.type !== 'claude') continue;
        const k = key(p.id, t.id);
        const waiting = this.store.getMeta<Queued[]>(`queue ${k}`) ?? [];
        if (waiting.length) {
          this.queue.set(k, waiting.map((m) => ({ ...m, id: ++this.queueId, handed: undefined })));
          this.announceQueue(p.id, t.id);
        }
        try {
          // (Not when the user has sent something, or dismissed it, in the moment since the start.)
          if (this.cutJustNow.has(k) && this.cut.has(k)) {
            const who = this.kindOf(t).name;
            this.addEvent(p.id, t.id, { k: 'note', text: `lightshell was restarted while ${who} was working. ${who} was asked to carry on.` });
            this.takeUp(p.id, t.id, CARRY_ON);
          }
        } catch (err) {
          this.addEvent(p.id, t.id, { k: 'error', text: `The turn that the restart cut off could not be taken up again: ${err instanceof Error ? err.message : String(err)}` });
        }
        if (waiting.length) this.drain(p.id, t.id);
      }
    }
    this.cutJustNow.clear();
  }

  /** Has an agent carry on with the turn that was cut off. */
  private takeUp(proj: string, tab: string, text: string): void {
    const k = key(proj, tab);
    const at = this.cut.get(k);
    const a = this.agent(proj, tab);
    if (at !== undefined) this.resuming.set(k, at);
    this.deliver(proj, tab, a, text, []);
  }

  /** Takes up the turns that were cut off in these tabs, or forgets that they were. */
  resumeCut(tabs: { proj: string; tab: string }[], dismiss: boolean): void {
    if (!Array.isArray(tabs)) throw new Error('tabs must be a list');
    if (!dismiss && this.held) throw new Error('lightshell is about to restart. Resume them when it is back.');
    const failed: string[] = [];
    for (const { proj, tab } of tabs) {
      const k = key(String(proj), String(tab));
      // Another browser, or a message sent to it, was first.
      if (!this.cut.has(k)) continue;
      if (dismiss) {
        this.cut.delete(k);
        continue;
      }
      try {
        this.takeUp(proj, tab, CARRY_ON_LATER);
      } catch (err) {
        failed.push(`“${this.store.getTab(proj, tab)?.title ?? tab}” could not be resumed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.keepCut();
    this.announce();
    if (failed.length) throw new Error(failed.join('\n'));
  }

  /** An agent's turn ended; `broke`: not by getting to its end. */
  private turnEnded(k: string, broke: boolean): void {
    const at = this.resuming.get(k);
    this.resuming.delete(k);
    broke &&= !this.halted.has(k);
    if (at !== undefined && broke && !this.stopping) {
      this.cut.set(k, at);
      this.keepCut();
    }
    this.mark(k, false, broke);
  }

  /** Notes in the store whether an agent tab is in the middle of a turn. With `linger`, that it no longer is is noted a little later. */
  private mark(k: string, on: boolean, linger = false): void {
    if (this.stopping) return;
    if (on || !linger) {
      clearTimeout(this.lingering.get(k));
      this.lingering.delete(k);
    }
    if (on) {
      this.halted.delete(k);
      if (this.cut.delete(k)) this.keepCut();
    }
    if (this.working.has(k) === on) return;
    if (linger && !on) {
      if (!this.lingering.has(k)) this.lingering.set(k, setTimeout(() => this.mark(k, false), LINGER_MS).unref());
      return;
    }
    if (on) this.working.add(k);
    else this.working.delete(k);
    void this.store.putMeta('working', [...this.working]);
  }

  /** Whether any agent is in the middle of a turn. */
  agentsBusy(): boolean {
    return [...this.agents.values()].some((a) => a.alive && a.busy);
  }

  /** Starts no more turns, and calls `then` once every agent has finished the one it is in. */
  hold(then?: () => void): void {
    this.held = then ?? true;
    this.heldCheck();
  }

  /** Ends `hold`: the restart was called off or failed. Messages that waited are sent. */
  release(): void {
    if (!this.held) return;
    this.held = undefined;
    for (const k of this.queue.keys()) {
      const [proj, tab] = k.split('#');
      this.drain(proj, tab);
    }
  }

  private heldCheck(): void {
    if (typeof this.held !== 'function' || this.agentsBusy()) return;
    const then = this.held;
    this.held = true;
    then();
  }

  /** What an agent waits for the user to allow or answer, in a few words. */
  private asksOf(k: string): string | undefined {
    const s = this.signins.get(k);
    if (s && s.why !== 'asked') return s.why === 'api' ? 'It would be billed per use now, and waits for your word' : 'It needs you to sign in again';
    if (!this.agents.get(k)?.alive) return undefined;
    for (const e of this.tools.get(k)?.values() ?? []) {
      if (e.k !== 'tool' || e.perm !== 'pending') continue;
      const input = (e.input && typeof e.input === 'object' ? e.input : {}) as { questions?: { question?: unknown }[] };
      const question = Array.isArray(input.questions) ? input.questions[0]?.question : undefined;
      const text = typeof question === 'string' ? question : e.name === 'ExitPlanMode' ? 'It has a plan for you to approve' : (e.permTitle ?? `It asks to use ${toolLabel(e.name, e.input)}`);
      return text.replace(/\s+/g, ' ').trim().slice(0, 200);
    }
    return undefined;
  }

  /** The projects that are not archived. */
  private openProjects(): ProjectMeta[] {
    return this.store.listProjects().filter((p) => !p.archived);
  }

  /** The archived projects, the last one put away first. */
  archivedView(): ArchivedProject[] {
    return this.store
      .listProjects()
      .flatMap((p) => (p.archived ? [{ id: p.id, name: p.name, root: p.root, archived: p.archived, tabs: this.store.listTabs(p.id).length }] : []))
      .sort((a, b) => b.archived - a.archived);
  }

  projectsView(): ProjectView[] {
    return this.openProjects()
      .sort((a, b) => a.created - b.created)
      .map((p) => {
        const tabs = new Map(
          this.store.listTabs(p.id).map((t) => [t.id, this.tabCache.get(key(p.id, t.id)) ?? t]),
        );
        const ordered: TabMeta[] = [];
        for (const id of p.tabOrder) {
          const t = tabs.get(id);
          if (t) {
            ordered.push(t);
            tabs.delete(id);
          }
        }
        ordered.push(...tabs.values());
        return {
          ...p,
          tabs: ordered.map((t) => {
            const k = key(p.id, t.id);
            const bg = t.type === 'claude' ? this.agents.get(k)?.taskList?.filter((x) => x.status === 'running' && x.background).length : 0;
            const asks = t.type === 'claude' ? this.asksOf(k) : undefined;
            const cut = this.cut.get(k);
            return { ...t, busy: this.isBusy(k), ...(bg ? { bg } : {}), ...(asks ? { asks } : {}), ...(cut !== undefined ? { cut } : {}) };
          }),
        };
      });
  }

  private announce(): void {
    this.broadcast({ type: 'projects', projects: this.projectsView(), archived: this.archivedView() });
  }

  /**
   * Makes a project in a folder: one that exists, a new one (optionally a git repository, optionally
   * on GitHub too), or a clone of a repository. Returns the project's id, and what could not be done
   * of the optional parts.
   */
  async createProject(name: string, root?: string, how: Partial<Pick<Extract<ClientMsg, { type: 'createProject' }>, 'make' | 'git' | 'github' | 'owner' | 'repo'>> = {}): Promise<{ proj: string; warning?: string }> {
    name = name.trim();
    if (!name) throw new Error('project name is empty');
    let dir = resolve(root?.trim() || homedir());
    let warning: string | undefined;
    if (how.make === 'clone') {
      const repo = String(how.repo ?? '').trim();
      const folder = /([^/:\\]+?)(\.git)?\/?$/.exec(repo)?.[1];
      if (!repo || !folder || folder.startsWith('.') || repo.startsWith('-') || /\s/.test(repo)) throw new Error('Name the repository to clone, as owner/name or as its address.');
      if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`not a directory on the server: ${dir}`);
      dir = join(dir, folder);
      if (existsSync(dir)) throw new Error(`${dir} already exists.`);
      // owner/name is a repository on GitHub; gh knows whether to reach it over SSH or HTTPS.
      if (/^[\w.-]+\/[\w.-]+$/.test(repo) && (await ghAccount(dirname(dir))).login) await ghClone(repo, dir, dirname(dir));
      else await gitClone(/^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}.git` : repo, dir);
    } else if (how.make === 'folder') {
      if (!root?.trim()) throw new Error('Say where the new folder goes.');
      if (existsSync(dir) && (!statSync(dir).isDirectory() || readdirSync(dir).length)) throw new Error(`${dir} already exists and is not empty.`);
      if (!existsSync(dirname(dir)) && how.github) throw new Error(`not a directory on the server: ${dirname(dir)}`);
      mkdirSync(dir, { recursive: true });
      if (how.git || how.github) {
        try {
          await gitInit(dir);
          if (how.github) await ghPublish(dir, how.owner ? `${String(how.owner).trim()}/${basename(dir)}` : basename(dir), how.github !== 'public', false);
        } catch (err) {
          // The folder is there and worth keeping; the rest can be done again from a Changes tab.
          warning = `The folder was made, but ${how.github && existsSync(join(dir, '.git')) ? 'not the repository on GitHub' : 'no git repository was started'}: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
    } else if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      throw new Error(`not a directory on the server: ${dir}`);
    }
    const p: ProjectMeta = { id: newId(), name, root: dir, tabOrder: [], created: Date.now() };
    await this.store.putProject(p);
    // What there is to do comes first; a shell or an agent is opened from there.
    await this.createTab(p.id, undefined, 'work');
    return { proj: p.id, warning };
  }

  async renameProject(proj: string, name: string): Promise<void> {
    const p = this.project(proj);
    name = name.trim();
    if (!name) throw new Error('project name is empty');
    await this.store.putProject({ ...p, name });
    this.announce();
  }

  /**
   * Gives a project another folder. With `rename` the project's folder is itself renamed or moved there on
   * disk; without, the project is pointed at a folder that is already there (one moved by other means).
   * Tabs keep their place inside the folder. Says what could not be carried over.
   */
  async moveProject(proj: string, to: string, rename: boolean): Promise<{ root: string; warning?: string }> {
    const p = this.project(proj);
    const from = p.root;
    if (!to?.trim()) throw new Error('Say which folder.');
    const dest = resolve(to.trim());
    if (dest === from) throw new Error('That is the folder the project has now.');
    // Where a folder is below the project's, '' for the project's own; undefined when it is not in it. Not by
    // comparing text: on Windows git and the system can name the same folder differently.
    const below = (dir: string): string | undefined => {
      const rel = relative(canon(from), canon(dir));
      return rel.startsWith('..') || isAbsolute(rel) ? undefined : rel;
    };
    const inside = (dir: string | undefined) => !!dir && below(dir) !== undefined;
    const moved = (dir: string) => join(dest, below(dir) ?? '');
    const tabs = this.store.listTabs(proj).map((t) => this.tabCache.get(key(proj, t.id)) ?? t);
    if (rename) {
      if (!existsSync(from) || !statSync(from).isDirectory()) throw new Error(`${from} is not there to rename. To point the project at where it is now, do not ask for the folder to be renamed.`);
      if (existsSync(dest)) throw new Error(`${dest} already exists.`);
      if (dest.startsWith(from + sep)) throw new Error('A folder cannot be moved into itself.');
      if (!existsSync(dirname(dest)) || !statSync(dirname(dest)).isDirectory()) throw new Error(`not a directory on the server: ${dirname(dest)}`);
      // Another project in this folder, or inside it, would be left pointing at nothing.
      const other = this.store.listProjects().find((x) => x.id !== p.id && inside(x.root));
      if (other) throw new Error(`The project “${other.name}” is in that folder too (${other.root}). ${other.archived ? 'It is archived: restore it to move it, or delete it.' : 'Move or delete it first.'}`);
    } else if (!existsSync(dest) || !statSync(dest).isDirectory()) throw new Error(`not a directory on the server: ${dest}`);
    const busy = tabs.find((t) => this.isBusy(key(proj, t.id)));
    if (busy) throw new Error(`“${busy.title}” is working. Stop it first, or wait for it.`);

    // Worktrees inside the folder move with it; git knows them by full path and has to be told.
    const trees = rename ? await listWorktrees(from).then((l) => l.filter((w) => !w.main && inside(w.path)).map((w) => moved(w.path)), () => []) : [];
    // A shell or a Claude session that stands in the folder would be left in one that is gone (and on Windows keeps it from being renamed).
    for (const t of tabs) {
      const k = key(proj, t.id);
      const s = this.sessions.get(k);
      if (s) {
        s.removeAllListeners();
        s.kill();
        this.sessions.delete(k);
      }
      this.agents.get(k)?.close();
    }
    const notes: string[] = [];
    if (rename) {
      if (tabs.length) await new Promise((r) => setTimeout(r, 300));
      try {
        renameSync(from, dest);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        throw new Error(
          code === 'EXDEV'
            ? `${dest} is on another disk, and a folder is not copied across disks from here. Move it yourself (mv, or your file manager), then point the project at it without renaming.`
            : `Could not rename the folder: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (existsSync(join(dest, '.git'))) await repairWorktrees(dest, trees).catch((err: Error) => notes.push(`git could not mend its worktrees (${err.message.split('\n')[0]}); run “git worktree repair” in the folder.`));
    }
    await this.store.putProject({ ...p, root: dest });
    let lost = 0;
    for (const t of tabs) {
      const cur = this.tab(proj, t.id);
      // A tab that was somewhere in the folder is at the same place in the new one, when there is such a place.
      const at = (dir: string) => (existsSync(moved(dir)) ? moved(dir) : dest);
      const cwd = inside(cur.cwd) ? at(cur.cwd) : cur.cwd;
      let sessionId = cur.sessionId;
      if (sessionId && cwd !== cur.cwd && cur.type === 'claude') {
        // Claude Code resumes a conversation only from the folder it was held in.
        if (!(cur.agent === undefined || cur.agent === DEFAULT_AGENT) || !carryConversation(sessionId, cur.cwd, cwd)) {
          sessionId = undefined;
          lost++;
        }
      }
      await this.saveTab({
        ...cur,
        cwd,
        tree: inside(cur.tree) ? (existsSync(moved(cur.tree!)) ? moved(cur.tree!) : undefined) : cur.tree,
        file: inside(cur.file) ? (existsSync(moved(cur.file!)) ? moved(cur.file!) : undefined) : cur.file,
        sessionId,
      });
      if (cwd !== cur.cwd) this.broadcast({ type: 'tabCwd', proj, tab: t.id, cwd });
    }
    if (lost) notes.push(`${lost === 1 ? 'One Claude conversation' : `${lost} Claude conversations`} could not be carried to the new folder: what was said stays on screen, and the next message starts afresh.`);
    this.announce();
    this.worktreesChanged(proj);
    return { root: dest, warning: notes.join(' ') || undefined };
  }

  async deleteProject(proj: string): Promise<void> {
    // An archived one can be deleted too.
    if (!this.store.getProject(proj)) throw new Error('no such project');
    this.unload(proj);
    await this.store.deleteProject(proj);
    this.announce();
  }

  /** Puts a project away: what the store has of it stays, and everything else is let go. */
  async archiveProject(proj: string): Promise<void> {
    const p = this.project(proj);
    const tabs = this.store.listTabs(proj);
    // An agent is not cut off in the middle of its work, nor a message left that would be sent on the day it is restored.
    const busy = tabs.find((t) => this.agents.get(key(proj, t.id))?.busy || this.queue.get(key(proj, t.id))?.length);
    if (busy) throw new Error(`“${busy.title}” is working. Stop it first, or wait for it, to archive “${p.name}”.`);
    for (const t of tabs) this.finish(proj, t.id, { exit: null, cwd: t.cwd }, true);
    // Once this is written so is all that came before it, and the tabs can be forgotten.
    await this.store.putProject({ ...p, archived: Date.now() });
    this.unload(proj);
    this.announce();
  }

  /** Brings an archived project back. Its tabs start what they need when they are looked at, as after a restart. */
  async restoreProject(proj: string): Promise<void> {
    const p = this.store.getProject(proj);
    if (!p) throw new Error('no such project');
    if (!p.archived) return;
    await this.store.putProject({ ...p, archived: undefined });
    this.announce();
  }

  /** Ends all that runs for a project and forgets what is held of it in memory. */
  private unload(proj: string): void {
    const tabs = this.store.listTabs(proj);
    const dirs = new Set([this.store.getProject(proj)?.root, ...tabs.map((t) => t.tree ?? t.cwd)]);
    // (Two projects can be in one folder: the tests there may be the other's.)
    for (const p of this.openProjects()) if (p.id !== proj) dirs.delete(p.root);
    for (const d of dirs) if (d) this.tests.stop(d);
    for (const t of tabs) this.dropSession(proj, t.id);
    this.displayStop(proj);
    clearTimeout(this.mirrorTimers.get(proj));
    clearTimeout(this.activityLater.get(proj));
    const kept: { keys(): Iterable<string>; delete(k: string): boolean }[] = [
      this.watchers, this.mirrorTimers, this.mirrored, this.activityLater, this.activityTold, this.treesKnown, this.runs,
      this.agentUsed, this.pageUsed, this.trails, this.turnBase, this.watches, this.bare, this.asides, this.turnOk,
      this.lastSaid, this.lastAsked, this.windowFor, this.askNow, this.owedNot, this.sawAt, this.stepAt, this.progressSeen,
    ];
    for (const m of kept) for (const k of [...m.keys()]) if (k === proj || k.startsWith(`${proj}#`)) m.delete(k);
  }

  async createTab(proj: string, title?: string, kind: TabType = 'shell', cwd?: string, agent?: string): Promise<TabMeta> {
    if (!['shell', 'claude', 'files', 'browser', 'changes', 'issues', 'display', 'work', 'backend'].includes(kind)) throw new Error('unknown tab type');
    const ai = kind === 'claude' ? agentKind(agent) : undefined;
    if (kind === 'claude' && !ai) throw new Error(`this server has no agent called "${agent}"`);
    const why = ai?.unavailable?.();
    if (why) throw new Error(why);
    const p = this.project(proj);
    if (cwd !== undefined) {
      cwd = resolve(String(cwd));
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`not a directory on the server: ${cwd}`);
    }
    const count = this.store.listTabs(proj).filter((x) => x.type === kind && (!ai || (x.agent ?? DEFAULT_AGENT) === ai.id)).length;
    const t: TabMeta = {
      id: newId(),
      proj,
      type: kind,
      title: title?.trim() || (kind === 'work' ? tasksTitle(count + 1) : `${ai ? ai.name.toLowerCase() : kind} ${count + 1}`),
      cwd: cwd ?? p.root,
      ...(ai && ai.id !== DEFAULT_AGENT ? { agent: ai.id } : {}),
      nextSeq: 1,
      created: Date.now(),
    };
    await this.saveTab(t);
    await this.store.putProject({ ...p, tabOrder: [...p.tabOrder, t.id] });
    this.announce();
    return t;
  }

  async renameTab(proj: string, tab: string, title: string): Promise<void> {
    const t = this.tab(proj, tab);
    title = title.trim();
    if (!title) throw new Error('tab title is empty');
    await this.saveTab({ ...t, title });
    this.announce();
  }

  /** Puts the tabs in the given order; ids that are not tabs are dropped, tabs not named follow in their old order. */
  async orderTabs(proj: string, order: string[]): Promise<void> {
    const p = this.project(proj);
    if (!Array.isArray(order)) throw new Error('order must be a list of tabs');
    const have = this.store.listTabs(proj).map((t) => t.id);
    const old = [...p.tabOrder.filter((id) => have.includes(id)), ...have.filter((id) => !p.tabOrder.includes(id))];
    const named = [...new Set(order.map(String))].filter((id) => old.includes(id));
    await this.store.putProject({ ...p, tabOrder: [...named, ...old.filter((id) => !named.includes(id))] });
    this.announce();
  }

  // ---------- worktrees ----------

  private async worktreeList(proj: string): Promise<Extract<ServerMsg, { type: 'worktrees' }>> {
    try {
      const list = await listWorktrees(this.project(proj).root);
      this.treesKnown.set(proj, { at: Date.now(), list: Promise.resolve(list) });
      await this.lookBack(proj, list);
      return { type: 'worktrees', proj, list };
    } catch (err) {
      return { type: 'worktrees', proj, list: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  worktrees(proj: string): Promise<ServerMsg> {
    return this.worktreeList(proj);
  }

  /** Tells every client what the project's worktrees are now. */
  private worktreesChanged(proj: string): void {
    const p = this.store.getProject(proj);
    if (!p || p.archived) return;
    void this.worktreeList(proj).then((m) => this.broadcast(m), () => undefined);
  }

  async worktreeAdd(proj: string, name: string): Promise<ServerMsg> {
    const root = this.project(proj).root;
    let op: { ok: boolean; added?: string; error?: string };
    try {
      op = { ok: true, added: await addWorktree(root, name) };
      // Work on a branch must not get in the way of what is tried in the main folder.
      if (boxOf(root) && op.added) void this.giveBox(proj, this.inTree(root, op.added)).catch(() => undefined);
    } catch (err) {
      op = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (op.ok) this.worktreesChanged(proj);
    return { ...(await this.worktreeList(proj)), op };
  }

  async worktreeRemove(proj: string, path: string, force = false): Promise<ServerMsg> {
    const root = this.project(proj).root;
    const gone = resolve(path);
    const inside = (dir: string | undefined) => !!dir && (dir === gone || dir.startsWith(gone + sep));
    const tabs = this.store.listTabs(proj).map((t) => this.tabCache.get(key(proj, t.id)) ?? t);
    let op: { ok: boolean; error?: string; dirty?: boolean };
    const using = tabs.filter((t) => inside(t.cwd) || inside(t.tree));
    try {
      if (inside(root)) throw new Error('This project lives in that worktree.');
      // A shell that stands in the folder keeps it from being deleted (on Windows), and would be left nowhere.
      for (const t of using) {
        if (this.isBusy(key(proj, t.id))) throw new Error(`“${t.title}” is working in that worktree. Stop it first.`);
        const s = this.sessions.get(key(proj, t.id));
        if (s) {
          s.removeAllListeners();
          s.kill();
          this.sessions.delete(key(proj, t.id));
        }
        // A Claude session started in the folder stands in it too.
        if (inside(t.cwd)) this.agents.get(key(proj, t.id))?.close();
      }
      if (using.length) await new Promise((r) => setTimeout(r, 300));
      await removeWorktree(root, gone, force);
      void dropBox(this.inTree(root, gone));
      op = { ok: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      op = { ok: false, error, dirty: /--force|modified or untracked/.test(error) || undefined };
    }
    if (op.ok) {
      // Tabs that were in the worktree go back to the project's folder.
      for (const t of tabs) {
        if (!inside(t.cwd) && !inside(t.tree)) continue;
        const cur = this.tab(proj, t.id);
        await this.saveTab({
          ...cur,
          cwd: inside(cur.cwd) ? root : cur.cwd,
          tree: inside(cur.tree) ? undefined : cur.tree,
          file: inside(cur.file) ? undefined : cur.file,
          // A conversation held in the folder cannot be picked up from another one.
          sessionId: inside(cur.cwd) ? undefined : cur.sessionId,
        });
      }
      this.announce();
      this.worktreesChanged(proj);
    }
    return { ...(await this.worktreeList(proj)), op };
  }

  async closeTab(proj: string, tab: string): Promise<void> {
    const p = this.project(proj);
    const closing = this.tab(proj, tab);
    this.dropSession(proj, tab);
    await this.store.deleteTab(proj, tab);
    this.trails.delete(key(proj, tab));
    // A screen nobody can look at any more is not kept.
    if (closing.type === 'display' && !this.store.listTabs(proj).some((t) => t.type === 'display')) this.displayStop(proj);
    await this.store.putProject({ ...p, tabOrder: p.tabOrder.filter((id) => id !== tab) });
    this.announce();
  }

  /** History page for a tab; also warms up its shell. */
  history(proj: string, tab: string, before?: number, limit?: number): ServerMsg {
    const type = this.tab(proj, tab).type;
    if (type === 'claude') return this.claudeHistory(proj, tab, before, limit);
    if (type !== 'shell') throw new Error('this tab has no history');
    if (before === undefined) this.session(proj, tab);
    const n = Math.max(1, Math.min(200, limit ?? HISTORY_PAGE));
    const recs = this.store.listCommands(proj, tab, before ?? Infinity, n);
    const run = this.running.get(key(proj, tab));
    const commands: CommandWithOutput[] = recs.map((rec) => {
      const { text, clipped } = this.store.readOutput(proj, tab, rec.seq, HISTORY_OUTPUT_CHARS);
      const live = run && run.rec.seq === rec.seq;
      return {
        ...(live ? run.rec : rec),
        output: live ? text + run.pending : text,
        screen: (live && run.screen) || undefined,
        mode: live && run.mode !== 'line' ? run.mode : undefined,
        outputClipped: clipped || undefined,
      };
    });
    return {
      type: 'history',
      proj,
      tab,
      commands,
      more: commands.length > 0 && commands[0].seq > 1,
      before,
    };
  }

  /** `viewer`: who runs it, to be shown a window it opens; `size`: what its screen is to be, when it is the first to need one. */
  async run(proj: string, tab: string, text: string, viewer?: Viewer, size?: { width: number; height: number }): Promise<void> {
    const t = this.tab(proj, tab);
    if (t.type !== 'shell') throw new Error('not a shell tab');
    if (!text.trim()) return;
    const k = key(proj, tab);
    if (this.running.has(k)) throw new Error('a command is already running in this tab');
    const s = this.session(proj, tab);
    const rec: CommandRec = { seq: t.nextSeq, text, cwd: s.cwd, start: Date.now() };
    this.running.set(k, { rec, chunk: 0, pending: '', stored: 0, timer: undefined, screen: false, carry: '', mode: 'line' });
    await this.saveTab({ ...t, nextSeq: t.nextSeq + 1 });
    await this.store.putCommand(proj, tab, rec);
    this.broadcast({ type: 'cmdStart', proj, tab, cmd: rec });
    this.announce();
    const run = this.running.get(k)!;
    run.watch = setInterval(() => this.lookAtTty(proj, tab, run), 1000);
    const screen = await this.shellScreen(proj, size);
    // Stopped or closed meanwhile.
    if (this.running.get(k) !== run) return;
    if (screen) s.export(screen.state.envFile, screen.state.env);
    if (viewer) this.windowFor.set(proj, { viewer, tab, run, at: Date.now() });
    try {
      s.run(text);
    } catch (err) {
      this.finish(proj, tab, { exit: null, cwd: s.cwd });
      throw err;
    }
  }

  complete(proj: string, tab: string, text: string, pos: number): Completion {
    const t = this.tab(proj, tab);
    if (t.type !== 'shell') throw new Error('not a shell tab');
    return complete(text, pos, this.sessions.get(key(proj, tab))?.cwd ?? t.cwd, this.shell.kind);
  }

  input(proj: string, tab: string, data: string): void {
    this.sessions.get(key(proj, tab))?.write(data);
  }

  /** Asks the terminal how the running command reads its keyboard, and tells the clients when that changed. */
  private lookAtTty(proj: string, tab: string, run: Running): void {
    if (run.mode === 'keys') return;
    const k = key(proj, tab);
    void ttyMode(this.sessions.get(k)?.pts).then((mode) => {
      // The command may have ended meanwhile; the shell's own prompt reads single keys too.
      if (!mode || this.running.get(k) !== run || this.sessions.get(k)?.atPrompt !== false) return;
      this.setTtyMode(proj, tab, run, mode);
    });
  }

  private setTtyMode(proj: string, tab: string, run: Running, mode: TtyMode): void {
    if (mode === run.mode || run.mode === 'keys') return;
    run.mode = mode;
    const seq = run.rec.seq;
    if (mode !== 'keys') return this.broadcast({ type: 'ttyMode', proj, tab, seq, mode });
    const replay = (this.store.readOutput(proj, tab, seq, REPLAY_CHARS).text + run.pending).slice(-REPLAY_CHARS);
    this.broadcast({ type: 'ttyMode', proj, tab, seq, mode, replay });
  }

  /** The person asked for a terminal for the running command. */
  keys(proj: string, tab: string): void {
    const run = this.running.get(key(proj, tab));
    if (run) this.setTtyMode(proj, tab, run, 'keys');
  }

  interrupt(proj: string, tab: string): void {
    this.sessions.get(key(proj, tab))?.interrupt();
  }

  resize(proj: string, tab: string, cols: number, rows: number): void {
    this.sessions.get(key(proj, tab))?.resize(cols, rows);
  }

  /** Lets go of what has not been used for a while and can be had back when it is wanted: agent processes and browser pages. */
  private sweep(): void {
    if (this.stopping) return;
    const now = Date.now();
    // Short of memory, what is idle goes after a minute: starting it again costs seconds, swapping costs everything.
    const left = LOW_MEMORY && (this.agents.size || this.pageUsed.size) ? memoryLeft() : undefined;
    const pressed = left !== undefined && left < LOW_MEMORY;
    const agentIdle = pressed ? Math.min(AGENT_IDLE_MS, PRESSED_IDLE_MS) : AGENT_IDLE_MS;
    const pageIdle = pressed ? Math.min(BROWSER_IDLE_MS, PRESSED_IDLE_MS) : BROWSER_IDLE_MS;
    if (AGENT_IDLE_MS) {
      for (const [k, a] of this.agents) {
        if (!a.alive || a.busy || this.queue.get(k)?.length || [...this.asking].some((x) => x.startsWith(`${k}#`))) continue;
        // Background work and unanswered questions live in the process.
        if (a.taskList?.some((t) => t.status === 'running')) continue;
        let waiting = false;
        for (const e of this.tools.get(k)?.values() ?? []) if (e.k === 'tool' && e.perm === 'pending') waiting = true;
        if (waiting) continue;
        const used = this.agentUsed.get(k);
        if (used === undefined) this.agentUsed.set(k, now);
        else if (now - used >= agentIdle) a.close();
      }
    }
    if (BROWSER_IDLE_MS) {
      for (const [k, used] of this.pageUsed) {
        if (!this.browser.has(k)) this.pageUsed.delete(k);
        else if (!this.viewers.get(k)?.size && now - used >= pageIdle) {
          this.pageUsed.delete(k);
          // It opens again at the tab's address when someone looks or an agent needs it.
          void this.browser.close(k);
        }
      }
    }
  }

  /** Closes open commands and stops every shell; used on server shutdown. */
  async shutdown(): Promise<void> {
    // `working` stays as it is from here: closing the agents is not them finishing.
    this.stopping = true;
    void this.store.putMeta('stopped', Date.now());
    clearInterval(this.sweeper);
    this.tests.stopAll();
    for (const t of this.mirrorTimers.values()) clearTimeout(t);
    this.mirrorTimers.clear();
    for (const k of [...this.running.keys()]) {
      const [proj, tab] = k.split('#');
      this.finish(proj, tab, { exit: null, cwd: this.sessions.get(k)?.cwd ?? '' }, true);
    }
    for (const s of this.sessions.values()) {
      s.removeAllListeners();
      s.kill();
    }
    this.sessions.clear();
    for (const a of this.agents.values()) a.close();
    this.agents.clear();
    this.viewers.clear();
    this.watchers.clear();
    this.displays.shutdown();
    await this.browser.shutdown();
    await this.store.flush();
  }

  private project(proj: string): ProjectMeta {
    const p = this.store.getProject(proj);
    if (!p) throw new Error('no such project');
    if (p.archived) throw new Error(`the project “${p.name}” is archived`);
    return p;
  }

  private tab(proj: string, tab: string): TabMeta {
    const t = this.tabCache.get(key(proj, tab)) ?? this.store.getTab(proj, tab);
    if (!t) throw new Error('no such tab');
    this.project(proj); // nothing is started for one that is archived
    return t;
  }

  private saveTab(t: TabMeta): Promise<void> {
    this.tabCache.set(key(t.proj, t.id), t);
    return this.store.putTab(t);
  }

  private session(proj: string, tab: string): ShellSession {
    const k = key(proj, tab);
    let s = this.sessions.get(k);
    if (s?.alive) return s;
    const t = this.tab(proj, tab);
    if (t.type !== 'shell') throw new Error('not a shell tab');
    s = new ShellSession(this.shell, k.replace('#', '-'), t.cwd);
    this.sessions.set(k, s);
    s.on('output', (data) => this.onOutput(proj, tab, data));
    s.on('end', (result) => this.finish(proj, tab, result));
    s.on('cwd', (cwd) => {
      const cur = this.tabCache.get(k) ?? this.store.getTab(proj, tab);
      if (!cur) return;
      void this.saveTab({ ...cur, cwd });
      this.broadcast({ type: 'tabCwd', proj, tab, cwd });
    });
    s.on('exit', () => {
      if (this.sessions.get(k) === s) this.sessions.delete(k);
    });
    return s;
  }

  private dropSession(proj: string, tab: string): void {
    const k = key(proj, tab);
    const run = this.running.get(k);
    if (run?.timer) clearTimeout(run.timer);
    this.running.delete(k);
    this.tabCache.delete(k);
    if (this.queue.delete(k)) void this.store.putMeta(`queue ${k}`, []);
    this.resuming.delete(k);
    this.mark(k, false);
    this.signins.delete(k);
    this.contexts.delete(k);
    this.commands.delete(k);
    this.viewers.delete(k);
    if (this.browser.has(k)) void this.browser.close(k);
    this.agents.get(k)?.close();
    this.agents.delete(k);
    this.live.delete(k);
    this.tools.delete(k);
    const s = this.sessions.get(k);
    if (s) {
      s.removeAllListeners();
      s.kill();
      this.sessions.delete(k);
    }
  }

  private onOutput(proj: string, tab: string, data: string): void {
    const run = this.running.get(key(proj, tab));
    if (!run) return;
    data = run.carry + data;
    const held = PARTIAL_SWITCH.exec(data)?.[0] ?? '';
    run.carry = held;
    if (held) data = data.slice(0, -held.length);
    const seq = run.rec.seq;
    let from = 0;
    SCREEN_SWITCH.lastIndex = 0;
    for (let m; (m = SCREEN_SWITCH.exec(data)); ) {
      const on = m[1] === 'h';
      if (on === run.screen) continue;
      if (on) {
        this.blockOutput(proj, tab, run, data.slice(from, m.index));
        run.screen = true;
        this.broadcast({ type: 'term', proj, tab, seq, open: true });
        from = m.index;
      } else {
        const end = m.index + m[0].length;
        this.broadcast({ type: 'term', proj, tab, seq, data: data.slice(from, end), close: true });
        run.screen = false;
        run.hadScreen = true;
        from = end;
      }
    }
    // A program usually prints its prompt and then changes how it reads: look once it has gone quiet.
    if (run.mode !== 'keys') {
      clearTimeout(run.look);
      run.look = setTimeout(() => this.lookAtTty(proj, tab, run), 80);
    }
    const rest = data.slice(from);
    if (!rest) return;
    if (run.screen) this.broadcast({ type: 'term', proj, tab, seq, data: rest });
    else this.blockOutput(proj, tab, run, rest);
  }

  /** Output that belongs in the command's block: sent on and stored. */
  private blockOutput(proj: string, tab: string, run: Running, data: string): void {
    if (run.hadScreen && process.platform === 'win32') data = data.replace(START_ECHO, '');
    if (!data) return;
    this.broadcast({ type: 'output', proj, tab, seq: run.rec.seq, data });
    run.pending += data;
    if (run.pending.length >= CHUNK_CHARS) this.flushChunk(proj, tab, run);
    else run.timer ??= setTimeout(() => this.flushChunk(proj, tab, run), CHUNK_MS);
  }

  private flushChunk(proj: string, tab: string, run: Running): void {
    if (run.timer) clearTimeout(run.timer);
    run.timer = undefined;
    if (!run.pending) return;
    this.store.appendOutput(proj, tab, run.rec.seq, run.chunk++, run.pending);
    run.stored += run.pending.length;
    run.pending = '';
    if (run.stored > OUTPUT_CAP + OUTPUT_SLACK) {
      run.stored -= this.store.dropOutput(proj, tab, run.rec.seq, run.stored - OUTPUT_CAP);
      run.rec.trimmed = true;
    }
  }

  private finish(
    proj: string,
    tab: string,
    result: { exit: number | null; cwd: string },
    interrupted = false,
  ): void {
    const k = key(proj, tab);
    const run = this.running.get(k);
    if (!run) return;
    if (run.screen) this.broadcast({ type: 'term', proj, tab, seq: run.rec.seq, close: true });
    this.flushChunk(proj, tab, run);
    clearTimeout(run.look);
    clearInterval(run.watch);
    this.running.delete(k);
    const rec: CommandRec = {
      ...run.rec,
      end: Date.now(),
      exit: result.exit,
      outBytes: run.stored,
    };
    if (interrupted || result.exit === null) rec.interrupted = true;
    void this.store.putCommand(proj, tab, rec);
    this.broadcast({ type: 'cmdEnd', proj, tab, cmd: rec });
    this.loginEnded(k, rec);
    this.announce();
  }

  private isBusy(k: string): boolean {
    return this.running.has(k) || !!this.agents.get(k)?.busy;
  }

  /** Creates, renames or deletes a file or folder, then lists the folder again. */
  async fsOp(proj: string, tab: string, op: FileOp, path: string, name?: string): Promise<ServerMsg[]> {
    const t = this.tab(proj, tab);
    if (t.type !== 'files') throw new Error('not a Files tab');
    const now = await fileOp(op, path, name);
    const out: ServerMsg[] = [];
    // The file on show moved or went away with what was changed.
    const shown = t.file;
    const inside = (p: string) => p === path || p.startsWith(path + sep);
    if (shown && (op === 'rename' || op === 'delete') && inside(shown)) {
      out.push(await this.fsOpen(proj, tab, op === 'rename' ? now + shown.slice(path.length) : null));
    } else if (op === 'create') out.push(await this.fsOpen(proj, tab, now));
    out.unshift(await this.fsList(proj, tab));
    return out;
  }

  // ---------- Changes tabs ----------

  /** The folder a git or GitHub question is about: a tab's, or the project's. */
  private gitDir(proj: string, tab?: string): string {
    return tab ? this.tab(proj, tab).cwd : this.project(proj).root;
  }

  /**
   * Turns a Changes tab whose folder was deleted behind our back to the project's; answers where it was.
   * Only on asking for the status, never on doing something: that must not land in another checkout.
   */
  private async bringBack(proj: string, tab: string): Promise<string | undefined> {
    const t = this.tab(proj, tab);
    const root = this.project(proj).root;
    // (With the project's folder gone too, such as on a disk that is not mounted, there is nowhere to go.)
    if (t.type !== 'changes' || existsSync(t.cwd) || !existsSync(root)) return undefined;
    await this.saveTab({ ...t, cwd: root });
    this.announce();
    return t.cwd;
  }

  async gitStatus(proj: string, tab?: string, quiet = false): Promise<ServerMsg> {
    const movedFrom = tab ? await this.bringBack(proj, tab) : undefined;
    const dir = this.gitDir(proj, tab);
    try {
      const { common, ...sum } = await gitSummary(dir);
      // Someone is looking: keep "behind" true, unless something is being done to the repository.
      if (!quiet && !this.gitBusy.has(dir)) gitFetchSoon({ ...sum, common });
      return { type: 'gitStatus', proj, tab, movedFrom, ...sum };
    } catch (err) {
      return { type: 'gitStatus', proj, tab, movedFrom, files: [], error: err instanceof Error ? err.message : String(err), noRepo: !!(err as { noRepo?: boolean }).noRepo || undefined };
    }
  }

  async gitBranches(proj: string, tab: string | undefined, id: number): Promise<ServerMsg> {
    try {
      return { type: 'gitBranches', proj, id, list: await gitBranches(this.gitDir(proj, tab)) };
    } catch (err) {
      return { type: 'gitBranches', proj, id, list: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Folders something is being done to; a second click waits its turn by being refused. */
  private gitBusy = new Set<string>();

  async gitOp(proj: string, tab: string | undefined, id: number, ask: GitAsk): Promise<ServerMsg> {
    const done = (rest: Partial<Extract<ServerMsg, { type: 'gitDone' }>>): ServerMsg => ({ type: 'gitDone', proj, tab, id, op: ask.op, ok: false, ...rest });
    let dir: string;
    try {
      dir = this.gitDir(proj, tab);
    } catch (err) {
      // The tab or project was closed meanwhile; whoever asked still waits for an answer.
      return done({ error: err instanceof Error ? err.message : String(err) });
    }
    if (this.gitBusy.has(dir)) return done({ error: 'Something else is still being done to this repository. Try again when it has finished.' });
    this.gitBusy.add(dir);
    try {
      let r: GitResult;
      let url: string | undefined;
      let error: string | undefined;
      switch (ask.op) {
        case 'init':
          r = await gitInit(dir);
          break;
        case 'fetch': {
          await gitFetch(await gitSummary(dir));
          r = { text: 'Checked the remote for news.' };
          break;
        }
        case 'pull':
          r = await gitPull(dir, ask.how === 'merge' || ask.how === 'rebase' ? ask.how : undefined);
          break;
        case 'push':
          r = await gitPush(dir);
          break;
        case 'commit':
          r = await gitCommit(dir, String(ask.message ?? ''), Array.isArray(ask.paths) ? ask.paths.map(String) : undefined);
          if (ask.push) {
            try {
              r = { text: `${r.text} ${(await gitPush(dir)).text}` };
            } catch (err) {
              error = `It was not pushed: ${err instanceof Error ? err.message : String(err)}`;
            }
          }
          break;
        case 'switch':
          r = await gitSwitch(dir, String(ask.name ?? ''), ask.remote === undefined ? undefined : String(ask.remote));
          break;
        case 'branch':
          r = await gitNewBranch(dir, String(ask.name ?? ''));
          break;
        case 'mergeToMain':
          r = await gitMergeToMain(dir);
          break;
        case 'mergeFromMain':
          r = await gitMergeFromMain(dir);
          break;
        case 'mergeAbort':
          r = await gitMergeAbort(dir);
          break;
        case 'remote':
          r = await gitAddRemote(dir, String(ask.url ?? ''));
          break;
        case 'discard':
          r = await gitDiscard(dir, Array.isArray(ask.paths) ? ask.paths.map(String) : []);
          break;
        case 'stash':
          r = await gitStash(dir);
          break;
        case 'stashPop':
          r = await gitStashPop(dir);
          break;
        case 'deleteBranch':
          r = await gitDeleteBranch(dir, String(ask.name ?? ''), !!ask.force, !!ask.remote);
          break;
        case 'finish':
          r = await this.finishWorktree(proj, dir, !!ask.force);
          break;
        case 'publish': {
          const sum = await gitSummary(dir);
          if (sum.remote) throw new Error(`This repository is already connected to ${sum.remoteUrl ?? sum.remote}.`);
          url = await ghPublish(sum.root, String(ask.name ?? ''), ask.private !== false, !sum.unborn && !!sum.branch);
          r = { text: `Made ${url || 'the repository'} on GitHub${sum.unborn ? '. Your first commit can be pushed there.' : ' and pushed to it.'}` };
          break;
        }
        default:
          throw new Error('unknown git operation');
      }
      // Branches moved: the worktree list names them.
      if (['switch', 'branch', 'mergeToMain', 'init', 'deleteBranch'].includes(ask.op)) this.worktreesChanged(proj);
      return done({ ok: true, text: r.text, url, error });
    } catch (err) {
      const more = err instanceof GitRefusal ? err.more : {};
      return done({ error: err instanceof Error ? err.message : String(err), ...more });
    } finally {
      this.gitBusy.delete(dir);
    }
  }

  /** Ends the work in the worktree at `dir`: see the `finish` operation. */
  private async finishWorktree(proj: string, dir: string, force: boolean): Promise<GitResult> {
    const sum = await gitSummary(dir);
    const trees = await listWorktrees(sum.root);
    const w = trees.find((x) => x.path === resolve(sum.root));
    const main = sum.defaultBranch;
    if (!w || w.main) throw new Error('This is the main checkout, not a worktree.');
    if (!sum.branch || !main) throw new Error('No branch is checked out here.');
    if (sum.branch === main) throw new Error(`This worktree is on ${main}, which is not a branch to finish. Remove the worktree from the Worktrees menu instead.`);
    if (sum.files.length) throw new Error('There are uncommitted changes here. Commit or discard them first.');
    if (sum.merging) throw new Error('A merge is under way here. Finish or abort it first.');
    if (!force && !(await gitIsMerged(sum.root, sum.branch, main))) {
      throw new GitRefusal(`${sum.branch} has commits that are not in ${main} on this computer. Finishing deletes the branch.`, { unmerged: true });
    }
    const inside = (p: string | undefined) => !!p && (p === w.path || p.startsWith(w.path + sep));
    // An agent that only went there from another folder keeps its tab and its conversation; a Changes tab goes back to the main checkout.
    const mine = this.store.listTabs(proj).map((t) => this.tabCache.get(key(proj, t.id)) ?? t).filter((t) => inside(t.cwd) && t.type !== 'changes');
    const removed = (await this.worktreeRemove(proj, w.path, false)) as Extract<ServerMsg, { type: 'worktrees' }>;
    if (!removed.op?.ok) throw new Error(removed.op?.error ?? 'The worktree could not be removed.');
    for (const t of mine) await this.closeTab(proj, t.id).catch(() => undefined);
    const home = trees[0].path;
    const said = [`Removed the worktree ${sum.branch}.`];
    said.push(await gitDeleteBranch(home, sum.branch, true, true).then((r) => r.text, (err: unknown) => `The branch was kept: ${err instanceof Error ? err.message : String(err)}`));
    // What was merged on GitHub is not here until it is pulled.
    const at = await gitSummary(home);
    if (at.branch === main && at.upstream && !at.gone && !at.merging) {
      said.push(await gitPull(home).then((r) => (r.text === 'Already up to date.' ? `${main} is up to date.` : `${main}: ${r.text}`), () => `${main} was not pulled; do it from its Changes tab.`));
    }
    this.worktreesChanged(proj);
    return { text: said.join(' ') };
  }

  async gitLog(proj: string, tab: string | undefined, id: number, skip?: number, path?: string): Promise<ServerMsg> {
    try {
      return { type: 'gitLog', id, ok: true, ...(await gitLog(this.gitDir(proj, tab), skip, path)) };
    } catch (err) {
      return { type: 'gitLog', id, ok: false, commits: [], more: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async gitShow(proj: string, tab: string | undefined, id: number, what: { hash?: string; from?: string; to?: string; path?: string }): Promise<ServerMsg> {
    try {
      const dir = this.gitDir(proj, tab);
      const got = what.hash
        ? await gitShow(dir, String(what.hash))
        : what.from && what.to
          ? await gitRangeDiff(dir, String(what.from), String(what.to), String(what.path ?? ''))
          : { body: '', ...(await gitDiff(dir, String(what.path ?? ''))) };
      return { type: 'gitShow', id, ok: true, ...got };
    } catch (err) {
      return { type: 'gitShow', id, ok: false, body: '', diff: '', clipped: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async gitRange(proj: string, tab: string | undefined, id: number, from: string, to: string): Promise<ServerMsg> {
    try {
      return { type: 'gitRange', id, ok: true, files: await gitRange(this.gitDir(proj, tab), from, to) };
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      return { type: 'gitRange', id, ok: false, files: [], error: /bad object|unknown revision|not a valid object/i.test(text) ? 'The record of that turn is gone; git has cleaned it up.' : text };
    }
  }

  async gitFiles(proj: string, id: number): Promise<ServerMsg> {
    try {
      return { type: 'gitFiles', id, ok: true, ...(await gitFiles(this.project(proj).root)) };
    } catch (err) {
      return { type: 'gitFiles', id, ok: false, files: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** A picture of a Browser tab's page, with the end of its console. */
  async browserShot(proj: string, tab: string, id: number): Promise<ServerMsg> {
    try {
      const page = await this.page(proj, tab);
      const shot = await page.screenshot(75, true);
      return { type: 'browserShot', id, ok: true, image: { mime: 'image/jpeg', data: shot.data }, console: page.console.slice(-40).join('\n'), url: page.state.url, title: page.state.title };
    } catch (err) {
      return { type: 'browserShot', id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Snapshots taken when a Claude turn began, to tell at its end what it changed. */
  private turnBase = new Map<string, Promise<{ root: string; tree: string } | undefined>>();

  /** Adds to a turn's closing entry what the turn changed in its checkout. */
  private noteTurnChanges(proj: string, tab: string, e: ClaudeEvent): void {
    const k = key(proj, tab);
    const base = this.turnBase.get(k);
    this.turnBase.delete(k);
    if (!base || e.k !== 'result') return;
    const since = this.watches.get(k)?.view()?.since;
    void base
      .then(async (was) => {
        const t = this.tabCache.get(k) ?? this.store.getTab(proj, tab);
        if (!was || !t) return;
        const now = await gitSnapshot(t.tree ?? t.cwd);
        // Claude moved to another checkout meanwhile: the two cannot be compared.
        if (!now || now.root !== was.root || now.tree === was.tree) return;
        const range = await gitRange(was.root, was.tree, now.tree);
        this.sawChanged(proj, tab, since, was.root, range, true);
        const files = range.length;
        if (!files) return;
        const next: ClaudeEvent = { ...e, changed: { root: was.root, from: was.tree, to: now.tree, files } };
        this.store.putEvent(proj, tab, next);
        this.broadcast({ type: 'claudeEvent', proj, tab, event: next });
      })
      .catch(() => undefined);
  }

  /**
   * Why the uncommitted changes of a checkout were made, as far as lightshell knows: the issue its
   * branch is for, and the turns of Claude tabs since the last commit that changed the files.
   */
  private async whyChanged(proj: string, dir: string, paths?: string[]): Promise<Why & { number: number }> {
    const sum = await gitSummary(dir);
    const wanted = new Set(paths ?? sum.files.map((f) => f.path));
    const since = await gitLastCommitTime(dir);
    const turns: Turn[] = [];
    for (const t of this.store.listTabs(proj)) {
      if (t.type !== 'claude') continue;
      for (const turn of turnsOf(this.store.listEvents(proj, t.id, Infinity, 600), since)) {
        if (turn.changed.root !== sum.root) continue;
        // The snapshots may be gone by now; then the turn is taken to count.
        const files = await gitRange(sum.root, turn.changed.from, turn.changed.to).catch(() => undefined);
        if (!files || files.some((f) => wanted.has(f.path) || (f.from && wanted.has(f.from)))) turns.push(turn);
      }
    }
    turns.sort((a, b) => a.ts - b.ts);
    let number = Number(/^issue-(\d+)(?:-|$)/.exec(sum.branch)?.[1] ?? 0);
    // Or the branch is the one an item of the work queue is being done on, and the item has an issue.
    if (!number && sum.branch) {
      const item = await listWork(this.project(proj).root).then((all) => all.find((w) => w.branch === sum.branch && w.issue && (w.status === 'doing' || w.status === 'review')), () => undefined);
      number = item?.issue ?? 0;
    }
    const found = number ? await ghIssue(dir, number).catch(() => undefined) : undefined;
    return { number, issue: found && { number, title: found.title, body: found.body }, turns: turns.slice(-6) };
  }

  /**
   * A commit message for the uncommitted changes, written by Claude. `unless` is the mark of the
   * changes an earlier message was written for: when they are still the same, none is written.
   */
  async gitMessage(proj: string, tab: string | undefined, id: number, paths?: string[], unless?: string): Promise<ServerMsg> {
    try {
      const dir = this.gitDir(proj, tab);
      const snap = await gitSnapshot(dir);
      const sig = snap && createHash('sha1').update(`${snap.tree}\0${[...(paths ?? [])].sort().join('\0')}`).digest('hex');
      if (sig && sig === unless) return { type: 'gitMessage', id, ok: true, same: true, sig };
      const changes = await gitChangesText(dir, paths);
      const why = await this.whyChanged(proj, dir, paths).catch(() => undefined);
      const text = withIssue(await commitMessage(dir, changes, why, this.heldToPlan(proj)), why?.number ?? 0);
      return { type: 'gitMessage', id, ok: true, text, sig, from: { issue: why?.issue?.number, turns: why?.turns.length ?? 0 } };
    } catch (err) {
      return { type: 'gitMessage', id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ---------- The work queue ----------

  private tests = new TestRuns();
  /** When each project's queue was last brought in line with GitHub, and what went wrong. */
  private mirrored = new Map<string, { at: number; error?: string }>();
  private mirroring = new Set<string>();
  private mirrorTimers = new Map<string, NodeJS.Timeout>();

  /** The queue or the plans changed: the browsers read them again, and GitHub hears of it shortly. */
  private workChanged(proj: string): void {
    this.broadcast({ type: 'workChanged', proj });
    this.mirrorSoon(proj);
  }

  // Not at once: where an item stands may be written several times in a minute, and each telling is calls to GitHub.
  private mirrorSoon(proj: string, delay = 60_000): void {
    if (this.stopping || this.mirrorTimers.has(proj)) return;
    this.mirrorTimers.set(
      proj,
      setTimeout(() => {
        this.mirrorTimers.delete(proj);
        void this.mirrorNow(proj).catch(() => undefined);
      }, delay),
    );
  }

  /** Brings the project's GitHub issues and its queue in line, when the project asks for that. */
  private async mirrorNow(proj: string, asked = false): Promise<string> {
    const root = this.project(proj).root;
    if (!(await readSettings(root)).mirror) {
      if (asked) throw new Error('This project does not keep its queue on GitHub.');
      return '';
    }
    if (this.mirroring.has(proj)) return 'Already at it.';
    this.mirroring.add(proj);
    try {
      const r = await mirrorWork(root);
      this.mirrored.set(proj, { at: Date.now() });
      if (r.changed) this.broadcast({ type: 'workChanged', proj });
      return r.text;
    } catch (err) {
      const had = this.mirrored.get(proj)?.error;
      const error = err instanceof Error ? err.message : String(err);
      this.mirrored.set(proj, { at: Date.now(), error });
      if (had !== error) this.broadcast({ type: 'workChanged', proj });
      throw err;
    } finally {
      this.mirroring.delete(proj);
    }
  }

  /** An item with what git shows of the work on it. One whose work has reached the default branch is done. */
  private async withEvidence(proj: string, root: string, item: WorkItem): Promise<WorkItem> {
    if (!item.branch || !item.base || item.status === 'todo') return item;
    const evidence = await gitWorkDone(root, item.branch, item.base);
    if (!evidence) return item;
    if (evidence.merged && item.status === 'review') {
      item = await updateWork(root, item.id, { status: 'done', note: 'Its commits are in the default branch.' });
      this.workChanged(proj);
    }
    return { ...item, evidence };
  }

  /** The checkout a question about tests is for: a tab's, or the project's own folder. */
  private testDir(proj: string, tab?: string): string {
    if (!tab) return this.project(proj).root;
    const t = this.tab(proj, String(tab));
    return t.tree ?? t.cwd;
  }

  /** How the tests stand in the project's folder and in every checkout a tab of it is in. */
  private async testStates(proj: string, root: string, command: string | undefined): Promise<WorkTest[]> {
    const known = new Set(this.tests.dirs());
    const dirs = [root, ...new Set(this.store.listTabs(proj).map((t) => t.tree ?? t.cwd))].filter((d, i, all) => all.indexOf(d) === i && (d === root || known.has(d)));
    return Promise.all(dirs.map((d) => this.tests.state(d, command ?? '')));
  }

  /** A test run is over: the items being worked on in that checkout get a line about it. */
  private async testsRan(proj: string, root: string, dir: string, command: string, last: NonNullable<WorkTest['last']>): Promise<void> {
    try {
      const tabs = new Set(this.store.listTabs(proj).filter((t) => t.type === 'claude' && (t.tree ?? t.cwd) === dir).map((t) => t.id));
      const how = `Tests ${last.ok ? 'passed' : 'failed'} (${command}, ${Math.max(1, Math.round(last.ms / 1000))} s)${last.head ? ` at ${last.head}` : ''}${last.dirty ? ' with uncommitted changes' : ''}.`;
      for (const w of await listWork(root)) {
        if (w.tab && tabs.has(w.tab) && (w.status === 'doing' || w.status === 'review')) await updateWork(root, w.id, { note: how });
      }
    } catch {
      /* the project is gone */
    }
    this.workChanged(proj);
  }

  async work(proj: string, id: number, ask: WorkAsk): Promise<ServerMsg> {
    const answer = (rest: Partial<Extract<ServerMsg, { type: 'workAnswer' }>>): ServerMsg => ({ type: 'workAnswer', id, ok: true, ...rest });
    try {
      const root = this.project(proj).root;
      const changed = async (item: WorkItem) => {
        this.workChanged(proj);
        return answer({ item: await this.withEvidence(proj, root, item) });
      };
      const planned = (plan: WorkPlan) => {
        this.workChanged(proj);
        return answer({ plan });
      };
      switch (ask.q) {
        case 'list': {
          const settings = await readSettings(root);
          const guess = guessTest(root);
          const state = this.mirrored.get(proj);
          // Someone is looking: what was closed on GitHub meanwhile should show before long.
          if (settings.mirror && Date.now() - (state?.at ?? 0) > 3 * 60_000) this.mirrorSoon(proj, 0);
          return answer({
            items: (await Promise.all((await listWork(root)).map((w) => this.withEvidence(proj, root, w)))).map((w) => {
              const k = w.tab && w.status !== 'done' ? key(proj, w.tab) : '';
              const seen = k ? this.watches.get(k)?.view() : undefined;
              w = { ...w, ...this.timing(proj, w), ...(k && this.askNow.has(k) ? { asked: true } : {}) };
              return this.asides.has(k) ? { ...w, activity: { since: Date.now(), at: Date.now(), tools: 0, files: [], failed: 0, ...seen, reporting: true } } : seen ? { ...w, activity: seen } : w;
            }),
            plans: await listPlans(root),
            settings,
            testGuess: guess,
            tests: await this.testStates(proj, root, settings.test ?? guess),
            mirror: settings.mirror ? state : undefined,
            folder: join(root, '.lightshell'),
            run: await this.runView(proj, root),
            seen: Object.fromEntries(
              this.store
                .listTabs(proj)
                .filter((t) => t.type === 'claude')
                .flatMap((t) => {
                  const seen = this.watches.get(key(proj, t.id))?.view();
                  return seen ? [[t.id, seen] as const] : [];
                }),
            ),
          });
        }
        case 'add':
          return await changed(await addWork(root, { title: String(ask.title ?? ''), body: ask.body, tags: ask.tags, issue: ask.issue, plan: ask.plan, priority: ask.priority }));
        case 'update': {
          const n = Number(ask.item);
          const patch: WorkPatch = { title: ask.title, body: ask.body, tags: ask.tags, status: ask.status, rank: ask.rank, priority: ask.priority, issue: ask.issue, plan: ask.plan, progress: ask.progress, note: ask.note };
          // Back in the queue: whoever had it has it no longer.
          if (ask.status === 'todo') Object.assign(patch, { tab: null, branch: null, base: null });
          return await changed(await updateWork(root, n, patch));
        }
        case 'give':
          return await changed(await this.giveItem(proj, Number(ask.item), String(ask.tab)));
        case 'review': {
          const w = (await listWork(root)).find((x) => x.id === Number(ask.item));
          if (!w) throw new Error(`There is no item ${ask.item} in the work queue.`);
          const t = w.tab ? this.store.getTab(proj, w.tab) : undefined;
          const dir = t ? (t.tree ?? t.cwd) : root;
          const now = await gitSnapshot(dir);
          const head = await gitHead(dir);
          if (!now || !head?.sha) throw new Error('The work is not in a git repository, so there is nothing to compare. Look at the files themselves.');
          const whole = !!w.base && /^[0-9a-f]{40,64}$/.test(w.base);
          // The queue's own files are not what is looked at.
          const from = await gitTreeWithout(now.root, whole ? w.base! : head.sha, '.lightshell');
          const to = await gitTreeWithout(now.root, now.tree, '.lightshell');
          return answer({ review: { root: now.root, from, to, files: await gitRange(now.root, from, to), whole } });
        }
        case 'back': {
          const w = (await listWork(root)).find((x) => x.id === Number(ask.item));
          if (!w) throw new Error(`There is no item ${ask.item} in the work queue.`);
          const note = String(ask.note ?? '').trim();
          if (!note) throw new Error('Say what is still wanted.');
          const t = w.tab ? this.store.getTab(proj, w.tab) : undefined;
          if (!t || t.type !== 'claude') {
            // Nobody to tell: it waits in the queue, and whoever takes it reads the note in its log.
            const item = await updateWork(root, w.id, { status: 'todo', tab: null, branch: null, base: null, note: `Looked at and not finished: ${note}` });
            this.workChanged(proj);
            return answer({ item, text: 'Its session is closed, so it is back in the queue with your note.' });
          }
          const item = await updateWork(root, w.id, { status: 'doing', note: `Looked at and sent back: ${note}` });
          await this.claudeSend(proj, t.id, `About item ${w.id} of the work queue ("${w.title}"), which you worked on: I looked at it and it is not finished.\n\n${note}\n\nThe item is yours again. Carry on with it, and record its progress when it is done.`);
          return await changed(item);
        }
        case 'ask': {
          const k = key(proj, String(ask.tab));
          if (!this.agents.get(k)?.busy) throw new Error('That session is not working now. Ask it in its tab.');
          if (!this.kindOf(this.tab(proj, String(ask.tab))).reports) throw new Error('This agent can only be asked when its turn is over.');
          if (!(await listWork(root)).some((w) => w.tab === ask.tab && w.status === 'doing')) await this.itemFromAsked(proj, String(ask.tab));
          this.askNow.add(k);
          this.workChanged(proj);
          return answer({});
        }
        case 'send':
          return await changed(await this.sendItem(proj, String(ask.tab), ask.item === undefined ? undefined : Number(ask.item), ask.filter));
        case 'run': {
          const t = this.tab(proj, String(ask.tab));
          if (t.type !== 'claude') throw new Error('Not an agent tab.');
          const had = this.runOf(proj);
          if (had && had.state !== 'ended') throw new Error('The queue is already being worked through. End that first.');
          const f = ask.filter ?? {};
          await this.runSave(proj, { tab: t.id, filter: { tag: f.tag || undefined, plan: f.plan || undefined, priority: f.priority || undefined }, commit: !!ask.commit, done: [], state: 'going', started: Date.now() });
          await this.runNext(proj);
          this.workChanged(proj);
          return answer({ run: this.runOf(proj) });
        }
        case 'runSet': {
          const run = this.runOf(proj);
          if (!run) throw new Error('The queue is not being worked through.');
          if (ask.how === 'end') await this.runSave(proj, run.state === 'ended' ? undefined : { ...run, state: 'ended', why: 'Ended by hand.' });
          else if (ask.how === 'last') await this.runSave(proj, { ...run, last: !run.last });
          else if (run.state === 'paused') {
            // What it stopped at was looked at by the user: the next one is sent.
            await this.runSave(proj, { ...run, state: 'going', why: undefined, last: false, item: undefined, done: run.item === undefined ? run.done : [...run.done, run.item] });
            await this.runNext(proj);
          }
          this.workChanged(proj);
          return answer({ run: this.runOf(proj) });
        }
        case 'remove':
          await removeWork(root, Number(ask.item));
          this.workChanged(proj);
          return answer({});
        case 'planAdd':
          return planned(await addPlan(root, { title: String(ask.title ?? ''), body: ask.body }));
        case 'planUpdate':
          return planned(await updatePlan(root, String(ask.plan), { title: ask.title, body: ask.body, status: ask.status }));
        case 'planRemove': {
          const name = String(ask.plan);
          await removePlan(root, name);
          for (const w of await listWork(root)) if (w.plan === name) await updateWork(root, w.id, { plan: null });
          for (const t of this.store.listTabs(proj)) if (t.plan === name) await this.saveTab({ ...(this.tabCache.get(key(proj, t.id)) ?? t), plan: undefined });
          this.announce();
          this.workChanged(proj);
          return answer({});
        }
        case 'attach': {
          const t = this.tab(proj, String(ask.tab));
          this.kindOf(t);
          const name = ask.plan ? String(ask.plan) : undefined;
          if (name && !(await listPlans(root)).some((p) => p.id === name)) throw new Error(`There is no plan called ${name}.`);
          await this.saveTab({ ...t, plan: name });
          this.freshen(proj, t.id);
          this.announce();
          return answer({});
        }
        case 'brief':
          return answer({ text: await workBrief(root, { plan: ask.plan === undefined ? undefined : String(ask.plan), item: ask.item === undefined ? undefined : Number(ask.item) }) });
        case 'settings': {
          const settings = await writeSettings(root, { test: ask.test, mirror: ask.mirror === undefined ? undefined : !!ask.mirror, report: ask.report === undefined ? undefined : !!ask.report, reportAfter: ask.reportAfter === undefined ? undefined : Number(ask.reportAfter), found: ask.found === 'fix' || ask.found === 'queue' ? ask.found : undefined });
          this.broadcast({ type: 'workChanged', proj });
          if (ask.mirror) this.mirrorSoon(proj, 0);
          return answer({ settings });
        }
        case 'test': {
          const settings = await readSettings(root);
          const command = settings.test ?? guessTest(root);
          if (!command) throw new Error('Say first which command runs the tests of this project.');
          const dir = this.testDir(proj, ask.tab);
          this.tests.start(dir, command, (last) => void this.testsRan(proj, root, dir, command, last));
          this.broadcast({ type: 'workChanged', proj });
          return answer({ tests: await this.testStates(proj, root, command) });
        }
        case 'testStop':
          this.tests.stop(this.testDir(proj, ask.tab));
          return answer({});
        case 'scan':
          return answer({ scan: await scanWork(root) });
        case 'scanTake': {
          const took = await takeDoc(root, String(ask.file));
          this.workChanged(proj);
          return answer({ text: took.text, plan: (await listPlans(root)).find((p) => p.id === took.plan) });
        }
        case 'scanBrief':
          return answer({ text: await scanBrief(root) });
        case 'mirror':
          return answer({ text: await this.mirrorNow(proj, true) });
        default:
          throw new Error('unknown question');
      }
    } catch (err) {
      return { type: 'workAnswer', id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * A turn ended in an agent tab: the items given to that tab get a line saying what the turn left
   * behind, and one that left something to look at waits for a person from now on.
   */
  private async workTurnEnded(proj: string, tab: string, ok: boolean): Promise<void> {
    try {
      await this.itemizing.get(key(proj, tab));
      const root = this.project(proj).root;
      const mine = (await listWork(root)).filter((w) => w.tab === tab && w.status === 'doing');
      if (!mine.length) return;
      const t = this.tabCache.get(key(proj, tab)) ?? this.tab(proj, tab);
      const who = this.kindOf(t).name;
      // The queue's own files are not what the turn was for.
      const waiting = await gitSummary(t.tree ?? t.cwd).then((sum) => sum.files.filter((f) => !/(^|\/)\.lightshell\//.test(f.path)).length, () => 0);
      for (const w of mine) {
        const commits = w.branch && w.base ? ((await gitWorkDone(root, w.branch, w.base))?.commits ?? 0) : 0;
        const left = [commits ? `${commits} commit${commits === 1 ? '' : 's'} since the start` : '', waiting ? `${waiting} changed file${waiting === 1 ? '' : 's'} not committed` : ''].filter(Boolean).join(', ');
        await updateWork(root, w.id, {
          ...(left ? { status: 'review' as const } : {}),
          note: `${who} ${ok ? 'ended its turn' : 'was stopped'}: ${left || 'nothing changed in the checkout'}.`,
        });
      }
      this.workChanged(proj);
    } catch {
      /* the project or the tab is gone */
    }
  }

  // ---------- Giving items to agents, and working through the queue ----------

  /** The item is an agent tab's from now on: being done, on the branch that tab's checkout is on. */
  private async giveItem(proj: string, id: number, tab: string): Promise<WorkItem> {
    const root = this.project(proj).root;
    const t = this.tab(proj, tab);
    if (t.type !== 'claude') throw new Error('Not an agent tab.');
    const kind = this.kindOf(t);
    const head = await gitHead(t.tree ?? t.cwd);
    const item = await updateWork(root, id, {
      status: 'doing',
      tab: t.id,
      branch: head?.branch || null,
      base: head?.branch ? head.sha : null,
      note: `Given to ${kind.name} in the tab “${t.title}”${head?.branch ? `, on the branch ${head.branch}` : ''}.`,
    });
    this.freshen(proj, t.id);
    // The session is on the item's plan from now on.
    if ((item.plan ?? undefined) !== t.plan) {
      await this.saveTab({ ...t, plan: item.plan });
      this.announce();
    }
    return item;
  }

  /** Tabs whose agent is to record where its item stands at its next step, whatever the clock says. */
  private askNow = new Set<string>();
  private stepAt = new Map<string, { step: string; since: number; trouble: number }>();

  /** Since when an item has been on the step it is on, and has had a problem written down: kept as its progress is seen to change. */
  private timing(proj: string, w: WorkItem): { stepSince?: number; troubleSince?: number } {
    const id = `${proj}#${w.id}`;
    if (w.status !== 'doing' || !w.progress) {
      this.stepAt.delete(id);
      return {};
    }
    const step = w.progress.steps.find((x) => !x.done)?.text ?? '';
    const had = this.stepAt.get(id);
    // First seen by this server: the file's own time is the best there is.
    const now = had ? Date.now() : w.updated;
    const at = { step, since: had && had.step === step ? had.since : now, trouble: w.progress.problems.length ? had?.trouble || now : 0 };
    this.stepAt.set(id, at);
    return { stepSince: step ? at.since : undefined, troubleSince: at.trouble || undefined };
  }

  /** What the user last asked for in each agent tab. */
  private lastAsked = new Map<string, string>();
  /** Tabs for which that is being found out; the end of their turn waits for it, so it is said of the right item. */
  private itemizing = new Map<string, Promise<void>>();

  /**
   * An agent wrote its first file of a turn. Work that changes the project is in the queue: when
   * the tab has no item being done (the agent took none), one is made from what the user asked.
   */
  private wroteFirst(proj: string, tab: string, file: string): void {
    const k = key(proj, tab);
    const t = this.tabCache.get(k) ?? this.store.getTab(proj, tab);
    const root = this.project(proj).root;
    const path = resolve(t?.tree ?? t?.cwd ?? root, file);
    const inside = (dir: string | undefined) => !!dir && (path === dir || path.startsWith(dir + sep));
    // The queue's own files, and files outside the project (a plan being drafted), are not the project's work.
    if (!t || path.includes(`${sep}.lightshell${sep}`)) return void this.watches.get(k)?.notWork();
    if (inside(root) || inside(t.tree) || inside(t.cwd)) return void this.itemFromAsked(proj, tab);
    // Another checkout of the project's repository is the project too.
    void this.treesOf(proj).then((trees) => {
      if (checkoutOf(trees, path)) void this.itemFromAsked(proj, tab);
      else this.watches.get(k)?.notWork();
    });
  }

  // ---------- which checkout an agent works in ----------

  /** The project's checkouts, asked of git once in a few seconds at most; empty outside a repository. */
  private treesOf(proj: string): Promise<Worktree[]> {
    const have = this.treesKnown.get(proj);
    if (have && Date.now() - have.at < 5000) return have.list;
    const list = listWorktrees(this.project(proj).root).catch(() => []);
    this.treesKnown.set(proj, { at: Date.now(), list });
    return list;
  }
  private treesKnown = new Map<string, { at: number; list: Promise<Worktree[]> }>();
  private trails = new Map<string, Trail>();
  /** Steps being looked at, one after the other, by tab. */
  private following = new Map<string, Promise<void>>();

  /** An agent does something: where it does it says which checkout it works in, whatever folder its tab was opened in. */
  private follow(proj: string, tab: string, name: string, input: unknown): void {
    const k = key(proj, tab);
    const t = this.tabCache.get(k) ?? this.store.getTab(proj, tab);
    const step = t && stepOf(name, input, t.cwd);
    if (!step) return;
    const next = (this.following.get(k) ?? Promise.resolve())
      .then(async () => {
        const trees = await this.treesOf(proj);
        const cur = this.tabCache.get(k) ?? this.store.getTab(proj, tab);
        if (!cur || trees.length < 2) return;
        const trail = this.trails.get(k) ?? new Trail();
        this.trails.set(k, trail);
        const at = stepAlong(trail, trees, cur.cwd, step);
        if (at) await this.workingAt(proj, cur, trees, at, Date.now());
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.following.get(k) === next) this.following.delete(k);
      });
    this.following.set(k, next);
  }

  /** Notes the checkout an agent tab works in. */
  private async workingAt(proj: string, t: TabMeta, trees: Worktree[], at: string, when: number): Promise<void> {
    const k = key(proj, t.id);
    // Back in the folder the tab was opened in: it is in no other checkout any more.
    const tree = checkoutOf(trees, t.cwd) === at ? undefined : at;
    const moved = checkoutOf(trees, t.tree ?? t.cwd) !== at;
    const had = t.places?.find((x) => x.path === at);
    // (When it was last there is kept to the minute: it is not worth writing at every step.)
    if (!moved && had && when - had.at < 60_000) return;
    const places = [{ path: at, at: when }, ...(t.places ?? []).filter((x) => x.path !== at)].slice(0, 8);
    await this.saveTab({ ...t, places, ...(moved ? { tree } : {}) });
    if (moved && this.turnBase.has(k)) {
      // What the turn changes is seen in the checkout it goes on in, from here.
      this.turnBase.set(k, gitSnapshot(at).catch(() => undefined));
    }
    this.announce();
  }

  /** Agent tabs from before this was kept, and ones that were idle since: what they did last says where they work. */
  private async lookBack(proj: string, trees: Worktree[]): Promise<void> {
    let changed = false;
    for (const { id } of this.store.listTabs(proj)) {
      const t = this.tabCache.get(key(proj, id)) ?? this.store.getTab(proj, id);
      if (t?.type !== 'claude') continue;
      if (t.tree && !existsSync(t.tree)) {
        // Its worktree was removed by someone else.
        await this.saveTab({ ...t, tree: undefined });
        changed = true;
      }
      if (t.places || trees.length < 2) continue;
      const trail = new Trail();
      const places = new Map<string, number>();
      let last: string | undefined;
      for (const e of this.store.listEvents(proj, id, Infinity, 600).sort((a, b) => a.seq - b.seq)) {
        const step = e.k === 'tool' && !e.parent ? stepOf(e.name, e.input, t.cwd) : undefined;
        const at = step && stepAlong(trail, trees, t.cwd, step);
        if (!at) continue;
        last = at;
        places.set(at, e.ts);
      }
      this.trails.set(key(proj, id), trail);
      const cur = this.tabCache.get(key(proj, id)) ?? t;
      await this.saveTab({
        ...cur,
        places: [...places].map(([path, at]) => ({ path, at })).sort((a, b) => b.at - a.at).slice(0, 8),
        ...(last ? { tree: checkoutOf(trees, cur.cwd) === last ? undefined : last } : {}),
      });
      changed = true;
    }
    if (changed) this.announce();
  }

  /** All the work in the project's repository: every checkout with its state and the agents in it, and the other branches. */
  async gitOverview(proj: string, id: number): Promise<ServerMsg> {
    try {
      const all = await gitOverview(this.project(proj).root);
      const agents = this.store.listTabs(proj).map((t) => this.tabCache.get(key(proj, t.id)) ?? t).filter((t) => t.type === 'claude');
      const checkouts = all.checkouts.map((w) => ({
        ...w,
        users: agents
          .map((t) => ({ tab: t.id, at: t.places?.find((x) => x.path === w.path)?.at, now: checkoutOf(all.checkouts, t.tree ?? t.cwd) === w.path }))
          .filter((u) => u.now || u.at)
          .sort((a, b) => Number(b.now) - Number(a.now) || (b.at ?? 0) - (a.at ?? 0)),
      }));
      return { type: 'gitOverview', id, ok: true, ...all, checkouts };
    } catch (err) {
      return { type: 'gitOverview', id, ok: false, checkouts: [], branches: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  async gitBranchWork(proj: string, id: number, branch: string): Promise<ServerMsg> {
    try {
      return { type: 'gitBranchWork', id, ok: true, ...(await gitBranchWork(this.project(proj).root, branch)) };
    } catch (err) {
      return { type: 'gitBranchWork', id, ok: false, from: '', to: '', files: [], commits: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Turns a Changes or Backend tab to another checkout of the project's repository. */
  async changesDir(proj: string, tab: string, path: string): Promise<void> {
    const t = this.tab(proj, tab);
    if (t.type !== 'changes' && t.type !== 'backend') throw new Error('not a Changes or Backend tab');
    const root = this.project(proj).root;
    const w = (await listWorktrees(root)).find((x) => x.path === resolve(path));
    if (!w || w.missing) throw new Error('That folder is not a checkout of this repository.');
    // (The project may be a folder inside its repository: that is what its own checkout is shown as.)
    const cwd = w.main && checkoutOf([w], root) ? root : w.path;
    if (t.cwd === cwd) return;
    await this.saveTab({ ...t, cwd });
    this.announce();
  }

  /** Makes an item of what the user asked for in a tab that has none being done, and gives it to that tab. */
  private itemFromAsked(proj: string, tab: string): Promise<void> {
    const k = key(proj, tab);
    const asked = this.lastAsked.get(k);
    const going = this.itemizing.get(k);
    if (going) return going;
    if (!asked || this.asides.has(k)) return Promise.resolve();
    const doing = (async () => {
      try {
        const root = this.project(proj).root;
        // (The item is said to be done on the branch the agent is on.)
        await this.following.get(k);
        const t = this.tab(proj, tab);
        if ((await listWork(root)).some((w) => w.tab === tab && w.status === 'doing')) return;
        const line = asked.split('\n').find((l) => l.trim())?.replace(/\s+/g, ' ').trim() ?? '';
        const made = await addWork(root, { title: line.length > 90 ? `${line.slice(0, 89)}…` : line, body: asked, plan: t.plan, note: `Made from what was asked in the tab “${t.title}”.` });
        await this.giveItem(proj, made.id, tab);
        this.lastAsked.delete(k);
        this.workChanged(proj);
      } catch {
        /* the project is gone, or what was asked has no words for a title */
      } finally {
        this.itemizing.delete(k);
      }
    })();
    this.itemizing.set(k, doing);
    return doing;
  }

  /** The first item to do that a filter lets through, leaving some out. */
  private async nextItem(root: string, filter: WorkFilter | undefined, not: number[] = []): Promise<WorkItem | undefined> {
    return (await listWork(root)).find((w) => w.status === 'todo' && matches(w, filter) && !not.includes(w.id));
  }

  /** Gives an item to an agent tab and sends it what it needs to start: the one named, or the next to do. */
  private async sendItem(proj: string, tab: string, id: number | undefined, filter: WorkFilter | undefined, more = ''): Promise<WorkItem> {
    const root = this.project(proj).root;
    const want = id === undefined ? await this.nextItem(root, filter) : (await listWork(root)).find((w) => w.id === id);
    if (!want) throw new Error(id === undefined ? 'Nothing that is to do matches.' : `There is no item ${id} in the work queue.`);
    if (want.status === 'done') throw new Error(`Item ${want.id} is done.`);
    const text = await workBrief(root, { item: want.id });
    const item = await this.giveItem(proj, want.id, tab);
    await this.claudeSend(proj, tab, more ? `${text}\n\n${more}` : text);
    return item;
  }

  /** The agent tab works on this plan from now on. */
  private async onPlan(proj: string, tab: string, plan: string): Promise<void> {
    const t = this.tab(proj, tab);
    if (t.plan === plan) return;
    await this.saveTab({ ...t, plan });
    this.announce();
  }

  /**
   * The user approved a plan an agent proposed in its tab: it is kept as a plan of the project, over
   * the one the tab is on when it has one, and the agent is told to put its steps in the queue.
   */
  private async planApproved(proj: string, tab: string, text: string): Promise<string | undefined> {
    const root = this.project(proj).root;
    const t = this.tab(proj, tab);
    const lines = text.trim().split('\n');
    // A plan that opens with its own name is called that; one that opens with "Context" is called after its tab until the agent names it.
    const head = /^#\s+(.+)/.exec(lines[0] ?? '');
    const named = (head?.[1] ?? '').replace(/^(implementation\s+)?plan\s*[:—-]\s*/i, '').replace(/[*_`]/g, '').trim();
    const title = named && !/^(context|plan|overview|summary|goal|background)$/i.test(named) ? named : t.title;
    const body = (head ? lines.slice(1) : lines).join('\n').trim();
    const had = t.plan ? (await listPlans(root)).find((p) => p.id === t.plan && p.status !== 'done') : undefined;
    const plan = had ? await updatePlan(root, had.id, { body }) : await addPlan(root, { title, body });
    await this.onPlan(proj, tab, plan.id);
    this.workChanged(proj);
    return plannedWords(plan, !had);
  }

  private runs = new Map<string, WorkRun>();
  /** The last thing each agent tab said in the conversation. */
  private lastSaid = new Map<string, string>();

  private runOf(proj: string): WorkRun | undefined {
    if (!this.runs.has(proj)) {
      const kept = this.store.getMeta<WorkRun | null>(`run ${proj}`);
      if (kept) this.runs.set(proj, kept);
    }
    return this.runs.get(proj);
  }

  private async runSave(proj: string, run: WorkRun | undefined): Promise<void> {
    if (run) this.runs.set(proj, run);
    else this.runs.delete(proj);
    await this.store.putMeta(`run ${proj}`, run ?? null);
  }

  private async runView(proj: string, root: string): Promise<WorkRun | undefined> {
    const run = this.runOf(proj);
    if (!run) return undefined;
    const left = (await listWork(root)).filter((w) => w.status === 'todo' && matches(w, run.filter) && !run.done.includes(w.id)).length;
    return { ...run, left };
  }

  /** Sends the run's agent the next item, or ends the run when none is left. */
  private async runNext(proj: string): Promise<void> {
    const run = this.runOf(proj);
    if (!run || run.state !== 'going') return;
    const stop = (state: 'paused' | 'ended', why: string) => this.runSave(proj, { ...run, state, why, item: state === 'ended' ? undefined : run.item });
    try {
      const root = this.project(proj).root;
      if (run.last) return await stop('ended', 'Ended after the item it was at, as asked.');
      if (!this.store.getTab(proj, run.tab)) return await stop('ended', 'Its session was closed.');
      const next = await this.nextItem(root, run.filter, run.done);
      if (!next) return await stop('ended', run.done.length ? 'Nothing more to do: every item was gone through.' : 'Nothing that is to do matches.');
      await this.runSave(proj, { ...run, item: next.id });
      await this.sendItem(proj, run.tab, next.id, undefined, runNote(next.id, run.commit));
    } catch (err) {
      await stop('paused', `The next item could not be sent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** A turn ended in the tab a run goes in: on to the next item when this one is said to be finished, else it waits for the user. */
  private async runTurnEnded(proj: string, tab: string): Promise<void> {
    const run = this.runOf(proj);
    if (!run || run.tab !== tab || run.state === 'ended') return;
    const k = key(proj, tab);
    const waiting = !!this.queue.get(k)?.length;
    if (run.item === undefined) {
      // The item was over before; something the user sent meanwhile has been answered now.
      if (run.state === 'going' && !waiting) {
        await this.runNext(proj);
        this.workChanged(proj);
      }
      return;
    }
    const root = this.project(proj).root;
    const said = this.lastSaid.get(k) ?? '';
    const blocked = /^\W*ITEM BLOCKED\b\W*(.*)$/im.exec(said);
    const done = !blocked && this.turnOk.get(k) !== false && /^\W*ITEM DONE\b/im.test(said);
    if (done) {
      const item = (await listWork(root)).find((w) => w.id === run.item);
      // Finished with nothing left in the checkout to show for it: still the user's to look at.
      if (item?.status === 'doing') await updateWork(root, item.id, { status: 'review', note: 'Said to be finished by the agent that worked through the queue.' });
      await this.runSave(proj, { ...run, state: 'going', why: undefined, item: undefined, done: [...run.done, run.item] });
      if (!waiting) await this.runNext(proj);
    } else {
      const why = this.turnOk.get(k) === false ? 'The turn was stopped or failed.' : blocked ? `The agent could not finish the item: ${blocked[1].replace(/[*`_]+$/, '').trim() || 'it did not say why'}` : 'The turn ended without the agent saying the item is finished; it may be asking you something.';
      if (run.state === 'going' && blocked) await updateWork(root, run.item, { note: why }).catch(() => undefined);
      await this.runSave(proj, { ...run, state: 'paused', why });
    }
    this.workChanged(proj);
  }

  // ---------- What a session is seen doing, and the report it owes ----------

  private watches = new Map<string, TurnWatch>();
  /** Sessions started while the project had no queue, and so without the tools and the asking that go with one. */
  private bare = new Set<string>();

  /** A session that began before the project had a queue is let go while it is idle; its next message carries it on with what it lacked. */
  private freshen(proj: string, tab: string): void {
    const k = key(proj, tab);
    const a = this.agents.get(k);
    if (!this.bare.has(k) || !a?.alive || a.busy || this.queue.get(k)?.length) return;
    a.close();
  }
  /** Tabs whose agent is answering a request for a report: what it says is kept out of the conversation. */
  private asides = new Map<string, { item: number; text: string }>();
  /** How each tab's last turn ended. */
  private turnOk = new Map<string, boolean>();
  /** What each item's progress came to when its tab's last turn was over. */
  private progressSeen = new Map<string, string>();
  private activityTold = new Map<string, number>();

  private watchOf(k: string): TurnWatch {
    let w = this.watches.get(k);
    if (!w) this.watches.set(k, (w = new TurnWatch()));
    return w;
  }

  /** The Tasks tabs hear that an agent is at something, but not of every single call: at once, then every few seconds, the last call included. */
  private activityTick(proj: string): void {
    const wait = 5000 - (Date.now() - (this.activityTold.get(proj) ?? 0));
    if (wait > 0) {
      if (!this.activityLater.has(proj)) {
        const t = setTimeout(() => {
          this.activityLater.delete(proj);
          this.activityTick(proj);
        }, wait);
        t.unref();
        this.activityLater.set(proj, t);
      }
      return;
    }
    this.activityTold.set(proj, Date.now());
    this.broadcast({ type: 'workChanged', proj });
  }
  private activityLater = new Map<string, NodeJS.Timeout>();

  /** Something an agent reported while it answers a request for a report. True: it is not for the conversation. */
  private asideEvent(k: string, body: ClaudeEventBody): boolean {
    const a = this.asides.get(k);
    if (!a) return false;
    if (body.k === 'tool') return false;
    if (body.k === 'text' && !body.parent) a.text += `${body.text}\n`;
    return true;
  }

  /**
   * The item of a tab whose agent owes a word on where it stands: it began on the item and nothing
   * is recorded yet, its turn ends with steps open and nothing recorded meanwhile, or it has worked
   * for a while since the last record. `telling`: asked in the middle of a turn, which is answered
   * yes only once in a while.
   */
  private async owed(proj: string, tab: string, telling = false): Promise<{ item: WorkItem; minutes: number; starting: boolean; now?: boolean } | undefined> {
    const k = key(proj, tab);
    const watch = this.watches.get(k);
    const now = Date.now();
    // Asked after every tool call: nothing is read while it cannot be due, nor again right after a no.
    const wanted = telling && this.askNow.has(k);
    if (!watch || (telling && !wanted && (watch.worked() < START_AFTER || now < (this.owedNot.get(k) ?? 0)))) return undefined;
    const no = () => {
      if (telling) this.owedNot.set(k, now + 10_000);
      return undefined;
    };
    const root = this.project(proj).root;
    const settings = await readSettings(root);
    if (!settings.report && !wanted) return no();
    const after = settings.reportAfter * 60_000;
    // The one being done, before one that waits to be looked at.
    const mine = (await listWork(root)).filter((w) => w.tab === tab && (w.status === 'doing' || w.status === 'review'));
    const item = mine.find((w) => w.status === 'doing') ?? mine[0];
    if (!item) return no();
    // Written in the file by the agent itself meanwhile.
    if (item.progress && this.progressSeen.has(`${proj}#${item.id}`) && progressSum(item.progress) !== this.progressSeen.get(`${proj}#${item.id}`)) {
      this.progressSeen.set(`${proj}#${item.id}`, progressSum(item.progress));
      watch.recorded();
      return no();
    }
    const steps = item.progress?.steps ?? [];
    const starting = !steps.length && !item.progress?.standing;
    if (wanted) {
      this.askNow.delete(k);
      watch.tell(0, now);
      return { item, minutes: Math.round(watch.worked() / 60_000), starting: false, now: true };
    }
    if (telling) {
      if (!(starting ? watch.tell(Math.min(START_AFTER, after), now, after) : watch.tell(after, now))) return no();
    } else if (watch.recordedNow || !(starting || steps.some((s) => !s.done) || watch.worked() >= after)) return undefined;
    return { item, minutes: Math.round(watch.worked() / 60_000), starting };
  }
  private owedNot = new Map<string, number>();

  /** For an agent that can be told in the middle of a turn and held at the end of one: what it is to do, if anything. */
  private async owedNow(proj: string, tab: string, when: 'during' | 'end'): Promise<string | undefined> {
    if (when === 'during') {
      const due = await this.owed(proj, tab, true);
      return due ? (due.starting ? startAsk(due.item) : tellAsk(due.item, due.minutes, due.now)) : undefined;
    }
    if (!this.watches.get(key(proj, tab))?.changing) return undefined;
    const due = await this.owed(proj, tab);
    return due ? holdAsk(due.item) : undefined;
  }

  /**
   * Looks at what git shows changed in a tab's checkout since its turn began. The calls an agent
   * is seen making say which files it edits, but not which ones its shell commands change, and
   * some agents change files in no other way. Looked at every so often, and only once the turn
   * has run a command.
   */
  private seeChanged(proj: string, tab: string): void {
    const k = key(proj, tab);
    const w = this.watches.get(k);
    const base = this.turnBase.get(k);
    const since = w?.view()?.since;
    if (!w?.shell || !base || this.seeing.has(k) || Date.now() - (this.sawAt.get(k) ?? 0) < 15_000) return;
    this.seeing.add(k);
    void base
      .then(async (was) => {
        const t = this.tabCache.get(k) ?? this.store.getTab(proj, tab);
        if (!was || !t) return;
        const now = await gitSnapshot(t.tree ?? t.cwd);
        if (!now || now.root !== was.root || now.tree === was.tree) return;
        this.sawChanged(proj, tab, since, was.root, await gitRange(was.root, was.tree, now.tree), false);
      })
      .catch(() => undefined)
      .finally(() => {
        this.seeing.delete(k);
        this.sawAt.set(k, Date.now());
      });
  }
  private seeing = new Set<string>();
  private sawAt = new Map<string, number>();

  /** Adds the files git shows changed to what is seen of the turn; `over`: the turn has ended. */
  private sawChanged(proj: string, tab: string, since: number | undefined, root: string, files: { path: string }[], over: boolean): void {
    const k = key(proj, tab);
    const w = this.watches.get(k);
    const t = this.tabCache.get(k) ?? this.store.getTab(proj, tab);
    const seen = w?.view();
    if (!w || !t || !seen || since === undefined) return;
    const dir = t.tree ?? t.cwd;
    const have = new Set(seen.files.map((f) => canon(resolve(dir, f))));
    // The queue's own files are bookkeeping, not what the turn was for.
    const paths = files.map((f) => resolve(root, f.path)).filter((p) => !p.includes(`${sep}.lightshell${sep}`) && !have.has(canon(p)));
    if (!paths.length) return;
    const first = w.found(since, paths);
    if (first && !over) this.wroteFirst(proj, tab, first);
    this.activityTick(proj);
  }

  /**
   * An agent's turn is over. One that changed things and said nothing of where its item stands is
   * asked, outside the conversation; the answer is written to the item.
   */
  private async afterTurn(proj: string, tab: string): Promise<void> {
    const k = key(proj, tab);
    try {
      const root = this.project(proj).root;
      const aside = this.asides.get(k);
      if (aside) {
        this.asides.delete(k);
        this.watches.get(k)?.end();
        const progress = parseReport(aside.text);
        if (progress) {
          await updateWork(root, aside.item, { report: progress });
          this.watches.get(k)?.recorded();
        }
        else await updateWork(root, aside.item, { note: 'Asked where the work stands, the agent gave no answer that could be recorded.' });
        this.workChanged(proj);
      } else {
        const changing = this.watches.get(k)?.changing ?? 0;
        const t = this.tabCache.get(k) ?? this.tab(proj, tab);
        const kind = this.kindOf(t);
        const a = this.agents.get(k);
        if (changing && this.turnOk.get(k) && !kind.reports && !this.held && !this.stopping && a?.alive && !a.busy && !this.queue.get(k)?.length) {
          const first = (await this.owed(proj, tab))?.item;
          // Nothing started meanwhile.
          if (first && a.alive && !a.busy && !this.queue.get(k)?.length && !this.asides.has(k)) {
            this.watches.get(k)?.end();
            this.asides.set(k, { item: first.id, text: '' });
            this.agentUsed.set(k, Date.now());
            a.send(reportAsk(first), []);
            this.mark(k, true);
            this.announce();
            return;
          }
        }
        this.watches.get(k)?.end();
        this.broadcast({ type: 'workChanged', proj });
      }
      for (const w of await listWork(root)) {
        if (w.tab !== tab) continue;
        const sum = progressSum(w.progress);
        const had = this.progressSeen.get(`${proj}#${w.id}`);
        if (had !== undefined && had !== sum) this.watches.get(k)?.recorded();
        this.progressSeen.set(`${proj}#${w.id}`, sum);
      }
    } catch {
      this.asides.delete(k); // the project or the tab is gone
    }
    this.askNow.delete(k);
    await this.runTurnEnded(proj, tab).catch(() => undefined);
    this.drain(proj, tab);
  }

  /** The queue as an agent working in the project gets it. */
  private workFor(proj: string, tab?: string): WorkApi | undefined {
    const root = this.project(proj).root;
    // A project with no queue yet gets the tools too: the first plan or item written in a session starts one.
    const empty = !existsSync(join(root, WORK_DIR)) && !existsSync(join(root, PLAN_DIR));
    const told = <T>(x: T): T => {
      this.workChanged(proj);
      return x;
    };
    return {
      list: () => listWork(root),
      plans: () => listPlans(root),
      add: async (item) => {
        // Said with the item: who found it, and while at what.
        const t = tab ? this.store.getTab(proj, tab) : undefined;
        const at = tab ? (await listWork(root)).find((w) => w.tab === tab && w.status === 'doing') : undefined;
        return told(await addWork(root, { ...item, plan: item.plan ?? undefined, note: `Added by ${t ? `${this.kindOf(t).name} in the tab “${t.title}”` : 'an agent'}${at ? ` while at item ${at.id}` : ''}.` }));
      },
      note: (n, text) => updateWork(root, n, { note: text }).then(told),
      progress: async (n, progress) => {
        // Recording how an item goes is working on it: an item nobody has becomes this session's, so the Tasks tab shows it as being done.
        if (tab) {
          const had = (await listWork(root)).find((w) => w.id === n);
          if (had && had.status !== 'done' && had.tab !== tab && (had.status === 'todo' || !had.tab || !this.store.getTab(proj, had.tab))) await this.giveItem(proj, n, tab);
        }
        return updateWork(root, n, { report: progress }).then((w) => {
          if (tab) {
            this.watches.get(key(proj, tab))?.recorded();
            this.progressSeen.set(`${proj}#${n}`, progressSum(w.progress));
          }
          return told(w);
        });
      },
      brief: (what) => workBrief(root, what),
      ...(tab
        ? {
            take: async (n?: number, fresh?: { title: string; body?: string }) => {
              if (fresh) {
                const t = this.tab(proj, tab);
                const made = await addWork(root, { title: fresh.title, body: fresh.body || this.lastAsked.get(key(proj, tab)), plan: t.plan, note: `Made from what was asked in the tab “${t.title}”.` });
                this.lastAsked.delete(key(proj, tab));
                told(await this.giveItem(proj, made.id, tab));
                return `It is item ${made.id} of the work queue (${made.file}), marked as being done by this session. Record its progress with the progress tool: the steps as soon as you know them, and again when it is finished.`;
              }
              const want = n === undefined ? await this.nextItem(root, undefined) : (await listWork(root)).find((w) => w.id === n);
              if (!want) throw new Error(n === undefined ? 'Nothing in the queue is to do.' : `There is no item ${n} in the work queue.`);
              if (want.status === 'done') throw new Error(`Item ${want.id} is done.`);
              const text = await workBrief(root, { item: want.id });
              told(await this.giveItem(proj, want.id, tab));
              return text;
            },
          }
        : {}),
      ...(tab ? { owed: (when: 'during' | 'end') => this.owedNow(proj, tab, when), planned: (text: string) => this.planApproved(proj, tab, text) } : {}),
      found: foundPolicy(root),
      empty,
      plan: async (from) => {
        const status = from.status === 'active' || from.status === 'paused' || from.status === 'done' ? from.status : undefined;
        const p = from.name ? await updatePlan(root, from.name, { title: from.title, body: from.body, status }) : await addPlan(root, { title: String(from.title ?? ''), body: from.body });
        if (tab) await this.onPlan(proj, tab, p.id);
        return told(p);
      },
    };
  }

  // ---------- the backend on XCiteDB, and publishing ----------

  /** Where the project is in another checkout: it may be a folder inside its repository. */
  private inTree(root: string, tree: string): string {
    for (let at = root; dirname(at) !== at; at = dirname(at)) if (existsSync(join(at, '.git'))) return join(tree, relative(at, root));
    return tree;
  }

  /** The project's folder in the checkout that a folder is in; the main one when it is in none. */
  private async backendDir(proj: string, at?: string): Promise<string> {
    const { root } = this.project(proj);
    if (!at || resolve(at) === root) return root;
    const trees = await this.treesOf(proj);
    const tree = checkoutOf(trees, resolve(at));
    return !tree || !existsSync(tree) || tree === checkoutOf(trees, root) ? root : this.inTree(root, tree);
  }

  /** Makes a checkout a sandbox and brings its functions and rules there. */
  private async giveBox(proj: string, dir: string): Promise<string | undefined> {
    const { root } = this.project(proj);
    let note = await giveBox(root, dir);
    if (hasBundle(dir)) await applyToBox(root, dir).catch((err: Error) => (note = `${note ? `${note} ` : ''}Its functions and rules were not brought there: ${err.message}`));
    this.broadcast({ type: 'backendChanged', proj });
    return note;
  }

  /** What an agent's tools for the backend do: always in the checkout the agent works in then. */
  private backendFor(proj: string, tab: string): BackendApi | undefined {
    const { root } = this.project(proj);
    if (!hasKeys(root)) return undefined;
    const here = () => {
      const t = this.tab(proj, tab);
      return this.backendDir(proj, t.tree ?? t.cwd);
    };
    let dir = root;
    void here().then((d) => (dir = d), () => undefined);
    return {
      state: () => stateOf(root, dir),
      compare: async () => compare(root, (dir = await here())),
      diff: async (id, where) => {
        const d = await cpDiff(root, await here(), id, where);
        return [...d.files.map((f) => `${f.name} (- what ${where} has, + the files)\n${f.diff}`), d.note].filter(Boolean).join('\n\n').slice(0, 60_000);
      },
      data: async (path) => {
        const at = await here();
        const p = `/${path.replace(/^\/+|\/+$/g, '')}`;
        const inside = await folderOf(root, at, 'sandbox', p);
        const doc = p === '/' ? undefined : await docOf(root, at, 'sandbox', p).catch((err: unknown) => {
          if (inside.length) return undefined;
          throw err;
        });
        return [doc?.slice(0, 20_000), inside.length ? `In ${p}:\n${inside.map((f) => `- ${f.path}${f.kids ? '/' : ''}`).join('\n')}` : ''].filter(Boolean).join('\n\n') || 'Nothing is there.';
      },
      runs: async (fn) => runsOf(root, await here(), 'sandbox', fn),
      tryOut: async (fn, input, person) => tryOut(await here(), fn, input, person),
      check: async () => checkAccess(await here()),
      apply: async () => {
        const got = await applyToBox(root, await here());
        this.broadcast({ type: 'backendChanged', proj });
        return got;
      },
      viewAs: async (person) => this.browserAs(proj, await this.browserTabFor(proj), await here(), person),
      liveErrors: () => liveErrors(root),
      wrong: async () => wrongOf(root, await here(), 'sandbox'),
      why: async (o) => whyOf(root, await here(), 'sandbox', o),
      runTests: async (fn) => {
        const at = await here();
        const calls = (await callsOf(root, at)).calls.filter((c) => !fn || c.fn === fn);
        return calls.length ? { calls, results: await runCalls(root, at, { ids: calls.map((c) => c.id) }) } : { calls, results: [] };
      },
    };
  }

  /** Answers about the backend of one of the project's checkouts. */
  async backend(proj: string, id: number, where: string | undefined, ask: BackendAsk): Promise<ServerMsg> {
    const answer = (a: Partial<BackendAnswer>): ServerMsg => ({ type: 'backendAnswer', id, ok: true, ...a });
    try {
      const { root } = this.project(proj);
      const dir = await this.backendDir(proj, where);
      const from = 'where' in ask && ask.where === 'live' ? 'live' : 'sandbox';
      switch (ask.q) {
        case 'state':
          break;
        case 'box': {
          const note = await this.giveBox(proj, dir);
          return answer({ note, state: this.backendState(root, dir) });
        }
        case 'compare':
          return answer({ view: await compare(root, dir) });
        case 'functions':
          return answer({ functions: await functionsOf(root, dir, from) });
        case 'part':
          return answer({ part: await part(root, dir, String(ask.id)) });
        case 'diff':
          return answer({ diff: await cpDiff(root, dir, String(ask.id), from) });
        case 'savePart':
          savePart(dir, String(ask.path), String(ask.text), String(ask.hash));
          this.broadcast({ type: 'backendChanged', proj });
          return answer({});
        case 'take': {
          const files = await take(root, dir, String(ask.id), from);
          this.broadcast({ type: 'backendChanged', proj });
          return answer({ note: `Changed ${files.join(' and ')}.` });
        }
        case 'deploy': {
          const got = await (from === 'live' ? deploy(root, dir, 'live', { planHash: ask.planHash ? String(ask.planHash) : undefined, prune: ask.prune === true, secrets: ask.secrets === true }) : applyToBox(root, dir));
          this.broadcast({ type: 'backendChanged', proj });
          return answer({ changes: got.changes, note: got.refused.length ? `XCiteDB refused some of it:\n${got.refused.join('\n')}` : undefined });
        }
        case 'secrets':
          return answer({ secrets: await secrets(root, dir) });
        case 'setSecret':
          await setSecret(root, dir, from, String(ask.id), ask.value === null ? null : String(ask.value));
          return answer({ secrets: await secrets(root, dir) });
        case 'liveKey':
          await giveLiveKey(root, String(ask.key ?? ''), String(ask.url ?? ''));
          this.broadcast({ type: 'backendChanged', proj });
          return answer({ state: this.backendState(root, dir) });
        case 'runs':
          return answer({ runs: await runsOf(root, dir, from, String(ask.name)) });
        case 'try': {
          const got = await tryOut(dir, String(ask.name), String(ask.input ?? ''), ask.person ? String(ask.person) : undefined);
          return answer({ text: got.text, runs: [got.run] });
        }
        case 'tryCopy': {
          const got = await tryCopy(root, dir, String(ask.name), String(ask.input ?? ''), ask.person ? String(ask.person) : undefined, ask.code === 'files' ? 'files' : 'live');
          return answer({ text: got.text, runs: [got.run], note: got.note });
        }
        case 'wrong':
          return answer({ wrong: await wrongOf(root, dir, from) });
        case 'why':
          return answer({ why: await whyOf(root, dir, from, { person: ask.person ? String(ask.person) : undefined, path: String(ask.path), action: (['read', 'write', 'delete', 'list'] as const).find((a) => a === ask.action) ?? 'read', reason: ask.reason ? String(ask.reason) : undefined }) });
        case 'versions':
          return answer({ versions: await versions(root, dir, from, String(ask.name)) });
        case 'versionDiff':
          return answer({ diff: await versionDiff(root, dir, from, String(ask.name), Number(ask.n)) });
        case 'goBack':
          await goBack(root, dir, from, String(ask.name), Number(ask.n));
          this.broadcast({ type: 'backendChanged', proj });
          return answer({ versions: await versions(root, dir, from, String(ask.name)) });
        case 'calls':
          return answer({ calls: await callsOf(root, dir) });
        case 'runCalls':
          return answer({ results: await runCalls(root, dir, { ids: Array.isArray(ask.ids) ? ask.ids.map(String) : undefined, record: ask.record === true }) });
        case 'keepCall': {
          const note = await keepCall(root, dir, { name: String(ask.name), fn: String(ask.fn), person: ask.person ? String(ask.person) : undefined, input: String(ask.input ?? ''), needs: Array.isArray(ask.needs) ? ask.needs.map(String) : [], outside: ask.outside ? String(ask.outside) : undefined, expect: ask.expect === 'fails' || ask.expect === 'works' ? ask.expect : 'answer' });
          this.broadcast({ type: 'backendChanged', proj });
          return answer({ note });
        }
        case 'dropCall':
          dropCall(dir, String(ask.id));
          return answer({ calls: await callsOf(root, dir) });
        case 'forgetAnswers':
          await forgetAnswers(root, dir);
          return answer({ calls: await callsOf(root, dir) });
        case 'putProfile':
          await putProfile(root, dir, String(ask.name));
          this.broadcast({ type: 'backendChanged', proj });
          return answer({ calls: await callsOf(root, dir) });
        case 'check':
          return answer({ check: await checkAccess(dir) });
        case 'changed': {
          const files = Array.isArray(ask.files) ? ask.files.map((f) => ({ path: String(f?.path), status: String(f?.status ?? '') })) : undefined;
          const sum = await gitSummary(dir);
          return answer({ changes: changesOf(sum.root, files ?? sum.files) });
        }
        case 'problems': {
          const k = key(proj, String(ask.tab));
          return answer({ problems: this.browser.has(k) ? (await this.page(proj, String(ask.tab))).watch.list : [] });
        }
        case 'person':
          return answer({ note: await this.browserAs(proj, String(ask.tab), dir, ask.person === null ? null : String(ask.person)) });
        case 'signIn': {
          const page = await this.page(proj, String(ask.tab));
          const who = boxOf(dir)?.people.find((p) => p.name === page.state.person);
          if (!who) throw new Error('The Browser tab is not shown as a test person of this checkout.');
          return answer({ note: await this.signIn(page, who) });
        }
        case 'health':
          return answer({ health: await health(root) });
        case 'publishLook':
          return answer({ look: await look(root, dir, (await readSettings(root)).test ?? guessTest(root)) });
        case 'publish': {
          const run = publish(root, dir, { name: String(ask.name ?? ''), planHash: ask.planHash ? String(ask.planHash) : undefined, test: (await readSettings(root)).test ?? guessTest(root) });
          return answer({ run });
        }
        case 'publishRun':
          return answer({ run: publishRun(root) });
        case 'publishUndo': {
          const to = await undo(root);
          this.broadcast({ type: 'backendChanged', proj });
          return answer({ note: `The site is as it was on ${new Date(to.at).toLocaleString()}. The backend was not changed back.` });
        }
        default:
          throw new Error('unknown question');
      }
      return answer({ state: this.backendState(root, dir) });
    } catch (err) {
      return { type: 'backendAnswer', id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private backendState(root: string, dir: string): BackendState {
    const last = publishedOf(root);
    return { ...stateOf(root, dir), site: !!last || isSite(dir) || undefined, published: last && { url: last.url, at: last.at } };
  }

  /** The user's XCiteDB account, and connecting a project to it. */
  async xcite(proj: string, id: number, ask: XciteAsk): Promise<ServerMsg> {
    try {
      const { root } = this.project(proj);
      let more: Partial<Extract<ServerMsg, { type: 'xciteAnswer' }>> = {};
      switch (ask.q) {
        case 'state':
          break;
        case 'signIn':
          more.need = await xciteSignIn(String(ask.email ?? ''), String(ask.password ?? ''));
          break;
        case 'code':
          await xciteCode(String(ask.code ?? ''));
          break;
        case 'signUp':
          more = await xciteSignUp(String(ask.email ?? ''), String(ask.password ?? ''), String(ask.org ?? ''));
          break;
        case 'resend':
          await xciteResend(String(ask.email ?? ''));
          return { type: 'xciteAnswer', id, ok: true };
        case 'signOut':
          await xciteSignOut();
          break;
        case 'connect':
          more.made = await xciteConnect(root, String(ask.name ?? ''), ask.org === undefined ? undefined : String(ask.org), ask.newOrg === undefined ? undefined : String(ask.newOrg));
          this.broadcast({ type: 'backendChanged', proj });
          return { type: 'xciteAnswer', id, ok: true, ...more };
        default:
          throw new Error('unknown question');
      }
      return { type: 'xciteAnswer', id, ok: true, ...more, state: more.need ? undefined : await xciteState(root) };
    } catch (err) {
      return { type: 'xciteAnswer', id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async gh(proj: string | undefined, tab: string | undefined, id: number, ask: GhAsk): Promise<ServerMsg> {
    const answer = (rest: Partial<Extract<ServerMsg, { type: 'ghAnswer' }>>): ServerMsg => ({ type: 'ghAnswer', id, ok: true, ...rest });
    try {
      if (ask.q === 'account') return answer({ account: await ghAccount(homedir(), true) });
      if (!proj) throw new Error('no such project');
      const dir = this.gitDir(proj, tab);
      switch (ask.q) {
        case 'issues':
          return answer({ issues: await ghIssues(dir, ask.open !== false, ask.search === undefined ? undefined : String(ask.search)) });
        case 'issue':
          return answer({ issue: await ghIssue(dir, ask.number) });
        case 'issueCreate': {
          const made = await ghIssueCreate(dir, String(ask.title ?? ''), String(ask.body ?? ''));
          return answer({ url: made.url, issue: made.number ? await ghIssue(dir, made.number) : undefined });
        }
        case 'issueComment':
          await ghIssueComment(dir, ask.number, String(ask.body ?? ''));
          return answer({ issue: await ghIssue(dir, ask.number) });
        case 'issueState':
          await ghIssueState(dir, ask.number, !!ask.open);
          return answer({ issue: await ghIssue(dir, ask.number) });
        case 'pull':
          return answer({ pull: await ghPull(dir) });
        case 'pulls':
          return answer({ pulls: await ghPulls(dir, ask.open !== false) });
        case 'pullView':
          return answer({ pullDetail: await ghPullView(dir, ask.number) });
        case 'pullDiff':
          return answer(await ghPullDiff(dir, ask.number));
        case 'pullLog':
          return answer({ log: await ghPullLog(dir, ask.number) });
        case 'pullComment':
          await ghPullComment(dir, ask.number, String(ask.body ?? ''));
          return answer({ pullDetail: await ghPullView(dir, ask.number) });
        case 'pullMerge':
          await ghPullMerge(dir, ask.number, ask.how);
          return answer({ pullDetail: await ghPullView(dir, ask.number) });
        case 'pullCheckout':
          await ghPullCheckout(dir, ask.number);
          this.worktreesChanged(proj);
          return answer({});
        case 'pullCreate': {
          const sum = await gitSummary(dir);
          if (!sum.branch || sum.branch === sum.defaultBranch) throw new Error(`A pull request asks to merge a branch into ${sum.defaultBranch ?? 'the main one'}. Make a branch for your work first.`);
          // GitHub can only show what it has.
          if (!sum.upstream || sum.gone || sum.ahead) await gitPush(dir);
          // A branch made for an issue says so in its name.
          const issue = Number(/^issue-(\d+)(?:-|$)/.exec(sum.branch)?.[1] ?? 0);
          const url = await ghPullCreate(dir, !!ask.draft, issue || undefined);
          return answer({ url, pull: await ghPull(dir).catch(() => null) });
        }
        case 'runs':
          return answer({ runs: await ghRuns(dir, { branch: ask.branch, workflow: ask.workflow }) });
        case 'run':
          return answer({ run: await ghRun(dir, ask.id) });
        case 'runLog':
          return answer({ log: await ghRunLog(dir, ask.id, ask.job) });
        case 'runRerun':
          await ghRunRerun(dir, ask.id, !!ask.failed);
          return answer({ run: await ghRun(dir, ask.id) });
        case 'runCancel':
          await ghRunCancel(dir, ask.id);
          return answer({ run: await ghRun(dir, ask.id) });
        case 'workflows':
          return answer({ workflows: await ghWorkflows(dir) });
        case 'workflowFile':
          return answer({ text: await ghWorkflowFile(dir, String(ask.path ?? ''), ask.ref === undefined ? undefined : String(ask.ref)) });
        case 'workflowRun':
          await ghWorkflowRun(dir, ask.workflow, String(ask.ref ?? ''), ask.inputs && typeof ask.inputs === 'object' ? ask.inputs : {});
          return answer({});
        default:
          throw new Error('unknown GitHub question');
      }
    } catch (err) {
      return answer({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  async gitDiff(proj: string, tab: string, path: string): Promise<ServerMsg> {
    const t = this.tab(proj, tab);
    try {
      return { type: 'gitDiff', proj, tab, path, ...(await gitDiff(t.cwd, path)) };
    } catch (err) {
      return { type: 'gitDiff', proj, tab, path, diff: '', clipped: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ---------- Files tabs ----------

  /** Says of each listed file and folder whether git sees changes in it. */
  private async markChanged(list: { path: string; entries: { path: string; dir: boolean; git?: string }[] }): Promise<boolean> {
    if (!list.path) return false;
    const sum = await gitSummary(list.path);
    if (!sum.files.length) return true;
    const status = new Map(sum.files.map((f) => [f.path, f.status]));
    const changed = [...status.keys()];
    for (const e of list.entries) {
      const rel = gitRel(sum.root, e.path);
      if (!rel) continue;
      if (e.dir) {
        if (changed.some((p) => p.startsWith(`${rel}/`))) e.git = 'M';
      } else if (status.has(rel)) e.git = status.get(rel);
    }
    return true;
  }

  async fsList(proj: string, tab: string, path?: string): Promise<ServerMsg> {
    const t = this.tab(proj, tab);
    if (t.type !== 'files') throw new Error('not a Files tab');
    const want = path ?? t.cwd;
    try {
      const list = await listDir(want);
      const repo = await this.markChanged(list).catch(() => false);
      if (list.path !== t.cwd) {
        const cur = this.tab(proj, tab);
        await this.saveTab({ ...cur, cwd: list.path });
        this.announce();
      }
      return { type: 'fsList', proj, tab, ...list, repo };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return { type: 'fsList', proj, tab, path: want, parent: null, entries: [], truncated: false, error };
    }
  }

  async fsOpen(proj: string, tab: string, path: string | null): Promise<ServerMsg> {
    const t = this.tab(proj, tab);
    if (t.type !== 'files') throw new Error('not a Files tab');
    let file = null;
    let error: string | undefined;
    if (path !== null) {
      try {
        file = await describeFile(String(path));
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    if ((file?.path ?? undefined) !== t.file) {
      const cur = this.tab(proj, tab);
      await this.saveTab({ ...cur, file: file?.path });
      this.announce();
    }
    return { type: 'fsFile', proj, tab, file, error };
  }

  /** Shows a path in the project's Files tab, creating the tab when there is none. */
  async fsReveal(proj: string, path: string, base?: string, from?: string, command?: string): Promise<ServerMsg[]> {
    const p = this.project(proj);
    const fromTab = from ? (this.tabCache.get(key(proj, from)) ?? this.store.getTab(proj, from)) : undefined;
    const bases = [base ?? '', fromTab?.cwd ?? '', p.root].filter(Boolean);
    // Words of the command that may name the folder its output is about.
    const words = (command ?? '').slice(0, 2000).split(/\s+/).filter((w) => w && !w.startsWith('-')).slice(1, 9);
    const named = words.flatMap((w) => bases.slice(0, 2).map((b) => resolve(b, w.replace(/^["']|["']$/g, ''))));
    const found = await resolvePath(path, [...bases, ...named]);
    const tabs = new Map(this.store.listTabs(proj).map((t) => [t.id, t]));
    const existing = p.tabOrder.map((id) => tabs.get(id)).find((t) => t?.type === 'files');
    const tab = (existing ?? (await this.createTab(proj, undefined, 'files'))).id;
    const out: ServerMsg[] = [await this.fsList(proj, tab, found.dir ? found.path : dirname(found.path))];
    if (!found.dir) out.push(await this.fsOpen(proj, tab, found.path));
    out.push({ type: 'fsRevealed', proj, tab });
    return out;
  }

  /** The project's tabs in the order they are shown. */
  private orderedTabs(proj: string): TabMeta[] {
    const tabs = new Map(this.store.listTabs(proj).map((t) => [t.id, this.tabCache.get(key(proj, t.id)) ?? t]));
    return this.project(proj).tabOrder.flatMap((id) => tabs.get(id) ?? []);
  }

  /** The Browser tab a clicked web address opens in: the project's first, or a new one. */
  async browserTabFor(proj: string): Promise<string> {
    return (this.orderedTabs(proj).find((t) => t.type === 'browser') ?? (await this.createTab(proj, undefined, 'browser'))).id;
  }

  /**
   * The shell tab a clicked command goes to: one that is not running anything, preferably in
   * the folder of the tab it was clicked in; a new one in that folder when every shell is busy.
   */
  async shellTabFor(proj: string, from?: string): Promise<string> {
    const cwd = from ? (this.tabCache.get(key(proj, from)) ?? this.store.getTab(proj, from))?.cwd : undefined;
    const idle = this.orderedTabs(proj).filter((t) => t.type === 'shell' && !this.isBusy(key(proj, t.id)));
    const tab = idle.find((t) => t.cwd === cwd) ?? idle[0];
    if (tab) return tab.id;
    return (await this.createTab(proj, undefined, 'shell', cwd && existsSync(cwd) ? cwd : undefined)).id;
  }

  async fsWrite(proj: string, tab: string, path: string, text: string, mtime?: number): Promise<ServerMsg> {
    if (this.tab(proj, tab).type !== 'files') throw new Error('not a Files tab');
    try {
      const outcome = await writeText(path, text, mtime);
      if (outcome === 'conflict') return { type: 'fsSaved', proj, tab, path, file: null, conflict: true };
      return { type: 'fsSaved', proj, tab, path, file: await describeFile(path) };
    } catch (err) {
      return { type: 'fsSaved', proj, tab, path, file: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ---------- Display tabs ----------

  /** The last command run in each project, until a window that it may have opened was shown to who ran it. */
  private windowFor = new Map<string, { viewer: Viewer; tab: string; run: Running; at: number }>();
  /** Projects a Display tab is being made for. */
  private makingDisplay = new Set<string>();
  /** Set when a screen could not be started for a shell: it is not tried before every command again. */
  private noShellScreen = false;

  /** The screen for what a shell is about to run, started when there is none. Without one the command runs all the same. */
  private async shellScreen(proj: string, size?: { width: number; height: number }): Promise<Screen | undefined> {
    const have = this.displays.get(proj);
    if (have || this.noShellScreen || !shellScreens()) return have;
    // On a small server a screen is had by opening a Display tab.
    if (LOW_MEMORY && (memoryLeft() ?? Infinity) < LOW_MEMORY && !this.store.listTabs(proj).some((t) => t.type === 'display')) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error('it took too long')), 4000)));
      const s = await Promise.race([this.startScreen(proj, size?.width || 1280, size?.height || 800), late]);
      return s;
    } catch (err) {
      this.noShellScreen = true;
      console.error(`Windows of programs run in shell tabs are not shown in Display tabs: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A window opened on a project's screen: there is a Display tab for it, and who ran the command is taken there. */
  private async windowOpened(proj: string): Promise<void> {
    if (this.stopping || this.makingDisplay.has(proj)) return;
    const w = this.windowFor.get(proj);
    this.makingDisplay.add(proj);
    try {
      const tab = this.store.listTabs(proj).find((t) => t.type === 'display') ?? (await this.createTab(proj, undefined, 'display'));
      if (!w || this.windowFor.get(proj) !== w) return;
      this.windowFor.delete(proj);
      // One started with & may take a moment after its command has ended.
      if (this.running.get(key(proj, w.tab)) === w.run || Date.now() - w.at < 15_000) w.viewer.send({ type: 'tabRevealed', proj, tab: tab.id, from: w.tab });
    } catch {
      /* the project is gone */
    } finally {
      this.makingDisplay.delete(proj);
    }
  }

  /** Starts showing a project's screen to a client. */
  displayOpen(viewer: Viewer, proj: string, tab: string): void {
    if (this.tab(proj, tab).type !== 'display') throw new Error('not a Display tab');
    let set = this.watchers.get(proj);
    if (!set) this.watchers.set(proj, (set = new Set()));
    set.add(viewer);
    const s = this.displays.get(proj);
    viewer.send({ type: 'displayState', proj, state: s?.state ?? null });
    if (!s) return;
    viewer.send({ type: 'displayFrame', proj, ...s.full() });
    s.watch(true);
  }

  /** Stops showing it: one project's, or every one when the client disconnects. */
  displayLeave(viewer: Viewer, proj?: string): void {
    for (const [p, set] of this.watchers) {
      if (proj !== undefined && p !== proj) continue;
      if (!set.delete(viewer) || set.size) continue;
      this.watchers.delete(p);
      this.displays.get(p)?.watch(false);
    }
  }

  async displayStart(proj: string, width: number, height: number): Promise<void> {
    this.project(proj);
    try {
      await this.startScreen(proj, width, height);
    } catch (err) {
      this.broadcast({ type: 'displayState', proj, state: null, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async startScreen(proj: string, width: number, height: number): Promise<Screen> {
    const watching = () => [...(this.watchers.get(proj) ?? [])];
    const had = this.displays.get(proj);
    const s = await this.displays.start(proj, width, height, {
      frame: (f) => {
        const msg: ServerMsg = { type: 'displayFrame', proj, ...f };
        for (const v of watching()) v.send(msg);
      },
      // A client on a slow link gets fewer pictures, not a growing line of old ones.
      busy: () => watching().some((v) => v.backlog() > 1_500_000),
      window: () => void this.windowOpened(proj),
      gone: (error) => {
        this.displays.stop(proj);
        if (!this.stopping) this.broadcast({ type: 'displayState', proj, state: null, error });
      },
    });
    // The project was put away or the server told to stop while it started.
    if (this.stopping || !this.store.getProject(proj) || this.store.getProject(proj)!.archived) {
      this.displays.stop(proj);
      throw new Error('the project is closed');
    }
    this.broadcast({ type: 'displayState', proj, state: s.state });
    if (had || !watching().length) return s;
    const full: ServerMsg = { type: 'displayFrame', proj, ...s.full() };
    for (const v of watching()) v.send(full);
    s.watch(true);
    return s;
  }

  displayStop(proj: string): void {
    if (!this.displays.get(proj)) return;
    this.displays.stop(proj);
    this.broadcast({ type: 'displayState', proj, state: null });
  }

  displayInput(proj: string, input: DisplayInput): void {
    if (!input || typeof input !== 'object') return;
    this.displays.get(proj)?.input(input);
  }

  /** For the checks: where the pointer is on a project's screen. */
  displayPointer(proj: string): Promise<{ x: number; y: number }> | undefined {
    return this.displays.get(proj)?.pointer();
  }

  // ---------- Browser tabs ----------

  /** The page behind a Browser tab, opened at the tab's last address when needed. */
  private page(proj: string, tab: string): Promise<BrowserPage> {
    const k = key(proj, tab);
    const t = this.tab(proj, tab);
    if (t.type !== 'browser') throw new Error('not a Browser tab');
    this.pageUsed.set(k, Date.now());
    return this.browser.open(k, this.pageEvents(proj, tab), t.url);
  }

  private pageEvents(proj: string, tab: string): PageEvents {
    const k = key(proj, tab);
    return {
      state: (state) => {
        this.broadcast({ type: 'browserState', proj, tab, state });
        const cur = this.tabCache.get(k) ?? this.store.getTab(proj, tab);
        if (cur && cur.url !== state.url && state.url !== 'about:blank' && !/^chrome-error:/.test(state.url)) {
          void this.saveTab({ ...cur, url: state.url }).then(() => this.announce());
        }
      },
      frame: (data, width, height) => {
        const msg: ServerMsg = { type: 'browserFrame', proj, tab, data, width, height };
        // A client on a slow link gets fewer frames, not a growing queue of old ones.
        for (const v of this.viewers.get(k) ?? []) if (v.backlog() < 1_500_000) v.send(msg);
      },
      gone: () => {
        if (!this.stopping) this.broadcast({ type: 'browserState', proj, tab, state: null });
      },
    };
  }

  /** Shows a Browser tab as a test person of a checkout's sandbox sees it, or as the ordinary browser again. */
  private async browserAs(proj: string, tab: string, dir: string, name: string | null): Promise<string> {
    const k = key(proj, tab);
    const box = boxOf(dir);
    if (name !== null && stateOf(this.project(proj).root, dir).own) throw new Error('This app uses the keys in its own files, not the sandbox, so the test people cannot sign in to it.');
    const who = name === null ? undefined : box?.people.find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (name !== null && !who) throw new Error(box ? `There is no test person called ${name}.` : 'There are no test people: this checkout has no sandbox.');
    // It has to be open for another to take its place.
    await this.page(proj, tab);
    const page = await this.browser.become(k, who && { id: `${box!.name}/${who.id}`, name: who.name }, this.pageEvents(proj, tab));
    this.broadcast({ type: 'browserState', proj, tab, state: page.state });
    const watching = this.viewers.get(k);
    if (watching?.size) {
      await page.startCast();
      const shot = await page.screenshot().catch(() => undefined);
      if (shot) for (const v of watching) v.send({ type: 'browserFrame', proj, tab, ...shot });
    }
    if (!who) return 'The Browser tab is the ordinary one again.';
    await page.settled();
    return this.signIn(page, who);
  }

  private async signIn(page: BrowserPage, who: { name: string; email: string; password: string }): Promise<string> {
    if (!(await page.signIn(who.email, who.password))) return `The Browser tab is ${who.name}'s now. No sign-in form is shown: open the page that has it, then sign in as ${who.name}.`;
    await page.settled();
    return `${who.name} was signed in with the page's form.`;
  }

  /** Starts streaming a Browser tab's page to a client. */
  async browserOpen(viewer: Viewer, proj: string, tab: string, width: number, height: number, scale?: number): Promise<void> {
    const k = key(proj, tab);
    let set = this.viewers.get(k);
    if (!set) this.viewers.set(k, (set = new Set()));
    set.add(viewer);
    try {
      let page = await this.page(proj, tab);
      for (let was; was !== page; page = await this.page(proj, tab)) {
        was = page;
        if (Number.isFinite(width) && Number.isFinite(height)) await page.resize(width, height, scale);
        await page.startCast();
        // Meanwhile another person's page may have taken its place.
      }
      viewer.send({ type: 'browserState', proj, tab, state: page.state });
      const shot = await page.screenshot();
      viewer.send({ type: 'browserFrame', proj, tab, ...shot });
    } catch (err) {
      set.delete(viewer);
      viewer.send({ type: 'browserState', proj, tab, state: null, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Stops streaming to a client: one tab, or every tab when the client disconnects. */
  browserLeave(viewer: Viewer, proj?: string, tab?: string): void {
    for (const [k, set] of this.viewers) {
      if (proj !== undefined && k !== key(proj, tab ?? '')) continue;
      if (!set.delete(viewer) || set.size) continue;
      this.viewers.delete(k);
      const [p, t] = k.split('#');
      // Nobody is looking; the page stays open but stops sending pictures.
      if (this.browser.has(k)) void this.page(p, t).then((page) => page.stopCast()).catch(() => undefined);
    }
  }

  async browserNav(proj: string, tab: string, url?: string, action?: string): Promise<void> {
    const page = await this.page(proj, tab);
    if (url !== undefined) await page.navigate(url);
    else if (action === 'back') await page.history(-1);
    else if (action === 'forward') await page.history(1);
    else if (action === 'reload') await page.reload();
    else if (action === 'stop') await page.stop();
  }

  async browserResize(proj: string, tab: string, width: number, height: number, scale?: number): Promise<void> {
    if (!Number.isFinite(width) || !Number.isFinite(height)) return;
    await (await this.page(proj, tab)).resize(width, height, scale);
  }

  /** Mouse, keyboard and pasted text from a client. Input for a page that is gone is dropped. */
  async browserInput(proj: string, tab: string, input: { mouse?: MouseInput; key?: KeyInput; text?: string }): Promise<void> {
    if (!this.browser.has(key(proj, tab))) return;
    const page = await this.page(proj, tab);
    if (input.mouse) await page.mouse(input.mouse);
    else if (input.key) await page.key(input.key);
    else if (input.text) await page.insertText(input.text.slice(0, 100_000));
  }

  /** The page Claude drives for a project: its first Browser tab, made when there is none. */
  private async browserFor(proj: string): Promise<BrowserPage> {
    const p = this.project(proj);
    const tabs = new Map(this.store.listTabs(proj).map((t) => [t.id, this.tabCache.get(key(proj, t.id)) ?? t]));
    const existing = p.tabOrder.map((id) => tabs.get(id)).find((t) => t?.type === 'browser');
    const tab = existing ?? (await this.createTab(proj, undefined, 'browser'));
    return this.page(proj, tab.id);
  }

  // ---------- Claude tabs ----------

  async claudeSend(proj: string, tab: string, text: string, images: ImageData[] = [], wait = false): Promise<void> {
    const kind = this.kindOf(this.tab(proj, tab));
    if (!Array.isArray(images)) throw new Error('images must be a list');
    if (images.length > MAX_IMAGES) throw new Error(`at most ${MAX_IMAGES} images per message`);
    images = images.map((i) => ({ mime: String(i?.mime), data: String(i?.data ?? '') }));
    for (const i of images) {
      if (!IMAGE_TYPES.has(i.mime)) throw new Error(`unsupported image type: ${i.mime}`);
      if (!i.data || i.data.length > MAX_IMAGE_CHARS) throw new Error('an image is empty or larger than 5 MB');
    }
    if (images.length && !kind.images) throw new Error(`${kind.name} does not take pictures`);
    if (!text.trim() && !images.length) return;
    if (await this.ownCommand(proj, tab, kind, text, images)) return;
    const k = key(proj, tab);
    // Sent on in spite of the question about the sign-in: tried again as things are now.
    this.signinOver(proj, tab, 'old');
    const a = this.agent(proj, tab);
    if (a.busy || this.held || this.queue.get(k)?.length) {
      this.queue.set(k, [...(this.queue.get(k) ?? []), { id: ++this.queueId, text, images, ...(wait ? { wait } : {}) }]);
      this.hand(proj, tab, a);
      this.announceQueue(proj, tab);
      if (!a.busy) this.drain(proj, tab);
      return;
    }
    this.deliver(proj, tab, a, text, images);
  }

  claudeUnqueue(proj: string, tab: string, id: number): void {
    const k = key(proj, tab);
    const q = this.queue.get(k);
    // One the agent already has cannot be taken back.
    if (!q?.some((m) => m.id === id && !m.handed)) return;
    this.queue.set(k, q.filter((m) => m.id !== id));
    this.announceQueue(proj, tab);
  }

  claudeAnswer(proj: string, tab: string, id: string, answers: Record<string, string>): void {
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw new Error('answers must be an object');
    const clean: Record<string, string> = {};
    for (const [q, a] of Object.entries(answers)) clean[q] = String(a).slice(0, 4000);
    if (!this.agents.get(key(proj, tab))?.answer?.(id, clean)) {
      throw new Error('this question is no longer waiting for an answer');
    }
  }

  claudeImage(proj: string, tab: string, seq: number, n: number): ServerMsg {
    this.tab(proj, tab);
    return { type: 'claudeImage', proj, tab, seq, n, image: this.store.getImage(proj, tab, seq, n) ?? null };
  }

  /** Puts what the user said in the conversation. */
  private said(proj: string, tab: string, text: string, images: ImageData[]): void {
    this.watchOf(key(proj, tab)).ask(text);
    // What the user last asked for here, should it turn out to be work nobody put in the queue.
    if (text.trim() && !text.startsWith('/') && !text.startsWith('(From lightshell') && !/^Please (work on item|carry on with the plan)/.test(text)) this.lastAsked.set(key(proj, tab), text);
    const e = this.addEvent(proj, tab, {
      k: 'user',
      text,
      images: images.length
        ? images.map((i) => ({ mime: i.mime, bytes: Math.floor((i.data.length * 3) / 4) }))
        : undefined,
    });
    if (e) images.forEach((img, n) => this.store.putImage(proj, tab, e.seq, n, img));
  }

  /**
   * Gives a working agent the waiting messages, in order, to read at its next step. An agent
   * that cannot take one leaves it and those after it to wait for the turn to end.
   */
  private hand(proj: string, tab: string, a: AgentSession): void {
    // What it is asked meanwhile is not the user's: their message waits for that to end.
    if (this.asides.has(key(proj, tab))) return;
    for (const m of this.queue.get(key(proj, tab)) ?? []) {
      if (m.handed) continue;
      if (m.wait || !a.busy || !a.steer?.(m.id, m.text, m.images)) return;
      m.handed = true;
    }
  }

  /** The agent read a message it was handed: it goes where it was read in the conversation. */
  private taken(proj: string, tab: string, id: number): void {
    const k = key(proj, tab);
    const q = this.queue.get(k);
    const m = q?.find((x) => x.id === id && x.handed);
    if (!q || !m) return;
    this.queue.set(k, q.filter((x) => x !== m));
    this.said(proj, tab, m.text, m.images);
    this.agentUsed.set(k, Date.now());
    const a = this.agents.get(k);
    if (a) this.hand(proj, tab, a);
    this.announceQueue(proj, tab);
    this.announce();
  }

  private deliver(proj: string, tab: string, a: AgentSession, text: string, images: ImageData[], said = false): void {
    if (!said) this.said(proj, tab, text, images);
    const t = this.tabCache.get(key(proj, tab)) ?? this.tab(proj, tab);
    this.turnBase.set(key(proj, tab), gitSnapshot(t.tree ?? t.cwd).catch(() => undefined));
    this.agentUsed.set(key(proj, tab), Date.now());
    a.send(text, images);
    this.mark(key(proj, tab), true);
    this.announce();
  }

  private queueView(k: string) {
    return (this.queue.get(k) ?? []).filter((m) => !m.said).map((m) => ({ id: m.id, text: m.text, images: m.images.length, ...(m.handed ? { handed: true } : {}) }));
  }

  private announceQueue(proj: string, tab: string): void {
    this.broadcast({ type: 'claudeQueue', proj, tab, queued: this.queueView(key(proj, tab)) });
    // Kept for the server that comes after this one, should this one stop first.
    if (!this.stopping) void this.store.putMeta(`queue ${key(proj, tab)}`, (this.queue.get(key(proj, tab)) ?? []).map(({ text, images, wait, said }) => ({ id: 0, text, images, wait, said })));
  }

  /** Sends the next queued message once Claude is free. */
  private drain(proj: string, tab: string): void {
    // Deferred: the session that just went idle may be about to close itself.
    setTimeout(() => {
      const k = key(proj, tab);
      const q = this.queue.get(k);
      if (this.stopping || this.held || !q?.length || this.signins.has(k)) return;
      try {
        const a = this.agent(proj, tab);
        // The agent starts the next turn itself with a message it already has.
        if (a.busy || q[0].handed) return;
        const [next, ...rest] = q;
        this.queue.set(k, rest);
        this.deliver(proj, tab, a, next.text, next.images, next.said);
        this.hand(proj, tab, a);
        this.announceQueue(proj, tab);
      } catch {
        this.queue.delete(k); // the tab is gone
      }
    }, 0);
  }

  // ---------- signing in, and who pays ----------

  /** Agent tabs that wait for the user to sign in or to allow billing per use: the conversation entry that asks. */
  private signins = new Map<string, Extract<ClaudeEvent, { k: 'signin' }>>();
  /** Shell tabs that run a sign-in, and the agent tab each is for. */
  private logins = new Map<string, { proj: string; tab: string; seq: number }>();
  /** Side questions on their way, as proj#tab#seq. */
  private asking = new Set<string>();

  /** Whether agents in this project are held to the subscription: one was seen, and the user has not allowed otherwise here. */
  private heldToPlan(proj: string): boolean {
    return !!this.store.getMeta<boolean>('claudePlan') && !(this.store.getMeta<string[]>('claudeApiOk') ?? []).includes(proj);
  }

  private allowApi(proj: string, on: boolean): void {
    const now = this.store.getMeta<string[]>('claudeApiOk') ?? [];
    if (now.includes(proj) !== on) void this.store.putMeta('claudeApiOk', on ? [...now, proj] : now.filter((p) => p !== proj));
  }

  /** Changes an entry of the conversation. */
  private putEvent(proj: string, tab: string, e: ClaudeEvent): void {
    if (!this.store.getTab(proj, tab)) return;
    this.store.putEvent(proj, tab, e);
    this.broadcast({ type: 'claudeEvent', proj, tab, event: e });
  }

  private askSignin(proj: string, tab: string, ask: { why: 'expired' | 'api' | 'asked'; source?: string; held?: boolean }): void {
    this.signinOver(proj, tab, 'old');
    const e = this.addEvent(proj, tab, { k: 'signin', state: 'open', ...ask });
    if (e?.k === 'signin') this.signins.set(key(proj, tab), e);
    this.announce();
  }

  /** The question is settled; what waited for it can be sent (see drain). */
  private signinOver(proj: string, tab: string, state: 'done' | 'api' | 'old'): void {
    const k = key(proj, tab);
    const e = this.signins.get(k);
    if (!e) return;
    this.signins.delete(k);
    this.putEvent(proj, tab, { ...e, state, shell: undefined, note: undefined });
    this.announce();
  }

  async claudeSignin(proj: string, tab: string, act: 'login' | 'again' | 'api' | 'drop'): Promise<void> {
    this.kindOf(this.tab(proj, tab));
    const k = key(proj, tab);
    if (act === 'login') return this.signInTo(proj, tab);
    // Another browser was first.
    const e = this.signins.get(k);
    if (!e) return;
    if (act === 'drop') {
      this.queue.set(k, (this.queue.get(k) ?? []).filter((m) => !m.said));
      this.announceQueue(proj, tab);
      return this.signinOver(proj, tab, 'old');
    }
    if (act === 'api') {
      if (!e.source) throw new Error('there is nothing here to bill per use');
      this.allowApi(proj, true);
      // One that was started for the subscription alone.
      const a = this.agents.get(k);
      if (a?.alive && !a.busy) a.close();
    } else if (act !== 'again') throw new Error('unknown answer');
    this.signinOver(proj, tab, act === 'api' ? 'api' : 'old');
    this.drain(proj, tab);
  }

  /** Runs the agent's own sign-in in a shell tab, where its questions can be answered; lightshell sees none of it but how it ends. */
  private async signInTo(proj: string, tab: string): Promise<void> {
    const k = key(proj, tab);
    const kind = this.kindOf(this.tab(proj, tab));
    if (!kind.login) throw new Error(`${kind.name} cannot be signed in to from here`);
    const text = kind.login(this.shell.kind);
    if (!this.signins.has(k)) this.askSignin(proj, tab, { why: 'asked' });
    const e = this.signins.get(k)!;
    if (e.shell && this.logins.has(key(proj, e.shell))) return this.broadcast({ type: 'tabRevealed', proj, tab: e.shell, from: tab });
    const title = `sign in to ${kind.name}`;
    const free = this.store.listTabs(proj).find((t) => t.type === 'shell' && t.title === title && !this.running.has(key(proj, t.id)));
    const shell = free ?? (await this.createTab(proj, title));
    this.logins.set(key(proj, shell.id), { proj, tab, seq: e.seq });
    const now = { ...e, state: 'running' as const, shell: shell.id, note: undefined };
    this.signins.set(k, now);
    this.putEvent(proj, tab, now);
    this.broadcast({ type: 'tabRevealed', proj, tab: shell.id, from: tab });
    try {
      await this.run(proj, shell.id, text);
    } catch (err) {
      this.logins.delete(key(proj, shell.id));
      this.signinFailed(proj, tab, e.seq, err instanceof Error ? err.message : String(err));
    }
  }

  private signinFailed(proj: string, tab: string, seq: number, note: string): void {
    const e = this.signins.get(key(proj, tab));
    if (e?.seq !== seq) return;
    const now = { ...e, state: 'open' as const, shell: undefined, note };
    this.signins.set(key(proj, tab), now);
    this.putEvent(proj, tab, now);
    this.announce();
  }

  /** A command in a shell tab ended: if it was a sign-in, every tab that waited for one goes on. */
  private loginEnded(shell: string, rec: CommandRec): void {
    const l = this.logins.get(shell);
    if (!l) return;
    this.logins.delete(shell);
    if (rec.exit !== 0) return this.signinFailed(l.proj, l.tab, l.seq, 'The sign-in did not finish.');
    void this.store.putMeta('claudePlan', true);
    void this.store.putMeta('claudeApiOk', []);
    const agent = this.store.getTab(l.proj, l.tab)?.agent ?? DEFAULT_AGENT;
    for (const p of this.openProjects()) {
      for (const t of this.store.listTabs(p.id)) {
        if (t.type !== 'claude' || (t.agent ?? DEFAULT_AGENT) !== agent) continue;
        // One that runs still has the sign-in it began with; the next message starts one with the new.
        const a = this.agents.get(key(p.id, t.id));
        if (a?.alive && !a.busy && !a.taskList?.some((x) => x.status === 'running')) a.close();
        if (!this.signins.has(key(p.id, t.id))) continue;
        this.signinOver(p.id, t.id, 'done');
        this.drain(p.id, t.id);
      }
    }
    this.broadcast({ type: 'tabRevealed', proj: l.proj, tab: l.tab, from: shell.slice(shell.indexOf('#') + 1) });
  }

  /** /login, /status and /btw are answered here, at once and whatever the agent is at. False: the text is for the agent. */
  private async ownCommand(proj: string, tab: string, kind: AgentKind, text: string, images: ImageData[]): Promise<boolean> {
    const m = /^\s*\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(text);
    const name = m?.[1];
    if (!name || !kind.own?.some((c) => c.name === name)) return false;
    const k = key(proj, tab);
    if (name === 'login') {
      await this.signInTo(proj, tab);
      return true;
    }
    if (name === 'status') {
      const sections = (await this.agent(proj, tab).status?.()) ?? [];
      this.agentUsed.set(k, Date.now());
      this.addEvent(proj, tab, { k: 'status', sections });
      return true;
    }
    if (name !== 'btw') return false;
    const q = m![2]?.trim();
    if (!q) throw new Error('Write the question after /btw, as in: /btw what does this function return?');
    if (images.length) throw new Error('A /btw question cannot take pictures.');
    const a = this.agent(proj, tab);
    const e = this.addEvent(proj, tab, { k: 'btw', q });
    if (e?.k !== 'btw') return true;
    const id = `${k}#${e.seq}`;
    this.asking.add(id);
    const done = (rest: { a?: string; error?: string }) => {
      this.asking.delete(id);
      this.agentUsed.set(k, Date.now());
      this.putEvent(proj, tab, { ...e, ...rest });
    };
    // Not waited for: the answer may take a while, and more can be sent meanwhile.
    void (a.btw?.(q) ?? Promise.reject(new Error(`${kind.name} cannot do that`))).then(
      (answer) => done({ a: answer }),
      (err) => done({ error: err instanceof Error ? err.message : String(err) }),
    );
    return true;
  }

  async claudeInterrupt(proj: string, tab: string): Promise<void> {
    this.halted.add(key(proj, tab));
    await this.agents.get(key(proj, tab))?.interrupt();
  }

  async claudeTaskStop(proj: string, tab: string, id: string): Promise<void> {
    const a = this.agents.get(key(proj, tab));
    if (!a?.stopTask) throw new Error('this task is no longer running');
    await a.stopTask(id);
  }

  async claudeTaskBackground(proj: string, tab: string, id: string): Promise<void> {
    const a = this.agents.get(key(proj, tab));
    if (!a?.backgroundTask) throw new Error('this task is no longer running');
    await a.backgroundTask(id);
  }

  claudeTaskPause(proj: string, tab: string, id: string, paused: boolean): void {
    const a = this.agents.get(key(proj, tab));
    if (!a?.pauseTask) throw new Error('this subagent is no longer running');
    a.pauseTask(id, paused);
  }

  async claudeTaskRemove(proj: string, tab: string, id: string): Promise<void> {
    await this.agents.get(key(proj, tab))?.removeTask?.(id);
  }

  claudePermission(proj: string, tab: string, id: string, decision: 'allow' | 'always' | 'deny'): void {
    if (decision !== 'allow' && decision !== 'always' && decision !== 'deny') throw new Error('unknown decision');
    if (!this.agents.get(key(proj, tab))?.decide?.(id, decision)) {
      throw new Error('this approval request is no longer waiting');
    }
  }

  async claudeModel(proj: string, tab: string, model: string | null): Promise<void> {
    const t = this.tab(proj, tab);
    this.kindOf(t);
    const want = model?.trim().slice(0, 200) || undefined;
    await this.agents.get(key(proj, tab))?.setModel?.(want);
    // The model shown is the one in use, which the next turn reports.
    await this.saveTab({ ...t, wantModel: want, model: want ? undefined : t.model });
    this.announce();
  }

  async claudeMode(proj: string, tab: string, mode: string): Promise<void> {
    const t = this.tab(proj, tab);
    const kind = this.kindOf(t);
    if (!kind.modes?.some((m) => m.id === mode)) throw new Error('unknown mode');
    await this.saveTab({ ...t, mode });
    await this.agents.get(key(proj, tab))?.setMode?.(mode);
    this.announce();
  }

  /** The agent of an agent tab. The conversation of a tab whose agent is gone can still be read, but not carried on. */
  private kindOf(t: TabMeta): AgentKind {
    if (t.type !== 'claude') throw new Error('not an agent tab');
    const kind = agentKind(t.agent);
    if (!kind) throw new Error(`This tab was made with the agent "${t.agent}", which this server does not have now.`);
    return kind;
  }

  private claudeHistory(proj: string, tab: string, before?: number, limit?: number): ServerMsg {
    const k = key(proj, tab);
    const agent = this.store.getTab(proj, tab)?.agent ?? DEFAULT_AGENT;
    const n = Math.max(1, Math.min(1000, limit ?? EVENT_PAGE));
    const current = this.agents.get(k)?.alive ? this.tools.get(k) : undefined;
    const events = this.store.listEvents(proj, tab, before ?? Infinity, n).map((e): ClaudeEvent => {
      // What was waited for when the server stopped is waited for no more.
      if (e.k === 'signin' && (e.state === 'open' || e.state === 'running') && this.signins.get(k)?.seq !== e.seq) return { ...e, state: 'old' };
      if (e.k === 'btw' && e.a === undefined && !e.error && !this.asking.has(`${k}#${e.seq}`)) return { ...e, error: 'Not answered: the server stopped.' };
      if (e.k !== 'tool') return e;
      // The in-memory copy can be newer than what storage has committed.
      const fresh = current?.get(e.id);
      if (fresh) return fresh;
      // An approval request from a session that no longer exists.
      return e.perm === 'pending' ? { ...e, perm: 'expired' } : e;
    });
    return {
      type: 'claudeHistory',
      proj,
      tab,
      events,
      more: events.length > 0 && events[0].seq > 1,
      before,
      live: before === undefined ? (this.live.get(k) ?? '') : '',
      queued: this.queueView(k),
      commands: this.commands.get(k) ?? this.lastCommands.get(agent) ?? [],
      models: this.models.get(agent) ?? [],
      tasks: this.agents.get(k)?.taskList ?? [],
      context: this.contexts.get(k),
      quota: this.quota.get(agent),
    };
  }

  private addEvent(proj: string, tab: string, body: ClaudeEventBody): ClaudeEvent | undefined {
    const t = this.tabCache.get(key(proj, tab)) ?? this.store.getTab(proj, tab);
    if (!t) return undefined;
    const e = { ...body, seq: t.nextSeq, ts: Date.now() } as ClaudeEvent;
    void this.saveTab({ ...t, nextSeq: t.nextSeq + 1 });
    this.store.putEvent(proj, tab, e);
    this.broadcast({ type: 'claudeEvent', proj, tab, event: e });
    return e;
  }

  private agent(proj: string, tab: string): AgentSession {
    const k = key(proj, tab);
    const existing = this.agents.get(k);
    if (existing?.alive) return existing;
    const t = this.tab(proj, tab);
    const kind = this.kindOf(t);
    const why = kind.unavailable?.();
    if (why) throw new Error(why);
    const tools = new Map<string, ClaudeEvent>();
    this.tools.set(k, tools);
    let started = false;
    let bgShown = 0;

    const patchTool = (id: string, patch: Partial<Extract<ClaudeEventBody, { k: 'tool' }>>) => {
      const e = tools.get(id);
      if (!e || e.k !== 'tool') return;
      const next: ClaudeEvent = { ...e, ...patch };
      tools.set(id, next);
      this.store.putEvent(proj, tab, next);
      this.broadcast({ type: 'claudeEvent', proj, tab, event: next });
      // Whether it waits for the user is shown wherever its tab is.
      if (patch.perm) this.announce();
      this.agentUsed.set(k, Date.now());
      // A call that has its result is not changed again; a long session would otherwise hold every result it ever got.
      if (next.result === undefined || tools.size <= KEEP_TOOLS * 2) return;
      for (const [old, x] of tools) {
        if (tools.size <= KEEP_TOOLS) break;
        if (x.k === 'tool' && x.result !== undefined && x.perm !== 'pending') tools.delete(old);
      }
    };

    const cwd = existsSync(t.cwd) && statSync(t.cwd).isDirectory() ? t.cwd : homedir();
    const mode = kind.modes?.some((m) => m.id === t.mode) ? t.mode! : (kind.modes?.[0]?.id ?? '');
    const queue = this.workFor(proj, tab);
    if (queue) this.bare.delete(k);
    else this.bare.add(k);
    const created: AgentSession = kind.start({ cwd, resume: t.sessionId, mode, model: t.wantModel, plan: this.heldToPlan(proj), env: this.displays.get(proj)?.state.env, browser: () => this.browserFor(proj), work: queue, backend: this.backendFor(proj, tab) }, {
      event: (body) => {
        this.agentUsed.set(k, Date.now());
        if (this.asideEvent(k, body)) return;
        if (body.k === 'tool') {
          if (!body.parent) this.follow(proj, tab, body.name, body.input);
          const wrote = this.watchOf(k).tool(body.name, body.input);
          if (wrote) this.wroteFirst(proj, tab, wrote);
          // Long at something without changing a file (looking for a bug, say) is work too: it gets its item.
          else if (this.watches.get(k)?.view()?.tools === LONG_TURN_CALLS) void this.itemFromAsked(proj, tab);
          this.activityTick(proj);
          this.seeChanged(proj, tab);
          if (tools.has(body.id)) return; // already created from its approval request
          const e = this.addEvent(proj, tab, body);
          if (e) tools.set(body.id, e);
          return;
        }
        if (body.k === 'text' && !body.parent) {
          this.live.delete(k);
          this.lastSaid.set(k, body.text);
          this.watchOf(k).say(body.text);
          this.activityTick(proj);
          this.seeChanged(proj, tab);
        }
        const e = this.addEvent(proj, tab, body);
        if (e && body.k === 'result') {
          this.noteTurnChanges(proj, tab, e);
          this.turnOk.set(k, body.ok);
          void this.workTurnEnded(proj, tab, body.ok);
        }
      },
      delta: (text) => {
        if (this.asides.has(k)) return;
        this.live.set(k, (this.live.get(k) ?? '') + text);
        this.broadcast({ type: 'claudeDelta', proj, tab, text });
      },
      toolResult: (id, result, isError) => {
        if (isError) this.watches.get(k)?.failed();
        patchTool(id, { result, isError: isError || undefined });
      },
      permission: (ask) => {
        if (!tools.has(ask.id)) {
          const e = this.addEvent(proj, tab, { k: 'tool', id: ask.id, name: ask.tool, input: ask.input });
          if (e) tools.set(ask.id, e);
        }
        patchTool(ask.id, { perm: 'pending', permTitle: ask.title, permAlways: ask.always });
      },
      permissionDone: (id, decision, answers) => patchTool(id, { perm: decision, ...(answers ? { answers } : {}) }),
      commands: (reported) => {
        const list = withOwn(kind.id, reported);
        this.commands.set(k, list);
        this.lastCommands.set(kind.id, list);
        void this.store.putMeta(`${kind.id}Commands`, list);
        this.broadcast({ type: 'claudeCommands', proj, tab, commands: list });
      },
      models: (list) => {
        this.models.set(kind.id, list);
        void this.store.putMeta(`${kind.id}Models`, list);
        this.broadcast({ type: 'claudeModels', proj, tab, models: list });
      },
      started: ({ sessionId, model }) => {
        started = true;
        const cur = this.tabCache.get(k) ?? this.store.getTab(proj, tab);
        if (!cur || (cur.sessionId === sessionId && cur.model === model)) return;
        void this.saveTab({ ...cur, sessionId, model });
        this.announce();
      },
      subscribed: () => {
        if (!this.store.getMeta<boolean>('claudePlan')) void this.store.putMeta('claudePlan', true);
        // Signed in again: what was allowed for the time without holds no longer.
        this.allowApi(proj, false);
      },
      signIn: ({ why, source, retry }) => {
        // A question of lightshell's own is not asked again.
        if (retry && !this.asides.has(k)) {
          this.queue.set(k, [{ id: ++this.queueId, ...retry, said: true }, ...(this.queue.get(k) ?? [])]);
          this.announceQueue(proj, tab);
        }
        this.askSignin(proj, tab, { why, source, held: !!retry });
      },
      idle: () => {
        this.agentUsed.set(k, Date.now());
        this.live.delete(k);
        this.turnEnded(k, this.turnOk.get(k) === false);
        this.announce();
        void this.afterTurn(proj, tab);
        this.heldCheck();
      },
      woke: () => {
        this.mark(k, true);
        this.announce();
      },
      taken: (ref) => this.taken(proj, tab, ref),
      context: (context) => {
        this.contexts.set(k, context);
        this.broadcast({ type: 'claudeContext', proj, tab, context });
      },
      quota: (quota) => {
        if (quota) this.quota.set(kind.id, quota);
        else this.quota.delete(kind.id);
        void this.store.putMeta(`${kind.id}Quota`, quota);
        this.broadcast({ type: 'claudeQuota', quota, agent: kind.id });
      },
      tasks: (list: ClaudeTask[]) => {
        this.broadcast({ type: 'claudeTasks', proj, tab, tasks: list });
        // The tab bar shows how many run in the background.
        const n = list.filter((x) => x.status === 'running' && x.background).length;
        if (n !== bgShown) {
          bgShown = n;
          this.announce();
        }
      },
      worktree: (path) => {
        const cur = this.tabCache.get(k) ?? this.store.getTab(proj, tab);
        if (path !== null && cur && cur.tree !== path) {
          this.trails.delete(k);
          void this.saveTab({ ...cur, tree: path, ...(path ? { places: [{ path, at: Date.now() }, ...(cur.places ?? []).filter((x) => x.path !== path)].slice(0, 8) } : {}) });
          this.announce();
        }
        this.worktreesChanged(proj);
      },
      closed: (error) => {
        if (this.agents.get(k) === created) {
          this.agents.delete(k);
          this.agentUsed.delete(k);
          // Only a living session's calls are served from memory.
          if (this.tools.get(k) === tools) this.tools.delete(k);
        }
        this.live.delete(k);
        this.asides.delete(k);
        this.turnEnded(k, true);
        setTimeout(() => this.heldCheck(), 0);
        // What it was handed and never read goes to the next session.
        if (this.queue.get(k)?.some((m) => m.handed)) {
          for (const m of this.queue.get(k)!) m.handed = false;
          this.announceQueue(proj, tab);
        }
        const cur = this.tabCache.get(k) ?? this.store.getTab(proj, tab);
        // A session that only ever failed to sign in holds nothing worth resuming.
        if (created.authFailed && !t.sessionId && cur?.sessionId) void this.saveTab({ ...cur, sessionId: undefined });
        if (error && cur) {
          if (!started && cur.sessionId) {
            // The saved session could not be resumed (for example it was made on another machine).
            void this.saveTab({ ...cur, sessionId: undefined });
            this.addEvent(proj, tab, {
              k: 'error',
              text: `${error}\nThe earlier session could not be resumed; your next message starts a new one.`,
            });
          } else this.addEvent(proj, tab, { k: 'error', text: error });
        }
        this.announce();
        this.drain(proj, tab);
      },
    });
    this.agents.set(k, created);
    this.agentUsed.set(k, Date.now());
    return created;
  }
}
