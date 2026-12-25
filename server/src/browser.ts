// Browser tabs: one headless Chromium on the server, one page per tab.
//
// The browser is an installed Chrome, Chromium or Edge, started on first use and driven over
// the DevTools protocol. Each page's picture is streamed to whoever is looking at the tab,
// their mouse and keyboard are forwarded to it, and Claude tabs get tools that drive the same
// page, so the user watches what Claude does.
//
// The browser runs on the server, so "localhost" in it is the development machine, which is
// the point: it can open apps that are being developed there.

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { WebSocket } from 'ws';
import { PageWatch } from './browserwatch.js';
import { toolsBin } from './tools.js';

export interface PageState {
  url: string;
  title: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  /** How many things went wrong since the page was loaded. */
  problems?: number;
  /** The test person whose browser this is. */
  person?: string;
}

export interface PageEvents {
  state(s: PageState): void;
  /** A JPEG of the page, base64. */
  frame(data: string, width: number, height: number): void;
  /** The page is gone (closed, crashed, or the browser exited). */
  gone(): void;
}

export interface MouseInput {
  kind: 'move' | 'down' | 'up' | 'wheel';
  x: number;
  y: number;
  button?: 'left' | 'middle' | 'right';
  /** Buttons held, as in MouseEvent.buttons. */
  buttons?: number;
  clicks?: number;
  dx?: number;
  dy?: number;
  mods?: number;
}

export interface KeyInput {
  kind: 'down' | 'up';
  /** KeyboardEvent.key and .code. */
  key: string;
  code: string;
  /** Alt 1, Ctrl 2, Meta 4, Shift 8. */
  mods?: number;
}

const DEFAULT_SIZE = { width: 1280, height: 800 };

export function findBrowser(): string | undefined {
  const override = process.env.LIGHTSHELL_BROWSER;
  if (override) return override;
  // A browser install.sh put there comes first; on macOS nothing else looks at PATH.
  const candidates: string[] = process.platform === 'win32' ? [] : [join(toolsBin, 'chrome')];
  if (process.platform === 'win32') {
    for (const root of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
      if (!root) continue;
      candidates.push(join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(join(root, 'Chromium', 'Application', 'chrome.exe'));
      candidates.push(join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'chrome'];
    for (const dir of (process.env.PATH ?? '').split(delimiter)) for (const n of names) if (dir) candidates.push(join(dir, n));
    candidates.push('/snap/bin/chromium');
  }
  return candidates.find((p) => existsSync(p));
}

/**
 * The snap a browser program comes from, if it does: a command in /snap/bin, or the small
 * script Ubuntu puts in /usr/bin that starts one.
 */
export function snapOf(exe: string): string | undefined {
  try {
    if (basename(realpathSync(exe)) === 'snap') return basename(exe).split('.')[0];
    if (statSync(exe).size > 16_384) return undefined;
    const text = readFileSync(exe, 'utf8');
    return text.startsWith('#!') ? /\/snap\/bin\/([a-z0-9][a-z0-9-]*)/.exec(text)?.[1] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where the browser keeps its profile. A snap is confined: of the home folder it may write
 * only to what is not hidden, and the data folder usually is (~/.lightshell), so its profile
 * goes to the folder snaps are given for their own data, one per data folder.
 */
export function profileFor(exe: string, profileDir: string, home = homedir()): string {
  const snap = snapOf(exe);
  if (!snap) return profileDir;
  return join(home, 'snap', snap, 'common', 'lightshell', createHash('sha256').update(profileDir).digest('hex').slice(0, 12));
}

/** What the user typed in the address bar, as a URL the browser may open. */
export function toUrl(typed: string): string {
  const t = typed.trim();
  if (!t || t === 'about:blank') return 'about:blank';
  if (/^https?:\/\//i.test(t)) return t;
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(t)) throw new Error('only http and https addresses can be opened');
  const local = /^(localhost|127\.|\[::1\]|\d+\.\d+\.\d+\.\d+)/i.test(t);
  return `${local ? 'http' : 'https'}://${t}`;
}

// ---------- DevTools protocol ----------

type Params = Record<string, unknown>;

class Cdp {
  private next = 1;
  private waits = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  onEvent: (session: string | undefined, method: string, params: any) => void = () => undefined;
  onClose: () => void = () => undefined;

  private constructor(private ws: WebSocket) {
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString()) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: unknown; sessionId?: string };
      if (m.id !== undefined) {
        const w = this.waits.get(m.id);
        this.waits.delete(m.id);
        if (m.error) w?.reject(new Error(m.error.message));
        else w?.resolve(m.result);
      } else if (m.method) {
        try {
          this.onEvent(m.sessionId, m.method, m.params);
        } catch {
          /* one bad event must not end the connection */
        }
      }
    });
    ws.on('close', () => {
      for (const w of this.waits.values()) w.reject(new Error('the browser closed'));
      this.waits.clear();
      this.onClose();
    });
    ws.on('error', () => ws.close());
  }

  static connect(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
      ws.once('open', () => resolve(new Cdp(ws)));
      ws.once('error', reject);
    });
  }

  send<T = any>(method: string, params: Params = {}, sessionId?: string): Promise<T> {
    if (this.ws.readyState !== this.ws.OPEN) return Promise.reject(new Error('the browser closed'));
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.waits.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

// ---------- keys ----------

const VK: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Escape: 27, ' ': 32, PageUp: 33, PageDown: 34,
  End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46, Meta: 91,
};
for (let i = 1; i <= 12; i++) VK[`F${i}`] = 111 + i;

function vkOf(key: string): number {
  if (VK[key]) return VK[key];
  if (key.length === 1) {
    const c = key.toUpperCase().charCodeAt(0);
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90)) return c;
  }
  return 0;
}

const codeOf = (key: string) =>
  key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key.length === 1 && /\d/.test(key) ? `Digit${key}` : key === ' ' ? 'Space' : key;

const MOD_BITS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, shift: 8 };
const KEY_NAMES: Record<string, string> = {
  enter: 'Enter', return: 'Enter', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'Backspace', delete: 'Delete',
  space: ' ', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight', home: 'Home', end: 'End',
  pageup: 'PageUp', pagedown: 'PageDown', insert: 'Insert',
};

/** Parses a key chord such as "Enter" or "Control+a". */
export function parseChord(chord: string): { key: string; mods: number } {
  const parts = chord.split('+').map((p) => p.trim()).filter(Boolean);
  if (chord.trim().endsWith('+') && chord.trim().length > 1) parts.push('+');
  if (!parts.length) throw new Error('no key given');
  let mods = 0;
  for (const p of parts.slice(0, -1)) {
    const bit = MOD_BITS[p.toLowerCase()];
    if (!bit) throw new Error(`unknown modifier "${p}"`);
    mods |= bit;
  }
  const last = parts[parts.length - 1];
  const key = KEY_NAMES[last.toLowerCase()] ?? (/^f\d{1,2}$/i.test(last) ? last.toUpperCase() : last);
  if (key.length !== 1 && !vkOf(key)) throw new Error(`unknown key "${last}"`);
  return { key, mods };
}

// ---------- page scripts ----------

/** Lists what can be clicked or typed into, and remembers the elements for clicking by number. */
const READ_PAGE = `(() => {
  const sel = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=menuitem],[role=option],[role=switch],[onclick],[contenteditable=""],[contenteditable=true]';
  const refs = (window.__lightshellRefs = []);
  const lines = [];
  for (const e of document.querySelectorAll(sel)) {
    if (refs.length >= 300) break;
    const r = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    if (r.width <= 0 || r.height <= 0 || s.visibility === 'hidden' || s.display === 'none' || e.disabled) continue;
    const tag = e.tagName.toLowerCase();
    const label = (e.getAttribute('aria-label') || (tag === 'input' || tag === 'textarea' || tag === 'select' ? '' : e.innerText) ||
      e.placeholder || e.getAttribute('name') || e.title || e.getAttribute('alt') || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
    let extra = '';
    if (tag === 'input') extra += ' type=' + (e.type || 'text');
    if (tag === 'a') extra += ' href=' + String(e.getAttribute('href')).slice(0, 80);
    if ((tag === 'input' || tag === 'textarea') && e.type !== 'password' && e.value) extra += ' value=' + JSON.stringify(String(e.value).slice(0, 60));
    if (tag === 'select') extra += ' value=' + JSON.stringify(e.value);
    if (e.type === 'checkbox' || e.type === 'radio') extra += e.checked ? ' checked' : ' unchecked';
    refs.push(e);
    lines.push('[' + refs.length + '] ' + tag + extra + ' ' + JSON.stringify(label));
  }
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n');
  return { url: location.href, title: document.title, text: text.slice(0, 15000), cut: text.length > 15000,
    elements: lines, scroll: Math.round(scrollY) + ' of ' + Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)) };
})()`;

const centerOf = (find: string) => `(() => {
  const e = ${find};
  if (!e) return null;
  e.scrollIntoView({ block: 'center', inline: 'center' });
  const r = e.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`;

const BY_TEXT = (text: string) => `(() => {
  const want = ${JSON.stringify(text.toLowerCase())};
  const sel = 'a,button,input[type=submit],input[type=button],[role=button],[role=link],[role=tab],[role=menuitem],summary,label';
  let best = null;
  for (const e of document.querySelectorAll(sel)) {
    const r = e.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const t = (e.getAttribute('aria-label') || e.innerText || e.value || '').trim().toLowerCase();
    if (t === want) return e;
    if (!best && t.includes(want)) best = e;
  }
  return best;
})()`;

/** Where the field for the email address or the password of a sign-in form is: one with a single password in it, as signing up has. */
const FORM = (what: 'email' | 'password') => `(() => {
  const seen = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !e.disabled; };
  const pass = [...document.querySelectorAll('input[type=password]')].filter(seen);
  if (pass.length !== 1) return null;
  const all = [...(pass[0].form || document).querySelectorAll('input')].filter(seen);
  const before = all.slice(0, all.indexOf(pass[0])).filter((e) => /^(text|email|)$/.test(e.type));
  const e = ${what === 'password'} ? pass[0] : before.find((e) => e.type === 'email' || /e-?mail|user|login/i.test(e.name + e.id + e.autocomplete + e.placeholder)) || before.at(-1);
  if (!e) return null;
  e.scrollIntoView({ block: 'center' });
  const r = e.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`;

// ---------- one page ----------

export class BrowserPage {
  state: PageState = { url: 'about:blank', title: '', loading: false, canBack: false, canForward: false };
  /** Console output and page errors, newest last. */
  console: string[] = [];
  private size = { ...DEFAULT_SIZE };
  /** Picture pixels per page pixel, so text stays sharp on dense screens. */
  private scale = 1;
  private mainFrame = '';
  private casting = false;
  private closed = false;
  private refreshing: Promise<void> | undefined;
  private loadWaiters = new Set<() => void>();
  readonly watch: PageWatch;

  constructor(
    private cdp: Cdp,
    readonly targetId: string,
    readonly session: string,
    private events: PageEvents,
    person?: string,
  ) {
    if (person) this.state.person = person;
    this.watch = new PageWatch(
      (method, params) => this.send(method, params),
      () => {
        this.state = { ...this.state, problems: this.watch.list.length || undefined };
        this.events.state(this.state);
      },
    );
  }

  private send<T = any>(method: string, params: Params = {}): Promise<T> {
    return this.cdp.send<T>(method, params, this.session);
  }

  async init(): Promise<void> {
    await Promise.all([this.send('Page.enable'), this.send('Runtime.enable'), this.watch.init()]);
    const tree = await this.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
    this.mainFrame = tree.frameTree.frame.id;
    await this.applySize();
  }

  private applySize(): Promise<unknown> {
    return this.send('Emulation.setDeviceMetricsOverride', { ...this.size, deviceScaleFactor: this.scale, mobile: false });
  }

  /** Called for every protocol event of this page. */
  onEvent(method: string, p: any): void {
    // Another page is asked for: what went wrong on this one is over.
    if (method === 'Network.requestWillBeSent' && p.type === 'Document' && p.frameId === this.mainFrame && !p.redirectResponse) this.watch.clear();
    this.watch.onEvent(method, p);
    switch (method) {
      case 'Page.screencastFrame':
        void this.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => undefined);
        this.events.frame(p.data, this.size.width, this.size.height);
        break;
      case 'Page.frameStartedLoading':
        if (p.frameId === this.mainFrame) this.setLoading(true);

        break;
      case 'Page.frameStoppedLoading':
        if (p.frameId === this.mainFrame) {
          this.setLoading(false);
          void this.refresh();
        }
        break;
      case 'Page.frameNavigated':
        if (!p.frame.parentId) {
          this.mainFrame = p.frame.id;
          void this.refresh();
        }
        break;
      case 'Page.navigatedWithinDocument':
      case 'Page.loadEventFired':
      case 'Page.domContentEventFired':
        void this.refresh();
        break;
      case 'Page.javascriptDialogOpening':
        // Nobody can answer a dialog in a streamed picture, so it is accepted and noted.
        this.log(`[${p.type} dialog, accepted] ${p.message}`);
        void this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => undefined);
        break;
      case 'Runtime.consoleAPICalled':
        this.log(`[${p.type}] ${(p.args as any[]).map((a) => a.value ?? a.description ?? a.type).join(' ')}`);
        break;
      case 'Runtime.exceptionThrown':
        this.log(`[uncaught] ${p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? 'error'}`);
        break;
      case 'Inspector.targetCrashed':
        this.log('[the page crashed]');
        break;
      default:
        break;
    }
  }

  private log(line: string): void {
    this.console.push(line.slice(0, 2000));
    if (this.console.length > 200) this.console.splice(0, this.console.length - 200);
  }

  private setLoading(loading: boolean): void {
    if (this.state.loading === loading) return;
    this.state = { ...this.state, loading };
    this.events.state(this.state);
    if (!loading) {
      for (const w of this.loadWaiters) w();
      this.loadWaiters.clear();
    }
  }

  /** Re-reads the address, title and history position. */
  private refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      await new Promise((r) => setTimeout(r, 30));
      this.refreshing = undefined;
      if (this.closed) return;
      try {
        const h = await this.send<{ currentIndex: number; entries: { url: string; title: string }[] }>('Page.getNavigationHistory');
        const cur = h.entries[h.currentIndex];
        const next: PageState = {
          ...this.state,
          url: cur?.url ?? this.state.url,
          title: cur?.title ?? '',
          loading: this.state.loading,
          canBack: h.currentIndex > 0,
          canForward: h.currentIndex < h.entries.length - 1,
        };
        if (JSON.stringify(next) !== JSON.stringify(this.state)) {
          this.state = next;
          this.events.state(next);
        }
      } catch {
        /* the page is going away */
      }
    })();
    return this.refreshing;
  }

  /** Resolves when the page has stopped loading and had a moment to settle. */
  async settled(maxMs = 10_000): Promise<void> {
    await new Promise((r) => setTimeout(r, 250));
    if (this.state.loading) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.loadWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, maxMs);
        this.loadWaiters.add(done);
      });
      await new Promise((r) => setTimeout(r, 150));
    }
    await this.refresh();
  }

  async navigate(typed: string): Promise<void> {
    const url = toUrl(typed);
    await this.watch.guard();
    const r = await this.send<{ errorText?: string }>('Page.navigate', { url });
    // A failed load still shows the browser's own error page; say why it failed.
    if (r.errorText && r.errorText !== 'net::ERR_ABORTED') {
      await this.refresh();
      throw new Error(`could not open ${url}: ${r.errorText}`);
    }
  }

  async history(step: -1 | 1): Promise<void> {
    const h = await this.send<{ currentIndex: number; entries: { id: number }[] }>('Page.getNavigationHistory');
    const to = h.entries[h.currentIndex + step];
    if (to) await this.send('Page.navigateToHistoryEntry', { entryId: to.id });
  }

  async reload(): Promise<unknown> {
    await this.watch.guard();
    return this.send('Page.reload');
  }

  stop(): Promise<unknown> {
    return this.send('Page.stopLoading');
  }

  async resize(width: number, height: number, scale = this.scale): Promise<void> {
    const w = Math.max(320, Math.min(2560, Math.round(width)));
    const h = Math.max(240, Math.min(1600, Math.round(height)));
    const s = Number.isFinite(scale) ? Math.max(1, Math.min(2, Math.round(scale * 4) / 4)) : 1;
    if (w === this.size.width && h === this.size.height && s === this.scale) return;
    this.size = { width: w, height: h };
    this.scale = s;
    await this.applySize();
    if (this.casting) await this.startCast(true);
  }

  /** Streams the page's picture while someone is looking at it. */
  async startCast(restart = false): Promise<void> {
    if (this.casting && !restart) return;
    if (this.casting) await this.send('Page.stopScreencast').catch(() => undefined);
    this.casting = true;
    await this.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: Math.round(this.size.width * this.scale), maxHeight: Math.round(this.size.height * this.scale), everyNthFrame: 1 });
  }

  async stopCast(): Promise<void> {
    if (!this.casting) return;
    this.casting = false;
    await this.send('Page.stopScreencast').catch(() => undefined);
  }

  /**
   * The page as it looks now. The screencast only sends a frame when something changes.
   * `plain` gives one picture pixel per page pixel, so positions in it can be clicked as they are.
   */
  async screenshot(quality = 70, plain = false): Promise<{ data: string; width: number; height: number }> {
    const clip = plain && this.scale !== 1 ? { clip: { x: 0, y: 0, ...this.size, scale: 1 / this.scale } } : {};
    const r = await this.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality, ...clip });
    return { data: r.data, ...this.size };
  }

  mouse(m: MouseInput): Promise<unknown> {
    const type = { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased', wheel: 'mouseWheel' }[m.kind];
    return this.send('Input.dispatchMouseEvent', {
      type,
      x: m.x,
      y: m.y,
      button: m.kind === 'move' || m.kind === 'wheel' ? 'none' : (m.button ?? 'left'),
      buttons: m.buttons ?? 0,
      clickCount: m.kind === 'down' || m.kind === 'up' ? (m.clicks ?? 1) : 0,
      deltaX: m.dx ?? 0,
      deltaY: m.dy ?? 0,
      modifiers: m.mods ?? 0,
    });
  }

  key(k: KeyInput): Promise<unknown> {
    const mods = k.mods ?? 0;
    const chord = (mods & 6) !== 0; // Ctrl or Meta held: a shortcut, not typing
    const text = k.kind === 'down' && !chord ? (k.key.length === 1 ? k.key : k.key === 'Enter' ? '\r' : undefined) : undefined;
    return this.send('Input.dispatchKeyEvent', {
      type: k.kind === 'up' ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown',
      key: k.key,
      code: k.code || codeOf(k.key),
      windowsVirtualKeyCode: vkOf(k.key),
      nativeVirtualKeyCode: vkOf(k.key),
      modifiers: mods,
      text,
      unmodifiedText: text,
    });
  }

  async press(chord: string): Promise<void> {
    const { key, mods } = parseChord(chord);
    await this.key({ kind: 'down', key, code: codeOf(key), mods });
    await this.key({ kind: 'up', key, code: codeOf(key), mods });
  }

  /** Types text into whatever has focus, as a paste would. */
  insertText(text: string): Promise<unknown> {
    return this.send('Input.insertText', { text });
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value?: T; description?: string }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true, userGesture: true },
    );
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return (r.result.value ?? (r.result.description as T)) as T;
  }

  read(): Promise<{ url: string; title: string; text: string; cut: boolean; elements: string[]; scroll: string }> {
    return this.evaluate(READ_PAGE);
  }

  async clickAt(x: number, y: number, clicks = 1): Promise<void> {
    await this.mouse({ kind: 'move', x, y });
    await this.mouse({ kind: 'down', x, y, buttons: 1, clicks });
    await this.mouse({ kind: 'up', x, y, clicks });
  }

  /** Clicks an element numbered by the last read(), or the first one showing the given text. */
  async clickElement(target: { ref?: number; text?: string }): Promise<void> {
    const find = target.ref !== undefined ? `(window.__lightshellRefs || [])[${Number(target.ref) - 1}]` : BY_TEXT(target.text ?? '');
    const at = await this.evaluate<{ x: number; y: number } | null>(centerOf(find));
    if (!at) {
      throw new Error(target.ref !== undefined ? `there is no element ${target.ref}; read the page again, it may have changed` : `nothing on the page shows "${target.text}"`);
    }
    await this.clickAt(at.x, at.y);
  }

  /** Signs in with the page's own form, when it shows one. Answers whether it did. */
  async signIn(email: string, password: string): Promise<boolean> {
    const at = await this.evaluate<{ x: number; y: number } | null>(FORM('email'));
    if (!at) return false;
    for (const [what, value] of [['email', email], ['password', password]] as const) {
      const f = await this.evaluate<{ x: number; y: number } | null>(FORM(what));
      if (!f) return false;
      await this.clickAt(f.x, f.y, 3);
      await this.insertText(value);
    }
    await this.press('Enter');
    return true;
  }

  /** What another page in this one's place takes over. */
  get view(): { width: number; height: number; scale: number; casting: boolean } {
    return { ...this.size, scale: this.scale, casting: this.casting };
  }

  markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.loadWaiters) w();
    this.loadWaiters.clear();
    this.events.gone();
  }
}

// ---------- the browser ----------

export class BrowserHost {
  private proc: ChildProcess | undefined;
  private cdp: Promise<Cdp> | undefined;
  private pages = new Map<string, Promise<BrowserPage>>();
  private bySession = new Map<string, BrowserPage>();
  private byTarget = new Map<string, BrowserPage>();
  private stopping = false;
  /** The browser each test person has for themselves, with its own sign-ins, and which one a page is in. */
  private contexts = new Map<string, string>();
  private persons = new Map<string, { id: string; name: string }>();

  constructor(private profileDir: string) {}

  private launch(): Promise<Cdp> {
    const exe = findBrowser();
    if (!exe) {
      return Promise.reject(
        new Error('No Chrome, Chromium or Edge was found on the server. Install one, or set LIGHTSHELL_BROWSER to its program file.'),
      );
    }
    const profile = profileFor(exe, this.profileDir);
    mkdirSync(profile, { recursive: true });
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--hide-scrollbars',
      `--window-size=${DEFAULT_SIZE.width},${DEFAULT_SIZE.height}`,
      // Chromium refuses to run its sandbox as root.
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
      ...(process.env.LIGHTSHELL_BROWSER_ARGS?.split(/\s+/).filter(Boolean) ?? []),
      'about:blank',
    ];
    const proc = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    this.proc = proc;
    return new Promise<Cdp>((resolve, reject) => {
      let err = '';
      let found = false;
      const fail = (why: string) => {
        if (found) return;
        found = true;
        proc.kill();
        reject(new Error(`The browser could not be started: ${why}`));
      };
      const timer = setTimeout(() => fail(`no answer from ${exe}. ${err.trim().split('\n').slice(-2).join(' ')}`), 20_000);
      proc.stderr!.on('data', (d: Buffer) => {
        if (found) return;
        err = (err + d.toString()).slice(-4000);
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
        if (!m) return;
        found = true;
        clearTimeout(timer);
        Cdp.connect(m[1]).then((cdp) => {
          cdp.onEvent = (session, method, params) => this.onEvent(session, method, params);
          cdp.onClose = () => this.onGone();
          Promise.all([
            cdp.send('Target.setDiscoverTargets', { discover: true }),
            cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => undefined),
          ]).then(() => resolve(cdp), reject);
        }, reject);
      });
      proc.on('error', (e) => {
        clearTimeout(timer);
        fail(e.message);
      });
      proc.on('exit', (code) => {
        clearTimeout(timer);
        fail(`it exited (${code}). If another lightshell is running with the same data folder, stop it first. ${err.trim().split('\n').slice(-2).join(' ')}`);
        if (this.proc === proc) this.onGone();
      });
    });
  }

  private connection(): Promise<Cdp> {
    if (!this.cdp) {
      const starting = this.launch();
      this.cdp = starting;
      starting.catch(() => {
        if (this.cdp === starting) this.cdp = undefined;
      });
    }
    return this.cdp;
  }

  private onEvent(session: string | undefined, method: string, p: any): void {
    if (session) {
      this.bySession.get(session)?.onEvent(method, p);
      return;
    }
    if (method === 'Target.targetCreated' && p.targetInfo.type === 'page' && p.targetInfo.openerId) {
      // A link opened a new window. There is one page per tab, so follow it in that page.
      const opener = this.byTarget.get(p.targetInfo.openerId);
      void this.adopt(opener, p.targetInfo.targetId);
    } else if (method === 'Target.targetDestroyed' || method === 'Target.targetCrashed') {
      this.byTarget.get(p.targetId)?.markClosed();
    }
  }

  private async adopt(opener: BrowserPage | undefined, targetId: string): Promise<void> {
    const cdp = await this.connection();
    try {
      // The new window's address is often not known yet when it is created.
      let url = '';
      for (let i = 0; i < 20 && !url; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const info = await cdp.send<{ targetInfo: { url: string } }>('Target.getTargetInfo', { targetId });
        if (info.targetInfo.url && info.targetInfo.url !== 'about:blank') url = info.targetInfo.url;
      }
      await cdp.send('Target.closeTarget', { targetId });
      if (opener && /^https?:/i.test(url)) await opener.navigate(url);
    } catch {
      /* the window closed by itself */
    }
  }

  private onGone(): void {
    this.cdp = undefined;
    this.proc = undefined;
    const all = [...this.bySession.values()];
    this.pages.clear();
    this.contexts.clear();
    this.bySession.clear();
    this.byTarget.clear();
    for (const p of all) p.markClosed();
  }

  has(key: string): boolean {
    return this.pages.has(key);
  }

  /** The page for a tab, created (and the browser started) when needed. */
  open(key: string, events: PageEvents, url?: string): Promise<BrowserPage> {
    let page = this.pages.get(key);
    if (!page) {
      page = (async () => {
        const cdp = await this.connection();
        const person = this.persons.get(key);
        let browserContextId = person && this.contexts.get(person.id);
        if (person && !browserContextId) {
          ({ browserContextId } = await cdp.send<{ browserContextId: string }>('Target.createBrowserContext', { disposeOnDetach: true }));
          this.contexts.set(person.id, browserContextId);
        }
        const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank', browserContextId });
        const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
        const p = new BrowserPage(cdp, targetId, sessionId, {
          ...events,
          gone: () => {
            this.bySession.delete(sessionId);
            this.byTarget.delete(targetId);
            // Another page may have taken its place already.
            if (this.pages.get(key) !== page) return;
            this.pages.delete(key);
            events.gone();
          },
        }, person?.name);
        this.bySession.set(sessionId, p);
        this.byTarget.set(targetId, p);
        await p.init();
        if (url && url !== 'about:blank') await p.navigate(url).catch(() => undefined);
        return p;
      })();
      this.pages.set(key, page);
      page.catch(() => {
        if (this.pages.get(key) === page) this.pages.delete(key);
      });
    }
    return page;
  }

  /**
   * Shows a tab's page as somebody else sees it: in a browser of their own, at the same address.
   * `id` tells people of different sandboxes apart; without one it is the ordinary browser again.
   */
  async become(key: string, person: { id: string; name: string } | undefined, events: PageEvents): Promise<BrowserPage> {
    const old = await this.pages.get(key)?.catch(() => undefined);
    if (this.persons.get(key)?.id === person?.id && old) return old;
    if (person) this.persons.set(key, person);
    else this.persons.delete(key);
    this.pages.delete(key);
    const page = await this.open(key, events, old?.state.url);
    if (old) {
      const { width, height, scale, casting } = old.view;
      const cdp = await this.connection();
      await cdp.send('Target.closeTarget', { targetId: old.targetId }).catch(() => undefined);
      old.markClosed();
      await page.resize(width, height, scale);
      if (casting) await page.startCast();
    }
    return page;
  }

  async close(key: string): Promise<void> {
    const page = await this.pages.get(key)?.catch(() => undefined);
    if (!page) return;
    const cdp = await this.connection().catch(() => undefined);
    await cdp?.send('Target.closeTarget', { targetId: page.targetId }).catch(() => undefined);
    page.markClosed();
    // Nothing left to show: let the browser go until it is needed again.
    if (!this.pages.size) await this.shutdown(false);
  }

  async shutdown(final = true): Promise<void> {
    if (final) this.stopping = true;
    const cdp = await this.cdp?.catch(() => undefined);
    const proc = this.proc;
    if (!proc) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill();
        resolve();
      }, 3000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      // Asking nicely lets the browser save its profile.
      if (cdp) cdp.send('Browser.close').catch(() => proc.kill());
      else proc.kill();
    });
  }
}
