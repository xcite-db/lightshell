// Connection to the lightshell server and the client-side copy of its state.

import { useSyncExternalStore } from 'react';
import type {
  BrowserState,
  SlashCmd,
  FileInfo,
  ClaudeEvent,
  ClientMsg,
  CommandRec,
  ProjectView,
  QueuedMsg,
  ServerInfo,
  ServerMsg,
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
}

type FsListMsg = Extract<ServerMsg, { type: 'fsList' }>;
export type { FileInfo };

export interface BrowserTabState {
  /** The server has answered: there is a page, or a reason there is none. */
  loaded: boolean;
  /** What the page shows; null when there is no page. */
  state: BrowserState | null;
  error?: string;
}

type BrowserFrame = Extract<ServerMsg, { type: 'browserFrame' }>;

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
  info: ServerInfo | null = null;
  error: string | null = null;
  tabs = new Map<string, TabState>();
  claude = new Map<string, ClaudeTabState>();
  files = new Map<string, FilesTabState>();
  browsers = new Map<string, BrowserTabState>();
  private frameListeners = new Map<string, (f: BrowserFrame) => void>();
  /** The Files tab a clicked path was opened in; a new object each time. */
  revealed: { proj: string; tab: string } | null = null;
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
      t = { loaded: false, events: [], more: false, loadingMore: false, live: '', queued: [], commands: [] };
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
    switch (m.type) {
      case 'authOk':
        this.status = 'online';
        this.info = m.info;
        this.retry = 0;
        if (m.token) {
          this.token = m.token;
          localStorage.setItem(TOKEN_KEY, m.token);
        }
        this.typed = null;
        break;
      case 'authFailed':
        this.status = 'needToken';
        // A remembered token that stopped working is not the user's mistake; just ask again.
        this.signInError = this.typed !== null ? (m.message ?? 'Sign-in failed.') : null;
        localStorage.removeItem(TOKEN_KEY);
        this.token = null;
        this.typed = null;
        break;
      case 'projects':
        this.projects = m.projects;
        break;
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
        this.notifySoon();
        return;
      }
      case 'cmdEnd': {
        const t = this.tabs.get(tabKey(m.proj, m.tab));
        if (!t?.loaded) return;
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
          t.loaded = true;
        } else {
          t.events = [...m.events, ...t.events];
          t.loadingMore = false;
        }
        t.more = m.more;
        break;
      }
      case 'claudeCommands':
        this.claudeTab(m.proj, m.tab).commands = m.commands;
        break;
      case 'claudeEvent': {
        const t = this.claude.get(tabKey(m.proj, m.tab));
        if (!t?.loaded) return;
        const e = m.event;
        const at = t.events.findLastIndex((x) => x.seq === e.seq);
        if (at >= 0) t.events = t.events.map((x, i) => (i === at ? e : x));
        else t.events = [...t.events, e];
        // The finished text replaces what was streamed for it.
        if ((e.k === 'text' && !e.parent) || e.k === 'result' || e.k === 'error') t.live = '';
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
      case 'browserState':
        this.browsers.set(tabKey(m.proj, m.tab), { loaded: true, state: m.state, error: m.error });
        break;
      case 'fsRevealed':
        this.revealed = { proj: m.proj, tab: m.tab };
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
