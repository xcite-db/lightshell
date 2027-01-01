// Connection to the lightshell server and the client-side copy of its state.

import { useSyncExternalStore } from 'react';
import type {
  BrowserState,
  DisplayState,
  ModelChoice,
  NetworkView,
  SlashCmd,
  FileInfo,
  ClaudeContext,
  ClaudeEvent,
  ClaudeQuota,
  ClaudeTask,
  ClientMsg,
  GhAsk,
  GhRun,
  UpdateState,
  GitAsk,
  Worktree,
  CommandRec,
  ProjectView,
  ArchivedProject,
  QueuedMsg,
  ServerInfo,
  ServerMsg, AgentInfo, WorkAsk, XciteAsk, BackendAsk,
} from '../../server/src/protocol.ts';
import { AnsiScreen } from './ansi.ts';

export interface CmdView {
  rec: CommandRec;
  screen: AnsiScreen;
  clipped: boolean;
}

export interface TabState {
  loaded: boolean;
  commands: CmdView[];
  /** The command whose full-screen program has the pane, if any. */
  screen?: number;
  /** The running command that reads single keys (ssh, a REPL) and so has a terminal, if any. */
  keys?: number;
  /** The running command is waiting for a password: what is typed must not be shown. */
  hidden?: boolean;
  more: boolean;
  loadingMore: boolean;
}

export interface ClaudeTabState {
  loaded: boolean;
  events: ClaudeEvent[];
  more: boolean;
  loadingMore: boolean;
  /** The reply being written right now. */
  live: string;
  /** Messages waiting for the current turn to end. */
  queued: QueuedMsg[];
  /** Slash commands for the command menu. */
  commands: SlashCmd[];
  models: ModelChoice[];
  /** Subagents and background commands of the running session. */
  tasks: ClaudeTask[];
  /** How full the session's context window is, once known. */
  context?: ClaudeContext;
}

export interface WorktreeState {
  list: Worktree[];
  /** Why there is no list, such as the project not being a git repository. */
  error?: string;
  /** Outcome of the latest add or remove; `n` changes with every answer. */
  op?: { n: number; ok: boolean; added?: string; error?: string; dirty?: boolean };
}

type FsListMsg = Extract<ServerMsg, { type: 'fsList' }>;
export type GitDone = Extract<ServerMsg, { type: 'gitDone' }>;
export type GhAnswer = Extract<ServerMsg, { type: 'ghAnswer' }>;
export type WorkAnswer = Extract<ServerMsg, { type: 'workAnswer' }>;
/** Set in sessionStorage while the server restarts for an update. */
export const UPDATING_KEY = 'lightshell.updating';

export type GitBranchList = Extract<ServerMsg, { type: 'gitBranches' }>;
export type GitLogMsg = Extract<ServerMsg, { type: 'gitLog' }>;
export type GitShowMsg = Extract<ServerMsg, { type: 'gitShow' }>;
export type GitRangeMsg = Extract<ServerMsg, { type: 'gitRange' }>;
export type GitFilesMsg = Extract<ServerMsg, { type: 'gitFiles' }>;
export type BrowserShotMsg = Extract<ServerMsg, { type: 'browserShot' }>;
export type GitMessageMsg = Extract<ServerMsg, { type: 'gitMessage' }>;
export type BackendAnswer = Extract<ServerMsg, { type: 'backendAnswer' }>;
export type XciteAnswer = Extract<ServerMsg, { type: 'xciteAnswer' }>;
export type ProjectMade = Extract<ServerMsg, { type: 'projectMade' }>;
export type GitOverviewMsg = Extract<ServerMsg, { type: 'gitOverview' }>;
export type GitBranchWorkMsg = Extract<ServerMsg, { type: 'gitBranchWork' }>;
export type GitStatusMsg = Extract<ServerMsg, { type: 'gitStatus' }>;
export type { FileInfo };

export interface BrowserTabState {
  /** The server has answered: there is a page, or a reason there is none. */
  loaded: boolean;
  /** What the page shows; null when there is no page. */
  state: BrowserState | null;
  error?: string;
}

type BrowserFrame = Extract<ServerMsg, { type: 'browserFrame' }>;

export interface DisplayTabState {
  /** The server has said whether the project has a screen. */
  loaded: boolean;
  state: DisplayState | null;
  error?: string;
}

export type DisplayFrame = Extract<ServerMsg, { type: 'displayFrame' }>;

export interface FilesTabState {
  /** The folder listing, once it has arrived. */
  list?: FsListMsg;
  /** The file being previewed. */
  file?: FileInfo;
  fileError?: string;
  /** Outcome of the latest save; `n` changes with every answer. */
  saved?: { n: number; path: string; ok: boolean; conflict: boolean; error?: string };
}

export type Status = 'connecting' | 'online' | 'offline' | 'needToken';

const TOKEN_KEY = 'lightshell.token';
const tabKey = (proj: string, tab: string) => `${proj}#${tab}`;

function takeTokenFromUrl(): string | null {
  const m = /[#&]token=([^&]+)/.exec(location.hash);
  if (!m) return null;
  // Keep the token out of the address bar and browser history.
  history.replaceState(null, '', location.pathname + location.search);
  return decodeURIComponent(m[1]);
}

class Conn {
  status: Status = 'connecting';
  projects: ProjectView[] = [];
  /** Projects that were put away; nothing more is known of them here until they are restored. */
  archived: ArchivedProject[] = [];
  info: ServerInfo | null = null;
  error: string | null = null;
  tabs = new Map<string, TabState>();
  claude = new Map<string, ClaudeTabState>();
  files = new Map<string, FilesTabState>();
  browsers = new Map<string, BrowserTabState>();
  /** By project: its screen for windows. */
  displays = new Map<string, DisplayTabState>();
  private displayListeners = new Map<string, (f: DisplayFrame) => void>();
  /** What is used of the Claude plan's limits; they are the account's, shared by every tab. */
  /** By agent: what is used of the limits of the plan it runs on. */
  quotas = new Map<string, ClaudeQuota>();
  /** Worktrees of each project's repository, once asked for. */
  worktrees = new Map<string, WorktreeState>();
  private worktreesAsked = new Set<string>();
  private frameListeners = new Map<string, (f: BrowserFrame) => void>();
  /** Full-screen programs: what they drew before their pane was ready, and the pane once it is. */
  private termBacklog = new Map<string, string>();
  private termListeners = new Map<string, (data: string) => void>();
  /** The Files tab a clicked path was opened in; a new object each time. */
  revealed: { proj: string; tab: string; from?: string } | null = null;
  private saves = 0;
  /** Object URLs of attached images already fetched, by proj#tab#seq#n; null when the image is gone. */
  private images = new Map<string, string | null>();
  private imagesAsked = new Set<string>();

  private ws: WebSocket | null = null;
  private token: string | null;
  /** What was typed in the sign-in box; kept only until the server answers. */
  private typed: string | null = null;
  /** Why the last sign-in was refused. */
  signInError: string | null = null;
  private version = 0;
  private listeners = new Set<() => void>();
  private retry = 0;
  private frame = 0;
  private errorTimer = 0;

  constructor() {
    const fromUrl = takeTokenFromUrl();
    if (fromUrl) localStorage.setItem(TOKEN_KEY, fromUrl);
    this.token = fromUrl ?? localStorage.getItem(TOKEN_KEY);
    if (this.token) this.connect();
    else this.status = 'needToken';
    // Opening the server's link in a tab that is already on the token screen.
    window.addEventListener('hashchange', () => {
      const t = takeTokenFromUrl();
      if (t && this.status === 'needToken') this.setToken(t);
    });
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getVersion = () => this.version;

  private notify(): void {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  /** Coalesces bursts of output into one repaint per frame. */
  private notifySoon(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.notify();
    });
  }

  setToken(token: string): void {
    this.token = token.trim();
    localStorage.setItem(TOKEN_KEY, this.token);
    this.typed = null;
    this.signInError = null;
    this.status = 'connecting';
    this.notify();
    this.connect();
  }

  /** Signs in with what the user typed: the password, or the access token. */
  signIn(secret: string): void {
    this.typed = secret;
    this.token = null;
    this.signInError = null;
    this.status = 'connecting';
    this.notify();
    this.connect();
  }

  private connect(): void {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () =>
      ws.send(JSON.stringify(this.typed !== null ? { type: 'auth', password: this.typed } : { type: 'auth', token: this.token }));
    ws.onmessage = (ev) => this.onMessage(JSON.parse(ev.data as string) as ServerMsg);
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.status === 'needToken') return;
      this.status = 'offline';
      // History is reloaded after reconnecting, so output missed meanwhile is not lost.
      for (const t of this.tabs.values()) t.loaded = false;
      for (const t of this.claude.values()) t.loaded = false;
      // File links are only valid for the server process that issued them.
      this.files.clear();
      this.browsers.clear();
      this.displays.clear();
      this.worktreesAsked.clear();
      // Whoever waits for an answer on this connection will not get one.
      for (const [id, fn] of this.asks) fn({ id, ok: false, error: 'The connection was lost before the server answered.', list: [], commits: [], files: [] });
      this.asks.clear();
      this.notify();
      const delay = Math.min(5000, 300 * 2 ** this.retry++);
      setTimeout(() => this.connect(), delay);
    };
  }

  send(m: ClientMsg): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  tab(proj: string, tab: string): TabState {
    const k = tabKey(proj, tab);
    let t = this.tabs.get(k);
    if (!t) {
      t = { loaded: false, commands: [], more: false, loadingMore: false };
      this.tabs.set(k, t);
    }
    return t;
  }

  claudeTab(proj: string, tab: string): ClaudeTabState {
    const k = tabKey(proj, tab);
    let t = this.claude.get(k);
    if (!t) {
      t = { loaded: false, events: [], more: false, loadingMore: false, live: '', queued: [], commands: [], models: [], tasks: [] };
      this.claude.set(k, t);
    }
    return t;
  }

  browserTab(proj: string, tab: string): BrowserTabState {
    const k = tabKey(proj, tab);
    let t = this.browsers.get(k);
    if (!t) {
      t = { loaded: false, state: null };
      this.browsers.set(k, t);
    }
    return t;
  }

  /** Puts a project's tabs in a new order, here at once and on the server. */
  orderTabs(proj: string, order: string[]): void {
    this.projects = this.projects.map((p) => {
      if (p.id !== proj) return p;
      const byId = new Map(p.tabs.map((t) => [t.id, t]));
      const named = order.flatMap((id) => byId.get(id) ?? []);
      return { ...p, tabOrder: order, tabs: [...named, ...p.tabs.filter((t) => !order.includes(t.id))] };
    });
    this.send({ type: 'orderTabs', proj, order });
    this.notify();
  }

  /** All checkouts and branches of a project's repository, as last seen. */
  overview = new Map<string, GitOverviewMsg>();
  private overviewAsked = new Map<string, number>();

  /** Looks at them again, unless that was just done. */
  async lookAtCheckouts(proj: string, now = false): Promise<void> {
    if (this.status !== 'online') return;
    const last = this.overviewAsked.get(proj) ?? 0;
    // (An answer may take a while in a large repository: the next question waits for it, within reason.)
    if (!now && Date.now() - last < 30_000) return;
    const at = Date.now();
    this.overviewAsked.set(proj, at);
    const r = await this.ask<GitOverviewMsg>((id) => ({ type: 'gitOverview', proj, id }));
    if (this.overviewAsked.get(proj) !== at) return;
    this.overviewAsked.delete(proj);
    if (!r.checkouts) return; // the connection went
    const text = (m: GitOverviewMsg | undefined) => m && JSON.stringify({ ...m, id: 0 });
    if (text(r) === text(this.overview.get(proj))) return;
    this.overview.set(proj, r);
    this.notify();
  }

  gitBranchWork(proj: string, branch: string): Promise<GitBranchWorkMsg> {
    return this.ask((id) => ({ type: 'gitBranchWork', proj, id, branch }));
  }

  /** The project's worktrees; asks the server for them the first time. */
  worktreesOf(proj: string): WorktreeState | undefined {
    if (!this.worktreesAsked.has(proj) && this.status === 'online') {
      this.worktreesAsked.add(proj);
      this.send({ type: 'worktrees', proj });
    }
    return this.worktrees.get(proj);
  }

  /** What a full-screen program draws goes straight to its terminal; earlier drawing is replayed first. */
  onTerm(proj: string, tab: string, fn: (data: string) => void): () => void {
    const k = tabKey(proj, tab);
    const early = this.termBacklog.get(k);
    if (early) fn(early);
    this.termBacklog.delete(k);
    this.termListeners.set(k, fn);
    return () => {
      if (this.termListeners.get(k) === fn) this.termListeners.delete(k);
    };
  }

  private setQuota(agent: string, quota: ClaudeQuota | null): void {
    if (quota) this.quotas.set(agent, quota);
    else this.quotas.delete(agent);
  }

  /** The agent of an agent tab, as the server described it; a tab whose agent the server no longer has gets a stand-in with its name. */
  agentOf(proj: string, tab: string): AgentInfo {
    const id = this.projects.find((p) => p.id === proj)?.tabs.find((t) => t.id === tab)?.agent ?? 'claude';
    return this.info?.agents?.find((a) => a.id === id) ?? { id, name: id === 'claude' ? 'Claude' : id, images: id === 'claude', models: id === 'claude', commands: id === 'claude', modes: [], unavailable: this.info ? 'This server does not have this agent now.' : undefined };
  }

  /** Hands output to the tab's terminal, or keeps it until the terminal is there. */
  private toTerm(k: string, data: string): void {
    if (!data) return;
    const fn = this.termListeners.get(k);
    if (fn) fn(data);
    else this.termBacklog.set(k, ((this.termBacklog.get(k) ?? '') + data).slice(-400_000));
  }

  /** The tab on screen, as proj#tab; set by the app. */
  viewing = '';
  /** Tabs where something finished or needs an answer while you were looking elsewhere. */
  unread = new Set<string>();
  notifyOn = localStorage.getItem('lightshell.notify') === '1';
  private asked = new Set<string>();

  /** Whether this browser can show desktop notifications here (it needs HTTPS or localhost). */
  get canNotify(): boolean {
    return typeof Notification !== 'undefined' && window.isSecureContext;
  }

  async setNotify(on: boolean): Promise<void> {
    if (on && this.canNotify && Notification.permission !== 'granted') on = (await Notification.requestPermission()) === 'granted';
    this.notifyOn = on && this.canNotify;
    localStorage.setItem('lightshell.notify', this.notifyOn ? '1' : '0');
    this.notify();
  }

  /** Marks the tab on screen; anything waiting in it counts as seen. */
  view(k: string): void {
    this.viewing = k;
    if (!document.hidden && this.unread.delete(k)) this.notify();
  }

  /** Something in a tab deserves attention: mark it unless it is being looked at. */
  private attention(proj: string, tab: string, title: string, body: string): void {
    const k = tabKey(proj, tab);
    if (k === this.viewing && !document.hidden && document.hasFocus()) return;
    this.unread.add(k);
    if (!this.notifyOn || !this.canNotify || Notification.permission !== 'granted') return;
    const p = this.projects.find((x) => x.id === proj);
    const name = p?.tabs.find((t) => t.id === tab)?.title;
    try {
      const n = new Notification(title, { body: [p?.name, name].filter(Boolean).join(' · ') + (body ? `\n${body}` : ''), tag: k });
      n.onclick = () => {
        window.focus();
        this.revealed = null;
        this.wanted = { proj, tab };
        this.notify();
        n.close();
      };
    } catch {
      /* some browsers allow notifications only from a service worker */
    }
  }
  /** A tab a notification asked to show; a new object each time. */
  wanted: { proj: string; tab: string } | null = null;

  /** Sends one file to a folder on the server. Resolves to an error message, or null when it worked. */
  async upload(dir: string, file: File, overwrite = false): Promise<string | null> {
    try {
      const res = await fetch('/upload', {
        method: 'PUT',
        body: file,
        headers: {
          'x-lightshell-token': encodeURIComponent(this.token ?? ''),
          'x-lightshell-dir': encodeURIComponent(dir),
          'x-lightshell-name': encodeURIComponent(file.name),
          ...(overwrite ? { 'x-lightshell-overwrite': '1' } : {}),
        },
      });
      return res.ok ? null : (await res.text()) || `Upload failed (${res.status})`;
    } catch {
      return 'The upload did not reach the server.';
    }
  }

  /** The networks other computers may connect on; null unless this browser is on the server's own computer. */
  lan: { networks: NetworkView[]; port: number } | null = null;

  /** Allows or blocks other computers on a network, or with null forgets it. */
  /** Whether a newer lightshell is there, and how an update or restart is going. */
  update: UpdateState | null = null;
  /** Why the server refused the last update or restart asked for. */
  updateProblem: string | null = null;
  private updateTimer = 0;

  /** Whether the server box (version, update, restart) is open in the sidebar. */
  updateOpen = sessionStorage.getItem(UPDATING_KEY) === '1';

  showUpdate(open: boolean): void {
    this.updateOpen = open;
    if (open) this.checkUpdate();
    this.notify();
  }

  /** Asks whether a newer lightshell is there: now with `fresh`, else what was found lately. */
  checkUpdate(fresh = false): void {
    this.updateProblem = null;
    this.send({ type: 'updateCheck', fresh });
  }

  /** Brings lightshell up to date and restarts the server, or only restarts it. */
  runUpdate(how: 'update' | 'build' | 'restart', whenIdle = false): void {
    this.updateProblem = null;
    this.send({ type: 'updateRun', restartOnly: how === 'restart', build: how === 'build', whenIdle: whenIdle || undefined });
  }

  /** Calls off a restart that waits for the agents to finish. */
  cancelUpdate(): void {
    this.send({ type: 'updateRun', cancel: true });
  }

  setNetwork(id: string, allow: boolean | null): void {
    this.send({ type: 'lanSet', id, allow });
  }

  /** How the last password change went; null while none was asked for or one is under way. */
  passwordResult: { ok: boolean; error?: string; had: boolean } | null = null;

  /** Sets or changes the password, or removes it with null. */
  setPassword(current: string | undefined, password: string | null): void {
    this.passwordResult = null;
    this.send({ type: 'setPassword', current, password });
  }

  private taps = new Set<(m: ServerMsg) => void>();

  /** Lets a pane read the server's messages itself, for answers that only it cares about. */
  tap(fn: (m: ServerMsg) => void): () => void {
    this.taps.add(fn);
    return () => void this.taps.delete(fn);
  }

  /** Questions waiting for the answer with their id. */
  private asks = new Map<number, (m: { id: number; ok: boolean; error?: string; list: never[]; commits: never[]; files: never[] }) => void>();
  private askId = 0;

  private ask<T>(make: (id: number) => ClientMsg): Promise<T> {
    const id = ++this.askId;
    return new Promise((resolve) => {
      if (this.ws?.readyState !== WebSocket.OPEN) return resolve({ id, ok: false, error: 'Not connected to the server.', list: [], commits: [], files: [] } as T);
      this.asks.set(id, resolve as (m: unknown) => void);
      this.send(make(id));
    });
  }

  /** Does something to a checkout: a tab's, or without a tab the project's. */
  gitOp(proj: string, tab: string | undefined, ask: GitAsk): Promise<GitDone> {
    return this.ask((id) => ({ type: 'gitOp', proj, tab, id, ask }));
  }

  gitBranches(proj: string, tab: string | undefined): Promise<GitBranchList> {
    return this.ask((id) => ({ type: 'gitBranches', proj, tab, id }));
  }

  /** A page of the current branch's commits, newest first. */
  gitLog(proj: string, tab: string | undefined, skip?: number, path?: string): Promise<GitLogMsg> {
    return this.ask((id) => ({ type: 'gitLog', proj, tab, id, skip, path }));
  }

  /** One commit, or a file's changes between two snapshots, or a file's uncommitted changes. */
  gitShow(proj: string, tab: string | undefined, what: { hash: string } | { from: string; to: string; path: string } | { path: string }): Promise<GitShowMsg> {
    return this.ask((id) => ({ type: 'gitShow', proj, tab, id, ...what }));
  }

  /** The files that differ between two snapshots of a checkout. */
  gitRange(proj: string, tab: string | undefined, from: string, to: string): Promise<GitRangeMsg> {
    return this.ask((id) => ({ type: 'gitRange', proj, tab, id, from, to }));
  }

  gitFiles(proj: string): Promise<GitFilesMsg> {
    return this.ask((id) => ({ type: 'gitFiles', proj, id }));
  }

  browserShot(proj: string, tab: string): Promise<BrowserShotMsg> {
    return this.ask((id) => ({ type: 'browserShot', proj, tab, id }));
  }

  /** Lets go of what was loaded of a project that is no longer listed; the server has it, should it come back. */
  private forget(proj: string): void {
    for (const [k, url] of this.images) if (url && k.startsWith(`${proj}#`)) URL.revokeObjectURL(url);
    const kept: { keys(): Iterable<string>; delete(k: string): boolean }[] = [
      this.tabs, this.claude, this.files, this.browsers, this.displays, this.worktrees, this.worktreesAsked, this.termBacklog,
      this.images, this.imagesAsked, this.unread, this.repo, this.overview, this.overviewAsked, this.pullsSeen, this.pullNews,
      this.runs, this.runNews, this.runsSeen, this.runsAsked, this.workData,
    ];
    for (const m of kept) for (const k of [...m.keys()]) if (k === proj || k.startsWith(`${proj}#`)) m.delete(k);
  }

  /** The state of the checkout in each project's folder, kept current for the sidebar and the tab bar. */
  repo = new Map<string, GitStatusMsg>();
  private repoTimer = 0;
  private pullTimer = 0;

  private repoTick = 0;

  /**
   * Asks how the projects' repositories stand, without asking their remotes. Each answer costs the
   * server a few git runs, so only the project on screen is asked every time, the rest now and then.
   */
  private askRepos(all = false): void {
    const front = this.viewing.split('#')[0];
    const everyone = all || this.repoTick++ % 6 === 0;
    for (const p of this.projects) if (everyone || p.id === front) this.send({ type: 'gitStatus', proj: p.id, quiet: true });
  }

  /** The signed-in GitHub login; undefined until asked, null when there is none. */
  private ghLogin: string | null | undefined;
  /** Open pull requests of the user as last seen, by project: number to what was seen. */
  private pullsSeen = new Map<string, Map<number, { checks?: string; decision?: string; reviewed?: number }>>();

  /**
   * Looks at the user's open pull requests in projects that have an Issues tab, and marks that tab
   * when a review arrived, checks finished, or one was merged or closed.
   */
  private async watchPulls(): Promise<void> {
    if (this.status !== 'online') return;
    for (const p of this.projects) {
      const tab = p.tabs.find((t) => t.type === 'issues');
      if (!tab || !this.repo.get(p.id)?.github) continue;
      if (this.ghLogin === undefined) this.ghLogin = (await this.gh(undefined, undefined, { q: 'account' })).account?.login ?? null;
      if (!this.ghLogin) return;
      const r = await this.gh(p.id, undefined, { q: 'pulls', open: true });
      if (!r.ok || !r.pulls) continue;
      const now = new Map(r.pulls.filter((x) => x.author === this.ghLogin).map((x) => [x.number, { checks: x.checks, decision: x.decision, reviewed: x.reviewed }]));
      const was = this.pullsSeen.get(p.id);
      this.pullsSeen.set(p.id, now);
      // The first look only records how things stand.
      if (!was) continue;
      const news: string[] = [];
      for (const [n, a] of now) {
        const b = was.get(n);
        if (!b) continue;
        if ((a.reviewed ?? 0) > (b.reviewed ?? 0)) news.push(`#${n} was reviewed`);
        else if (a.decision !== b.decision && a.decision) news.push(`#${n}: ${a.decision.replaceAll('_', ' ')}`);
        if (a.checks !== b.checks && a.checks && a.checks !== 'pending') news.push(`#${n}: checks ${a.checks === 'passing' ? 'pass' : 'fail'}`);
      }
      for (const n of was.keys()) if (!now.has(n)) news.push(`#${n} was merged or closed`);
      if (news.length) {
        this.attention(p.id, tab.id, 'Pull request news', news.join(', '));
        this.pullNews.set(p.id, news);
        this.notify();
      }
    }
  }
  /** What the last look at the pull requests found new, by project; shown in the Issues tab. */
  pullNews = new Map<string, string[]>();

  /** The latest workflow runs of each project's repository, as last seen. */
  runs = new Map<string, GhRun[]>();
  /** Runs of the user's that finished since they last looked at the project's runs. */
  runNews = new Map<string, { id: number; text: string; ok: boolean }[]>();
  private runsSeen = new Map<string, { at: number; runs: Map<number, string> }>();
  private runsAsked = new Map<string, number>();

  /**
   * Takes a fresh list of a project's runs, of every branch and workflow. Marks the Issues tab when a
   * run the user started, by a push or by hand, has finished since the list before.
   */
  sawRuns(proj: string, runs: GhRun[]): void {
    this.runs.set(proj, runs);
    this.runsAsked.set(proj, Date.now());
    const was = this.runsSeen.get(proj);
    const now = new Map(runs.map((r) => [r.id, `${r.status}/${r.attempt}`]));
    // The first look only records how things stand.
    this.runsSeen.set(proj, { at: was?.at ?? Date.now(), runs: new Map([...(was?.runs ?? []), ...now]) });
    const news = (this.runNews.get(proj) ?? []).filter((n) => runs.find((r) => r.id === n.id)?.status !== 'running');
    if (was) {
      for (const r of runs) {
        if (!r.mine || r.status !== 'done') continue;
        const before = was.runs.get(r.id);
        if (before === undefined ? r.created <= was.at : before === now.get(r.id)) continue;
        const ok = r.result === 'success';
        const text = `${r.workflow} on ${r.branch} ${ok ? 'passed' : r.result === 'cancelled' ? 'was cancelled' : r.result === 'skipped' ? 'was skipped' : 'failed'}`;
        news.unshift({ id: r.id, text, ok });
        const tab = this.projects.find((p) => p.id === proj)?.tabs.find((t) => t.type === 'issues');
        if (tab) this.attention(proj, tab.id, ok ? 'Run passed' : 'Run did not pass', text);
      }
    }
    if (news.length) this.runNews.set(proj, news.slice(0, 8));
    else this.runNews.delete(proj);
    this.notify();
  }

  /** Looks at the runs of a project someone is looking at, unless that was done a moment ago. */
  async lookAtRuns(proj: string): Promise<void> {
    if (this.status !== 'online' || !this.repo.get(proj)?.github || Date.now() - (this.runsAsked.get(proj) ?? 0) < 60_000) return;
    this.runsAsked.set(proj, Date.now());
    const r = await this.gh(proj, undefined, { q: 'runs' });
    if (r.ok && r.runs) this.sawRuns(proj, r.runs);
  }

  /**
   * How the latest runs for the commit last run on the project's current branch stand: failing when one
   * of them failed, running while one still runs.
   */
  ciOf(proj: string): { state: 'failing' | 'running' | 'passing'; runs: GhRun[] } | undefined {
    const branch = this.repo.get(proj)?.branch;
    const on = branch ? (this.runs.get(proj) ?? []).filter((r) => r.branch === branch) : [];
    if (!on.length) return undefined;
    // The newest run of each workflow, for the commit that ran last.
    const last = on.filter((r, n) => r.sha === on[0].sha && on.findIndex((x) => x.workflowId === r.workflowId) === n);
    const bad = last.filter((r) => r.status === 'done' && !['success', 'skipped', 'neutral', 'cancelled'].includes(r.result ?? ''));
    if (bad.length) return { state: 'failing', runs: bad };
    const going = last.filter((r) => r.status !== 'done');
    return going.length ? { state: 'running', runs: going } : { state: 'passing', runs: last };
  }

  /**
   * Looks at the runs in projects that have an Issues tab: every two minutes, and every twenty seconds
   * while a run of the user's is going.
   */
  private async watchRuns(): Promise<void> {
    if (this.status !== 'online') return;
    for (const p of this.projects) {
      if (!p.tabs.some((t) => t.type === 'issues') || !this.repo.get(p.id)?.github) continue;
      const going = (this.runs.get(p.id) ?? []).some((r) => r.mine && r.status !== 'done');
      if (Date.now() - (this.runsAsked.get(p.id) ?? 0) < (going ? 18_000 : 115_000)) continue;
      this.runsAsked.set(p.id, Date.now());
      const r = await this.gh(p.id, undefined, { q: 'runs' });
      if (r.ok && r.runs) this.sawRuns(p.id, r.runs);
    }
  }

  /** Asks Claude for a commit message for these files' changes, or for all of them. */
  gitMessage(proj: string, tab: string | undefined, paths?: string[], unless?: string): Promise<GitMessageMsg> {
    return this.ask((id) => ({ type: 'gitMessage', proj, tab, id, paths, unless }));
  }

  /** Asks GitHub something through the server's gh. */
  /** How many times each project's work queue is known to have changed; a Tasks tab reads it again when this moves. */
  workVersion = new Map<string, number>();

  /** Reads or changes a project's work queue. */
  work(proj: string, ask: WorkAsk): Promise<WorkAnswer> {
    return this.ask((id) => ({ type: 'work', proj, id, ask }));
  }

  /** Each project's queue, plans and tests as last read. */
  workData = new Map<string, WorkAnswer>();
  private workLoading = new Map<string, Promise<WorkAnswer>>();

  /** Reads a project's queue, plans and tests; whoever asks at the same moment shares the answer. */
  loadWork(proj: string): Promise<WorkAnswer> {
    let going = this.workLoading.get(proj);
    if (!going) {
      going = this.work(proj, { q: 'list' }).then((r) => {
        this.workLoading.delete(proj);
        if (r.ok) {
          this.workData.set(proj, r);
          this.notify();
        }
        return r;
      });
      this.workLoading.set(proj, going);
    }
    return going;
  }

  gh(proj: string | undefined, tab: string | undefined, ask: GhAsk): Promise<GhAnswer> {
    return this.ask((id) => ({ type: 'gh', proj, tab, id, ask }));
  }

  /** The backend of a project's checkout: `dir`, or the project's folder without one. */
  backend(proj: string, dir: string | undefined, ask: BackendAsk): Promise<BackendAnswer> {
    return this.ask((id) => ({ type: 'backend', proj, id, dir, ask }));
  }

  /** For what is kept outside of this object and shown through useConn. */
  redraw(): void {
    this.notify();
  }

  /** The user's XCiteDB account, and connecting a project to it. */
  xcite(proj: string, ask: XciteAsk): Promise<XciteAnswer> {
    return this.ask((id) => ({ type: 'xcite', proj, id, ask }));
  }

  createProject(m: Omit<Extract<ClientMsg, { type: 'createProject' }>, 'type' | 'id'>): Promise<ProjectMade> {
    return this.ask((id) => ({ type: 'createProject', id, ...m }));
  }

  /** Gives a project another folder: renamed on disk, or pointed at one that is already there. */
  moveProject(proj: string, root: string, rename: boolean): Promise<Extract<ServerMsg, { type: 'projectMoved' }>> {
    return this.ask((id) => ({ type: 'moveProject', id, proj, root, rename }));
  }

  private completions = new Map<number, (m: Extract<ServerMsg, { type: 'completed' }>) => void>();
  private completionId = 0;

  /** Asks the server to complete the word before `pos`; no answer within 3 s counts as nothing found. */
  complete(proj: string, tab: string, text: string, pos: number): Promise<Extract<ServerMsg, { type: 'completed' }> | null> {
    const id = ++this.completionId;
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.completions.delete(id);
        resolve(null);
      }, 3000);
      this.completions.set(id, (m) => {
        clearTimeout(timer);
        this.completions.delete(id);
        resolve(m);
      });
      this.send({ type: 'complete', proj, tab, id, text, pos });
    });
  }

  displayOf(proj: string): DisplayTabState {
    return this.displays.get(proj) ?? { loaded: false, state: null };
  }

  /** Pictures of a project's screen go straight to the pane showing it. */
  onDisplayFrame(proj: string, fn: (f: DisplayFrame) => void): () => void {
    this.displayListeners.set(proj, fn);
    return () => {
      if (this.displayListeners.get(proj) === fn) this.displayListeners.delete(proj);
    };
  }

  /** Pictures of a Browser tab's page go straight to its pane, without repainting the app. */
  onBrowserFrame(proj: string, tab: string, fn: (f: BrowserFrame) => void): () => void {
    const k = tabKey(proj, tab);
    this.frameListeners.set(k, fn);
    return () => {
      if (this.frameListeners.get(k) === fn) this.frameListeners.delete(k);
    };
  }

  filesTab(proj: string, tab: string): FilesTabState {
    const k = tabKey(proj, tab);
    let t = this.files.get(k);
    if (!t) {
      t = {};
      this.files.set(k, t);
    }
    return t;
  }

  /** Asks for a tab's history unless it is already loaded. */
  openTab(proj: string, tab: string, kind: 'shell' | 'claude' = 'shell'): void {
    const t = kind === 'claude' ? this.claudeTab(proj, tab) : this.tab(proj, tab);
    if (t.loaded || this.status !== 'online') return;
    this.send({ type: 'openTab', proj, tab });
  }

  loadOlder(proj: string, tab: string): void {
    const t = this.tab(proj, tab);
    if (!t.more || t.loadingMore || !t.commands.length) return;
    t.loadingMore = true;
    this.send({ type: 'openTab', proj, tab, before: t.commands[0].rec.seq });
    this.notify();
  }

  loadOlderEvents(proj: string, tab: string): void {
    const t = this.claudeTab(proj, tab);
    if (!t.more || t.loadingMore || !t.events.length) return;
    t.loadingMore = true;
    this.send({ type: 'openTab', proj, tab, before: t.events[0].seq });
    this.notify();
  }

  /** Shows a message in the error banner for a few seconds. */
  fail(message: string): void {
    this.error = message;
    clearTimeout(this.errorTimer);
    this.errorTimer = window.setTimeout(() => this.clearError(), 6000);
    this.notify();
  }

  /** URL of an image attached to a stored message; undefined until it has been fetched. */
  image(proj: string, tab: string, seq: number, n: number): string | null | undefined {
    const k = `${tabKey(proj, tab)}#${seq}#${n}`;
    const url = this.images.get(k);
    if (url === undefined && !this.imagesAsked.has(k) && this.status === 'online') {
      this.imagesAsked.add(k);
      this.send({ type: 'claudeImage', proj, tab, seq, n });
    }
    return url;
  }

  clearError(): void {
    this.error = null;
    this.notify();
  }

  private onMessage(m: ServerMsg): void {
    for (const fn of this.taps) fn(m);
    switch (m.type) {
      case 'gitStatus': {
        if (m.tab !== undefined) return;
        const was = this.repo.get(m.proj);
        this.repo.set(m.proj, m);
        const sig = (s: GitStatusMsg | undefined) => (s ? [s.branch, s.head, s.files.length, s.ahead, s.behind, s.merging, s.error, s.github].join('|') : '');
        if (sig(was) === sig(m)) return;
        break;
      }
      case 'workChanged':
        this.workVersion.set(m.proj, (this.workVersion.get(m.proj) ?? 0) + 1);
        break;
      case 'gitDiff':
        return;
      case 'gitRange':
      case 'gitOverview':
      case 'gitBranchWork':
      case 'gitFiles':
      case 'browserShot':
      case 'gitDone':
      case 'workAnswer':
      case 'ghAnswer':
      case 'gitBranches':
      case 'gitLog':
      case 'gitShow':
      case 'gitMessage':
      case 'xciteAnswer':
      case 'backendAnswer':
      case 'projectMade':
      case 'projectMoved': {
        const fn = this.asks.get(m.id);
        this.asks.delete(m.id);
        fn?.(m as never);
        return;
      }
      case 'authOk':
        // The server came back with another web client than this page is: take the new one.
        if (this.info?.build && m.info.build && this.info.build !== m.info.build) {
          location.reload();
          return;
        }
        this.status = 'online';
        this.info = m.info;
        this.send({ type: 'updateCheck' });
        // Also while nobody asks: a server that runs for weeks should say when it is behind.
        this.updateTimer ||= window.setInterval(() => {
          if (this.status === 'online') this.send({ type: 'updateCheck' });
        }, 6 * 3600_000);
        this.lan = null;
        this.retry = 0;
        if (m.token) {
          this.token = m.token;
          localStorage.setItem(TOKEN_KEY, m.token);
        }
        this.typed = null;
        break;
      case 'passwordSet':
        if (m.ok && m.token) {
          this.token = m.token;
          localStorage.setItem(TOKEN_KEY, m.token);
        }
        if (this.info) this.info = { ...this.info, hasPassword: m.hasPassword };
        this.passwordResult = { ok: m.ok, error: m.error, had: this.passwordResult?.had ?? false };
        break;
      case 'authFailed':
        this.status = 'needToken';
        // A remembered token that stopped working is not the user's mistake; just ask again.
        this.signInError = this.typed !== null ? (m.message ?? 'Sign-in failed.') : null;
        localStorage.removeItem(TOKEN_KEY);
        this.token = null;
        this.typed = null;
        break;
      case 'lan':
        this.lan = { networks: m.networks, port: m.port };
        break;
      case 'update':
        this.update = m.state;
        if (m.problem) this.updateProblem = m.problem;
        // Remembered across the page reload a new version brings, to show how it went.
        if (m.state.running?.restarting) sessionStorage.setItem(UPDATING_KEY, '1');
        break;
      case 'projects': {
        const first = !this.projects.length || !this.repoTimer;
        const fresh = m.projects.some((p) => !this.projects.some((x) => x.id === p.id));
        for (const p of this.projects) if (!m.projects.some((x) => x.id === p.id)) this.forget(p.id);
        this.projects = m.projects;
        this.archived = m.archived;
        if (first || fresh) this.askRepos(true);
        if (!this.repoTimer) {
          this.repoTimer = window.setInterval(() => {
            if (this.status === 'online' && !document.hidden) this.askRepos();
          }, 20_000);
          // Also while the window is not looked at: that is when news is worth a mark.
          this.pullTimer = window.setInterval(() => void this.watchPulls(), 120_000);
          window.setTimeout(() => void this.watchPulls(), 5000);
          window.setInterval(() => void this.watchRuns(), 20_000);
          window.setTimeout(() => void this.watchRuns(), 7000);
        }
        break;
      }
      case 'history': {
        const t = this.tab(m.proj, m.tab);
        const views = m.commands.map((c) => {
          const { output, outputClipped, ...rec } = c;
          const screen = new AnsiScreen();
          screen.write(output);
          return { rec, screen, clipped: !!outputClipped };
        });
        if (m.before === undefined) {
          t.commands = views;
          t.loaded = true;
          t.screen = m.commands.find((c) => c.screen)?.seq;
          const live = m.commands.find((c) => c.mode);
          t.keys = live?.mode === 'keys' ? live.seq : undefined;
          t.hidden = live?.mode === 'hidden';
          // Its terminal starts from what the command printed so far.
          if (live?.mode === 'keys' && !this.termListeners.has(tabKey(m.proj, m.tab))) this.termBacklog.set(tabKey(m.proj, m.tab), live.output.slice(-200_000));
        } else {
          t.commands = [...views, ...t.commands];
          t.loadingMore = false;
        }
        t.more = m.more;
        break;
      }
      case 'cmdStart': {
        const t = this.tab(m.proj, m.tab);
        if (!t.loaded) return;
        t.commands = [...t.commands, { rec: m.cmd, screen: new AnsiScreen(), clipped: false }];
        break;
      }
      case 'output': {
        const t = this.tabs.get(tabKey(m.proj, m.tab));
        const c = t?.loaded ? t.commands.findLast((x) => x.rec.seq === m.seq) : undefined;
        if (!c) return;
        c.screen.write(m.data);
        // A command with a terminal of its own is shown there as well.
        if (t?.keys === m.seq) this.toTerm(tabKey(m.proj, m.tab), m.data);
        this.notifySoon();
        return;
      }
      case 'ttyMode': {
        const k = tabKey(m.proj, m.tab);
        const t = this.tabs.get(k);
        if (!t?.loaded || t.commands.at(-1)?.rec.seq !== m.seq || t.commands.at(-1)?.rec.end !== undefined) return;
        t.hidden = m.mode === 'hidden';
        if (m.mode === 'keys' && t.keys !== m.seq) {
          t.keys = m.seq;
          if (t.screen === undefined) {
            this.termBacklog.delete(k);
            this.toTerm(k, m.replay ?? '');
          }
        }
        break;
      }
      case 'completed':
        this.completions.get(m.id)?.(m);
        return;
      case 'term': {
        const k = tabKey(m.proj, m.tab);
        const t = this.tabs.get(k);
        if (!t?.loaded) return;
        // A command that already has a terminal keeps it, and its backlog, through a full-screen program.
        const kept = t.keys !== undefined;
        if (m.open && !kept) this.termBacklog.set(k, '');
        if (m.data) this.toTerm(k, m.data);
        const next = m.close ? undefined : m.open ? m.seq : t.screen;
        if (next === t.screen) return;
        t.screen = next;
        if (m.close && !kept) this.termBacklog.delete(k);
        break;
      }
      case 'cmdEnd': {
        const t = this.tabs.get(tabKey(m.proj, m.tab));
        const took = (m.cmd.end ?? m.cmd.start) - m.cmd.start;
        if (took >= 10_000) this.attention(m.proj, m.tab, m.cmd.exit === 0 ? 'Command finished' : 'Command failed', m.cmd.text.slice(0, 120));
        if (!t?.loaded) {
          if (took >= 10_000) break;
          return;
        }
        if (t.screen === m.cmd.seq) t.screen = undefined;
        if (t.keys === m.cmd.seq) {
          t.keys = undefined;
          this.termBacklog.delete(tabKey(m.proj, m.tab));
        }
        t.hidden = false;
        t.commands = t.commands.map((c) => (c.rec.seq === m.cmd.seq ? { ...c, rec: m.cmd } : c));
        break;
      }
      case 'claudeHistory': {
        const t = this.claudeTab(m.proj, m.tab);
        if (m.before === undefined) {
          t.events = m.events;
          t.live = m.live;
          t.queued = m.queued;
          t.commands = m.commands;
          t.models = m.models;
          t.tasks = m.tasks;
          t.context = m.context;
          this.setQuota(this.agentOf(m.proj, m.tab).id, m.quota ?? null);
          t.loaded = true;
        } else {
          t.events = [...m.events, ...t.events];
          t.loadingMore = false;
        }
        t.more = m.more;
        break;
      }
      case 'claudeContext': {
        const t = this.claude.get(tabKey(m.proj, m.tab));
        if (!t) return;
        t.context = m.context;
        break;
      }
      case 'claudeQuota':
        this.setQuota(m.agent, m.quota);
        break;
      case 'claudeTasks': {
        const t = this.claude.get(tabKey(m.proj, m.tab));
        if (!t) return;
        t.tasks = m.tasks;
        break;
      }
      case 'worktrees': {
        const old = this.worktrees.get(m.proj);
        this.worktrees.set(m.proj, { list: m.list, error: m.error, op: m.op ? { ...m.op, n: (old?.op?.n ?? 0) + 1 } : old?.op });
        break;
      }
      case 'claudeModels':
        this.claudeTab(m.proj, m.tab).models = m.models;
        break;
      case 'claudeCommands':
        this.claudeTab(m.proj, m.tab).commands = m.commands;
        break;
      case 'claudeEvent': {
        const t = this.claude.get(tabKey(m.proj, m.tab));
        if (!t?.loaded) {
          // Not on screen yet, but its tab can still be marked.
          const ev = m.event;
          if (ev.k === 'result') this.attention(m.proj, m.tab, ev.ok ? 'Claude finished' : 'Claude stopped', '');
          else if (ev.k === 'tool' && ev.perm === 'pending' && !this.asked.has(ev.id)) {
            this.asked.add(ev.id);
            this.attention(m.proj, m.tab, 'Claude is waiting for you', ev.permTitle ?? ev.name);
          } else if (ev.k === 'signin' && ev.why !== 'asked') this.attention(m.proj, m.tab, 'Claude is waiting for you', 'It needs you to sign in');
          else return;
          break;
        }
        const e = m.event;
        const at = t.events.findLastIndex((x) => x.seq === e.seq);
        if (at >= 0) t.events = t.events.map((x, i) => (i === at ? e : x));
        else t.events = [...t.events, e];
        // The finished text replaces what was streamed for it.
        if ((e.k === 'text' && !e.parent) || e.k === 'result' || e.k === 'error') t.live = '';
        if (e.k === 'signin' && e.state === 'open' && e.why !== 'asked') this.attention(m.proj, m.tab, 'Claude is waiting for you', 'It needs you to sign in');
        if (e.k === 'result') this.attention(m.proj, m.tab, e.ok ? 'Claude finished' : 'Claude stopped', '');
        else if (e.k === 'tool' && e.perm === 'pending' && !this.asked.has(e.id)) {
          this.asked.add(e.id);
          this.attention(m.proj, m.tab, 'Claude is waiting for you', e.permTitle ?? e.name);
        }
        break;
      }
      case 'fsList': {
        const t = this.filesTab(m.proj, m.tab);
        // A failed attempt keeps the folder that is on screen and only reports the error.
        t.list = m.error && t.list ? { ...t.list, error: `${m.path}: ${m.error}` } : m;
        break;
      }
      case 'browserFrame':
        this.frameListeners.get(tabKey(m.proj, m.tab))?.(m);
        return;
      case 'displayFrame':
        this.displayListeners.get(m.proj)?.(m);
        return;
      case 'displayState':
        this.displays.set(m.proj, { loaded: true, state: m.state, error: m.error });
        break;
      case 'browserState':
        this.browsers.set(tabKey(m.proj, m.tab), { loaded: true, state: m.state, error: m.error });
        break;
      case 'tabRevealed':
      case 'shellDraft':
      case 'fsRevealed':
        this.revealed = { proj: m.proj, tab: m.tab, from: m.type === 'tabRevealed' ? m.from : undefined };
        break;
      case 'fsSaved': {
        const t = this.filesTab(m.proj, m.tab);
        if (m.file && t.file?.path === m.file.path) t.file = m.file;
        t.saved = { n: ++this.saves, path: m.path, ok: !!m.file, conflict: !!m.conflict, error: m.error };
        break;
      }
      case 'fsFile': {
        const t = this.filesTab(m.proj, m.tab);
        t.file = m.file ?? undefined;
        t.fileError = m.error;
        break;
      }
      case 'claudeQueue': {
        const t = this.claude.get(tabKey(m.proj, m.tab));
        if (!t) return;
        t.queued = m.queued;
        break;
      }
      case 'claudeImage': {
        const k = `${tabKey(m.proj, m.tab)}#${m.seq}#${m.n}`;
        this.imagesAsked.delete(k);
        if (!m.image) this.images.set(k, null);
        else {
          const bytes = Uint8Array.from(atob(m.image.data), (c) => c.charCodeAt(0));
          this.images.set(k, URL.createObjectURL(new Blob([bytes], { type: m.image.mime })));
        }
        break;
      }
      case 'claudeDelta': {
        const t = this.claude.get(tabKey(m.proj, m.tab));
        if (!t?.loaded) return;
        t.live += m.text;
        this.notifySoon();
        return;
      }
      case 'tabCwd':
        this.projects = this.projects.map((p) =>
          p.id !== m.proj
            ? p
            : { ...p, tabs: p.tabs.map((t) => (t.id === m.tab ? { ...t, cwd: m.cwd } : t)) },
        );
        break;
      case 'error':
        this.error = m.message;
        clearTimeout(this.errorTimer);
        this.errorTimer = window.setTimeout(() => this.clearError(), 6000);
        break;
    }
    this.notify();
  }
}

export const conn = new Conn();

/** Re-renders the calling component whenever connection state changes. */
export function useConn(): Conn {
  useSyncExternalStore(conn.subscribe, conn.getVersion);
  return conn;
}
