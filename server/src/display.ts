// A project's screen: a place on the server where programs with windows can open them, shown
// in Display tabs. The screen is Xvfb, an X server that draws into memory. It keeps the picture
// in a file, which is read here and compared with the last reading, so that only the parts that
// changed are sent. The mouse and keyboard go the other way through x11.ts.
//
// Linux only, and it needs Xvfb installed. A window manager (openbox, or the one named in
// LIGHTSHELL_WM) is started on the screen when there is one, so that windows have a title bar
// and can be moved and resized; without one they open where they please and stay there.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import type { DisplayInput, DisplayState } from './protocol.js';
import { X11, keysymOf } from './x11.js';

const XVFB = process.env.LIGHTSHELL_XVFB || 'Xvfb';
const WM = process.env.LIGHTSHELL_WM ?? 'openbox';

/** Whether windows of what shells start go to the project's screen without being asked to: not with LIGHTSHELL_WINDOWS=desktop. */
export const shellScreens = (): boolean => process.platform === 'linux' && process.env.LIGHTSHELL_WINDOWS !== 'desktop' && installed(XVFB);

export const NO_XVFB =
  'Showing windows needs Xvfb on the server, which is not installed. On Debian or Ubuntu: sudo apt install xvfb. Then start the screen again.';

/** The picture is compared in pieces this size, and a piece is sent whole when anything in it changed. */
const TILE = 64;
const BAND = 32;
/** How often the screen is read while it is changing, and at the least while it is still. */
const QUICK_MS = 40;
const SLOW_MS = 250;
/** From when a window manager says it is there until it is sure to notice windows. */
const WM_READY_MS = 100;
/** One turn of the wheel in a browser is about this many of its pixels. */
const NOTCH = 100;

/** Parts of the screen that changed, and their pixels. */
export interface Frame {
  width: number;
  height: number;
  /** The whole screen, for a viewer who has none of it yet. */
  full: boolean;
  /** x, y, width, height of each part. */
  rects: number[][];
  /** The parts' pixels one after the other, as RGBA, deflated and in base64. */
  data: string;
}

interface Hooks {
  frame(f: Frame): void;
  /** A viewer has more waiting to be sent than it takes in: pictures wait. */
  busy(): boolean;
  /** A window opened on it. */
  window(): void;
  /** The screen ended by itself. */
  gone(error?: string): void;
}

export class Screen {
  private cur: Buffer;
  private prev: Buffer;
  private timer: NodeJS.Timeout | undefined;
  private watching = false;
  private stopped = false;
  private quiet = 0;
  private lastInput = 0;
  private wheel = { x: 0, y: 0 };

  private constructor(
    readonly state: DisplayState,
    private dir: string,
    private child: ChildProcess,
    private wm: ChildProcess | undefined,
    private x: X11,
    private fd: number,
    /** Where the pixels start in the file, and how many bytes a row takes. */
    private at: number,
    private stride: number,
    private hooks: Hooks,
  ) {
    this.cur = Buffer.alloc(state.height * stride);
    this.prev = Buffer.alloc(state.height * stride);
    child.on('exit', () => {
      const was = this.stopped;
      this.stop();
      if (!was) hooks.gone('The screen stopped by itself.');
    });
  }

  static async start(width: number, height: number, hooks: Hooks): Promise<Screen> {
    if (process.platform !== 'linux') throw new Error('A screen for windows can be had only on a Linux server.');
    // In memory when it can be: the picture is read many times a second.
    const dir = mkdtempSync(join(existsSync('/dev/shm') ? '/dev/shm' : tmpdir(), 'lightshell-screen-'));
    const auth = join(dir, 'auth');
    const cookie = randomBytes(16);
    writeFileSync(auth, authEntry(cookie), { mode: 0o600 });
    let child: ChildProcess | undefined;
    try {
      // -displayfd: Xvfb picks a display number that is free and says which.
      child = spawn(XVFB, ['-displayfd', '3', '-screen', '0', `${width}x${height}x24`, '-fbdir', dir, '-auth', auth, '-nolisten', 'tcp', '-noreset'], {
        stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
      });
      const n = await displayNumber(child);
      const env = { DISPLAY: `:${n}`, XAUTHORITY: auth, WAYLAND_DISPLAY: '', GDK_BACKEND: 'x11', QT_QPA_PLATFORM: 'xcb' };
      // For shells that were open before: `. FILE` in one makes its programs open here.
      writeFileSync(join(dir, 'env.sh'), Object.entries(env).map(([k, v]) => `export ${k}='${v}'\n`).join(''), { mode: 0o600 });

      const fd = openSync(join(dir, 'Xvfb_screen0'), 'r');
      try {
        const head = Buffer.alloc(100);
        readSync(fd, head, 0, 100, 0);
        // An XWD file: a header of big-endian numbers, a colour table, then the rows.
        const [headSize, , , depth, w, h, , byteOrder, , , , bpp, stride, , red] = Array.from({ length: 25 }, (_, i) => head.readUInt32BE(4 * i));
        const colours = head.readUInt32BE(4 * 19);
        if (depth !== 24 || bpp !== 32 || byteOrder !== 0 || red !== 0xff0000 || w !== width || h !== height) throw new Error('the screen keeps its picture in a form that is not understood');
        const x = await X11.connect(n, cookie);
        x.windows(() => hooks.window());
        const wm = startWm({ ...process.env, ...env });
        if (wm) await settled(x, wm.child);
        return new Screen({ display: env.DISPLAY, width, height, env, envFile: join(dir, 'env.sh'), wm: wm?.name }, dir, child, wm?.child, x, fd, headSize + 12 * colours, stride, hooks);
      } catch (e) {
        closeSync(fd);
        throw e;
      }
    } catch (e) {
      child?.kill();
      rmSync(dir, { recursive: true, force: true });
      throw (e as { code?: string }).code === 'ENOENT' ? new Error(NO_XVFB) : e;
    }
  }

  get alive(): boolean {
    return !this.stopped;
  }

  /** Reads the screen while someone is looking, and not otherwise. */
  watch(on: boolean): void {
    this.watching = on;
    if (on && !this.timer && !this.stopped) this.timer = setTimeout(this.loop, 0);
  }

  private loop = (): void => {
    this.timer = undefined;
    if (!this.watching || this.stopped) return;
    let wait = QUICK_MS;
    if (!this.hooks.busy()) {
      const f = this.tick();
      if (f) {
        this.quiet = 0;
        this.hooks.frame(f);
      } else if (++this.quiet > 25 && Date.now() - this.lastInput > 1000) wait = Math.min(SLOW_MS, QUICK_MS + (this.quiet - 25) * 10);
    }
    this.timer = setTimeout(this.loop, wait);
  };

  /** What changed on the screen since the last reading; null when nothing did. */
  private tick(): Frame | null {
    const { width: w, height: h } = this.state;
    const { cur, prev, stride } = this;
    if (readSync(this.fd, cur, 0, h * stride, this.at) < h * stride) return null;
    const rects: number[][] = [];
    // Parts of the band above that changed, to grow downwards instead of starting anew.
    let above = new Map<number, number[]>();
    for (let y = 0; y < h; y += BAND) {
      const bh = Math.min(BAND, h - y);
      const here = new Map<number, number[]>();
      if (cur.compare(prev, y * stride, (y + bh) * stride, y * stride, (y + bh) * stride) !== 0) {
        let run = -1;
        // One step past the last piece, to end a part that reaches the right edge.
        for (let x = 0; x < w + TILE; x += TILE) {
          let dirty = false;
          if (x < w) {
            const tw = Math.min(TILE, w - x) * 4;
            for (let r = 0; r < bh && !dirty; r++) {
              const a = (y + r) * stride + x * 4;
              dirty = cur.compare(prev, a, a + tw, a, a + tw) !== 0;
            }
          }
          if (dirty && run < 0) run = x;
          else if (!dirty && run >= 0) {
            const rw = Math.min(x, w) - run;
            const up = above.get(run);
            if (up && up[2] === rw) {
              up[3] += bh;
              here.set(run, up);
            } else {
              const rect = [run, y, rw, bh];
              rects.push(rect);
              here.set(run, rect);
            }
            run = -1;
          }
        }
      }
      above = here;
    }
    this.cur = prev;
    this.prev = cur;
    return rects.length ? this.pack(rects, false) : null;
  }

  /** The whole screen as it is now. Those already looking get what changed first, so that all have the same. */
  full(): Frame {
    const f = this.tick();
    if (f) this.hooks.frame(f);
    return this.pack([[0, 0, this.state.width, this.state.height]], true);
  }

  private pack(rects: number[][], full: boolean): Frame {
    const from = this.prev;
    const out = Buffer.allocUnsafe(rects.reduce((n, r) => n + r[2] * r[3] * 4, 0));
    let o = 0;
    for (const [x, y, w, h] of rects) {
      for (let r = 0; r < h; r++) {
        let i = (y + r) * this.stride + x * 4;
        // The screen has blue first; a browser's canvas wants red first.
        for (const end = i + w * 4; i < end; i += 4, o += 4) {
          out[o] = from[i + 2];
          out[o + 1] = from[i + 1];
          out[o + 2] = from[i];
          out[o + 3] = 255;
        }
      }
    }
    return { width: this.state.width, height: this.state.height, full, rects, data: deflateRawSync(out, { level: 1 }).toString('base64') };
  }

  input(i: DisplayInput): void {
    if (this.stopped || !this.x.alive) return;
    this.lastInput = Date.now();
    this.quiet = 0;
    const at = (p: { x: number; y: number }) => this.x.move(clamp(p.x, 0, this.state.width - 1), clamp(p.y, 0, this.state.height - 1));
    switch (i.k) {
      case 'move':
        return at(i);
      case 'down':
      case 'up':
        at(i);
        return this.x.button(i.button === 1 ? 2 : i.button === 2 ? 3 : 1, i.k === 'down');
      case 'wheel': {
        at(i);
        // Buttons 4 and 5 are the wheel up and down, 6 and 7 left and right: a notch a click.
        for (const [axis, back, forth] of [['y', 4, 5], ['x', 6, 7]] as const) {
          this.wheel[axis] += Number(axis === 'y' ? i.dy : i.dx) || 0;
          const notches = clamp(Math.trunc(this.wheel[axis] / NOTCH), -8, 8);
          this.wheel[axis] -= notches * NOTCH;
          for (let n = 0; n < Math.abs(notches); n++) {
            this.x.button(notches < 0 ? back : forth, true);
            this.x.button(notches < 0 ? back : forth, false);
          }
        }
        return;
      }
      case 'key':
        return this.x.key(String(i.code || i.key), i.down ? keysymOf(String(i.key), String(i.code ?? '')) : 0, !!i.down);
      case 'text':
        return this.x.type(String(i.text ?? '').slice(0, 20_000));
      case 'release':
        return this.x.release();
    }
  }

  /** For the checks: where the pointer is. */
  pointer(): Promise<{ x: number; y: number }> {
    return this.x.pointer();
  }

  /** Ends the screen; the programs on it end with it. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    this.x.close();
    this.wm?.kill();
    this.child.kill();
    try {
      closeSync(this.fd);
    } catch {
      /* closed already */
    }
    rmSync(this.dir, { recursive: true, force: true });
  }
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(Number(n) || 0)));

/** An .Xauthority file with the one cookie, for any display: its number is not known when this is written. */
function authEntry(cookie: Buffer): Buffer {
  const name = Buffer.from('MIT-MAGIC-COOKIE-1');
  const sized = (b: Buffer) => Buffer.concat([Buffer.from([b.length >> 8, b.length & 0xff]), b]);
  return Buffer.concat([Buffer.from([0xff, 0xff]), sized(Buffer.alloc(0)), sized(Buffer.alloc(0)), sized(name), sized(cookie)]);
}

/** Waits for Xvfb to say which display it took. */
function displayNumber(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    let said = '';
    let errors = '';
    const timer = setTimeout(() => reject(new Error('Xvfb did not start in time.')), 15_000);
    const done = (fn: () => void) => {
      clearTimeout(timer);
      fn();
    };
    child.once('error', (e) => done(() => reject(e)));
    child.once('exit', () => done(() => reject(new Error(`Xvfb did not start${errors.trim() ? `: ${errors.trim().split('\n').slice(-3).join(' ')}` : '.'}`))));
    child.stderr?.on('data', (d) => (errors = (errors + d).slice(-2000)));
    (child.stdio[3] as NodeJS.ReadableStream).on('data', (d) => {
      said += d;
      if (said.includes('\n')) done(() => resolve(parseInt(said, 10)));
    });
  });
}

/**
 * Waits for the window manager to have taken the screen over: a window that opens while it does
 * is never shown. One that does not say when it has gets a second.
 */
async function settled(x: X11, wm: ChildProcess): Promise<void> {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  for (const until = Date.now() + 1000; Date.now() < until && wm.exitCode === null && wm.pid !== undefined; await pause(20)) {
    // It says so a little before it listens for windows.
    if (await x.managed()) return void (await pause(WM_READY_MS));
  }
}

function installed(file: string): boolean {
  return file.includes('/') ? existsSync(file) : (process.env.PATH ?? '').split(delimiter).some((d) => d && existsSync(join(d, file)));
}

function startWm(env: NodeJS.ProcessEnv): { name: string; child: ChildProcess } | undefined {
  const [file, ...args] = (WM === 'none' ? '' : WM).split(/\s+/);
  // Not installed: the screen works without, only less comfortably.
  if (!file || !installed(file)) return undefined;
  const child = spawn(file, args, { env, stdio: 'ignore' });
  child.once('error', () => undefined);
  return { name: file.split('/').pop()!, child };
}

/** The screens there are, one to a project. */
export class Displays {
  private screens = new Map<string, Screen>();
  private starting = new Map<string, Promise<Screen>>();

  get(proj: string): Screen | undefined {
    const s = this.screens.get(proj);
    return s?.alive ? s : undefined;
  }

  /** Starts a project's screen; one that is there already is the answer whatever size was asked. */
  start(proj: string, width: number, height: number, hooks: Hooks): Promise<Screen> {
    const have = this.get(proj);
    if (have) return Promise.resolve(have);
    let p = this.starting.get(proj);
    if (!p) {
      p = Screen.start(clamp(width, 320, 3840), clamp(height, 240, 2160), hooks).then((s) => {
        this.screens.set(proj, s);
        return s;
      });
      this.starting.set(proj, p);
      void p.catch(() => undefined).then(() => this.starting.delete(proj));
    }
    return p;
  }

  stop(proj: string): void {
    this.screens.get(proj)?.stop();
    this.screens.delete(proj);
  }

  shutdown(): void {
    for (const s of this.screens.values()) s.stop();
    this.screens.clear();
  }
}
