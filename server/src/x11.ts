// The little of the X11 protocol a Display tab needs to work a screen's mouse and keyboard:
// connecting with a cookie, the XTEST extension that plays input as if a person made it, and
// the keyboard's table of which key gives which character. Pictures do not come this way;
// display.ts reads them from the file Xvfb keeps the screen in.

import { connect, type Socket } from 'node:net';

const pad4 = (n: number) => (n + 3) & ~3;

/** Opcodes of the core requests used. */
const CHANGE_WINDOW_ATTRIBUTES = 2;
const GET_GEOMETRY = 14;
const INTERN_ATOM = 16;
const GET_PROPERTY = 20;
const QUERY_POINTER = 38;
const QUERY_EXTENSION = 98;
const CHANGE_KEYBOARD_MAPPING = 100;
const GET_KEYBOARD_MAPPING = 101;
/** XTEST's request that plays an event, and the event types it takes. */
const FAKE_INPUT = 2;
const KEY_PRESS = 2;
const BUTTON_PRESS = 4;
const MOTION = 6;
/** The event that a window came to be seen, and the mask that asks for those of the root's children. */
const MAP_NOTIFY = 19;
const SUBSTRUCTURE_NOTIFY = 0x80000;
/** Window managers keep windows smaller than this for their own use. */
const SMALLEST = 16;

export const SHIFT_L = 0xffe1;

/** The name X11 has for what a key means, for the keys a browser names in words. */
const NAMED: Record<string, number> = {
  Enter: 0xff0d, Backspace: 0xff08, Tab: 0xff09, Escape: 0xff1b, Delete: 0xffff, Insert: 0xff63,
  Home: 0xff50, End: 0xff57, PageUp: 0xff55, PageDown: 0xff56,
  ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54,
  Shift: SHIFT_L, Control: 0xffe3, Alt: 0xffe9, Meta: 0xffeb, CapsLock: 0xffe5, ContextMenu: 0xff67,
  Pause: 0xff13, ScrollLock: 0xff14, PrintScreen: 0xff61, NumLock: 0xff7f,
};
const RIGHT: Record<string, number> = { ShiftRight: 0xffe2, ControlRight: 0xffe4, AltRight: 0xffea, MetaRight: 0xffec };

/** What a browser's key event means to X11; 0 for a key that is not passed on. */
export function keysymOf(key: string, code = ''): number {
  if (RIGHT[code] && NAMED[key]) return RIGHT[code];
  if (NAMED[key]) return NAMED[key];
  const fn = /^F(\d{1,2})$/.exec(key);
  if (fn && +fn[1] >= 1 && +fn[1] <= 24) return 0xffbe + +fn[1] - 1;
  const cp = [...key].length === 1 ? key.codePointAt(0)! : 0;
  if (!cp || cp < 0x20 || cp === 0x7f) return 0;
  // Latin-1 characters are their own names; every other one is its Unicode number, marked.
  return cp <= 0xff ? cp : 0x01000000 | cp;
}

export class X11 {
  private got: Buffer = Buffer.alloc(0);
  private waiting = new Map<number, { resolve: (b: Buffer) => void; reject: (e: Error) => void }>();
  private seq = 0;
  private xtest = 0;
  private root = 0;
  private dead: Error | undefined;
  private onSetup: ((b: Buffer) => void) | undefined;

  /** The keyboard: for each key from `minKey`, the characters it gives (plain, with Shift, …). */
  private minKey = 8;
  private perKey = 0;
  private table: number[][] = [];
  /** Keys that give nothing, lent to characters the keyboard does not have; least lately used first. */
  private spare: number[] = [];
  private lent = new Map<number, number>();
  /** What is held down: the key that went down for each of the browser's keys. */
  private held = new Map<string, number>();
  private shifts = new Set<string>();
  private buttons = new Set<number>();

  private constructor(private sock: Socket) {}

  /** Connects to display `:n` on this computer, proving who it is with the cookie the screen was started with. */
  static connect(n: number, cookie: Buffer): Promise<X11> {
    return new Promise((resolve, reject) => {
      const sock = connect(`/tmp/.X11-unix/X${n}`);
      const x = new X11(sock);
      const fail = (e: Error) => {
        x.end(e);
        reject(e);
      };
      sock.once('error', fail);
      sock.on('close', () => x.end(new Error('the screen went away')));
      sock.on('data', (d) => x.read(d));
      sock.once('connect', () => {
        const name = Buffer.from('MIT-MAGIC-COOKIE-1');
        const hello = Buffer.alloc(12 + pad4(name.length) + pad4(cookie.length));
        hello.write('l'); // numbers go least significant byte first
        hello.writeUInt16LE(11, 2);
        hello.writeUInt16LE(name.length, 6);
        hello.writeUInt16LE(cookie.length, 8);
        name.copy(hello, 12);
        cookie.copy(hello, 12 + pad4(name.length));
        sock.write(hello);
        x.onSetup = (b) => {
          if (b[0] !== 1) return fail(new Error(`the screen refused the connection: ${b.subarray(8, 8 + b[1]).toString() || 'no reason given'}`));
          x.minKey = b[34];
          const maxKey = b[35];
          x.root = b.readUInt32LE(40 + pad4(b.readUInt16LE(24)) + 8 * b[29]);
          x.start(maxKey).then(() => resolve(x), fail);
        };
      });
    });
  }

  private async start(maxKey: number): Promise<void> {
    const name = Buffer.from('XTEST');
    const ask = Buffer.alloc(8 + pad4(name.length));
    ask.writeUInt16LE(name.length, 4);
    name.copy(ask, 8);
    const ext = await this.ask(QUERY_EXTENSION, 0, ask);
    if (!ext[8]) throw new Error('the screen cannot be given input (it has no XTEST extension)');
    this.xtest = ext[9];

    const count = maxKey - this.minKey + 1;
    const range = Buffer.alloc(8);
    range[4] = this.minKey;
    range[5] = count;
    const map = await this.ask(GET_KEYBOARD_MAPPING, 0, range);
    this.perKey = map[1];
    for (let k = 0; k < count; k++) {
      const syms: number[] = [];
      for (let i = 0; i < this.perKey; i++) syms.push(map.readUInt32LE(32 + 4 * (k * this.perKey + i)));
      this.table.push(syms);
      if (syms.every((s) => s === 0)) this.spare.push(this.minKey + k);
    }
    // A few are enough: one is needed only while its key is down.
    this.spare = this.spare.slice(-12);
  }

  get alive(): boolean {
    return !this.dead;
  }

  close(): void {
    this.end(new Error('closed'));
  }

  private end(e: Error): void {
    if (this.dead) return;
    this.dead = e;
    this.sock.destroy();
    for (const w of this.waiting.values()) w.reject(e);
    this.waiting.clear();
  }

  private read(d: Buffer): void {
    this.got = this.got.length ? Buffer.concat([this.got, d]) : d;
    for (;;) {
      if (this.onSetup) {
        if (this.got.length < 8) return;
        const size = 8 + 4 * this.got.readUInt16LE(6);
        if (this.got.length < size) return;
        const b = this.got.subarray(0, size);
        this.got = this.got.subarray(size);
        const fn = this.onSetup;
        this.onSetup = undefined;
        fn(b);
        continue;
      }
      if (this.got.length < 32) return;
      // Answers say how much follows their first 32 bytes; errors and events are 32 bytes.
      const size = this.got[0] === 1 ? 32 + 4 * this.got.readUInt32LE(4) : 32;
      if (this.got.length < size) return;
      const b = this.got.subarray(0, size);
      this.got = this.got.subarray(size);
      if ((b[0] & 0x7f) === MAP_NOTIFY && this.onWindow) void this.opened(b.readUInt32LE(8), this.onWindow);
      if (b[0] > 1) continue;
      const w = this.waiting.get(b.readUInt16LE(2));
      if (!w) continue;
      this.waiting.delete(b.readUInt16LE(2));
      if (b[0] === 1) w.resolve(b);
      else w.reject(new Error(`the screen refused a request (X error ${b[1]})`));
    }
  }

  /** Whether a window manager has said that it runs the screen, by a property of the root window. */
  async managed(): Promise<boolean> {
    const name = Buffer.from('_NET_SUPPORTING_WM_CHECK');
    const atom = Buffer.alloc(8 + pad4(name.length));
    atom.writeUInt16LE(name.length, 4);
    name.copy(atom, 8);
    const req = Buffer.alloc(24);
    req.writeUInt32LE(this.root, 4);
    req.writeUInt32LE((await this.ask(INTERN_ATOM, 0, atom)).readUInt32LE(8), 8);
    req.writeUInt32LE(1, 20); // as much of it as says that it is there
    return (await this.ask(GET_PROPERTY, 0, req)).readUInt32LE(8) !== 0;
  }

  private onWindow: (() => void) | undefined;

  /** Calls `fn` whenever a window opens on the screen. */
  windows(fn: () => void): void {
    this.onWindow = fn;
    const req = Buffer.alloc(16);
    req.writeUInt32LE(this.root, 4);
    req.writeUInt32LE(0x800, 8); // the attribute that is set: which events to be told of
    req.writeUInt32LE(SUBSTRUCTURE_NOTIFY, 12);
    this.send(CHANGE_WINDOW_ATTRIBUTES, 0, req);
  }

  private async opened(window: number, fn: () => void): Promise<void> {
    const req = Buffer.alloc(8);
    req.writeUInt32LE(window, 4);
    const g = await this.ask(GET_GEOMETRY, 0, req).catch(() => undefined); // it may be gone already
    if (g && g.readUInt16LE(16) >= SMALLEST && g.readUInt16LE(18) >= SMALLEST) fn();
  }

  /** Sends a request whose first four bytes are filled in here. */
  private send(opcode: number, detail: number, req: Buffer): number {
    if (this.dead) throw this.dead;
    req[0] = opcode;
    req[1] = detail;
    req.writeUInt16LE(req.length / 4, 2);
    this.sock.write(req);
    return (this.seq = (this.seq + 1) & 0xffff);
  }

  private ask(opcode: number, detail: number, req: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      try {
        this.waiting.set(this.send(opcode, detail, req), { resolve, reject });
      } catch (e) {
        reject(e as Error);
      }
    });
  }

  private fake(type: number, detail: number, x = 0, y = 0): void {
    const req = Buffer.alloc(36);
    req[4] = type;
    req[5] = detail;
    req.writeInt16LE(x, 24);
    req.writeInt16LE(y, 26);
    this.send(this.xtest, FAKE_INPUT, req);
  }

  move(x: number, y: number): void {
    this.fake(MOTION, 0, x, y);
  }

  /** Buttons: 1 left, 2 middle, 3 right; 4 to 7 are the wheel, a notch for each press and release. */
  button(n: number, down: boolean): void {
    if (n <= 3) {
      if (down === this.buttons.has(n)) return;
      if (down) this.buttons.add(n);
      else this.buttons.delete(n);
    }
    this.fake(down ? BUTTON_PRESS : BUTTON_PRESS + 1, n);
  }

  /** Where the pointer is on the screen. */
  async pointer(): Promise<{ x: number; y: number }> {
    const req = Buffer.alloc(8);
    req.writeUInt32LE(this.root, 4);
    const r = await this.ask(QUERY_POINTER, 0, req);
    return { x: r.readInt16LE(16), y: r.readInt16LE(18) };
  }

  /** The key that gives a character, and whether it does so with Shift. */
  private find(sym: number): { key: number; shifted: boolean } | undefined {
    let shifted: number | undefined;
    for (let k = 0; k < this.table.length; k++) {
      if (this.table[k][0] === sym) return { key: this.minKey + k, shifted: false };
      if (shifted === undefined && this.table[k][1] === sym) shifted = this.minKey + k;
    }
    return shifted === undefined ? undefined : { key: shifted, shifted: true };
  }

  /** A key that gives this character whatever is held: one the keyboard does not use, made to. */
  private lend(sym: number): number | undefined {
    let key = this.lent.get(sym);
    const busy = new Set(this.held.values());
    if (key === undefined) {
      key = this.spare.find((k) => !busy.has(k));
      if (key === undefined) return undefined;
      for (const [s, k] of this.lent) if (k === key) this.lent.delete(s);
      this.lent.set(sym, key);
      const req = Buffer.alloc(8 + 4 * this.perKey);
      req[4] = key;
      req[5] = this.perKey;
      // The same in every column: with one alone, a letter would come out in lower case.
      for (let i = 0; i < Math.min(this.perKey, 2); i++) req.writeUInt32LE(sym, 8 + 4 * i);
      this.send(CHANGE_KEYBOARD_MAPPING, 1, req);
    }
    // Lately used ones go to the end of the line.
    this.spare = [...this.spare.filter((k) => k !== key), key];
    return key;
  }

  /**
   * A key of the browser's going down or up. `id` names the physical key, so that the key let go
   * is the one that went down, whatever it is taken to mean by then.
   */
  key(id: string, sym: number, down: boolean): void {
    if (!down) {
      const key = this.held.get(id);
      if (key === undefined) return;
      this.held.delete(id);
      this.shifts.delete(id);
      return this.fake(KEY_PRESS + 1, key);
    }
    if (!sym) return;
    // A key held down repeats; X11 makes its own repeats from the one press.
    if (this.held.has(id)) return;
    const printable = sym < 0xff00 || sym >= 0x01000000;
    const found = this.find(sym);
    // A character is typed with the keyboard's own key when Shift is as that key needs it.
    const key = found && (!printable || found.shifted === this.shifts.size > 0) ? found.key : (this.lend(sym) ?? found?.key);
    if (key === undefined) return;
    this.held.set(id, key);
    if (sym === SHIFT_L || sym === 0xffe2) this.shifts.add(id);
    this.fake(KEY_PRESS, key);
  }

  /** Types text, as from a paste. */
  type(text: string): void {
    let n = 0;
    for (const ch of text) {
      const sym = ch === '\n' ? NAMED.Enter : ch === '\t' ? NAMED.Tab : keysymOf(ch);
      if (!sym || ch === '\r') continue;
      const id = `typed ${n++}`;
      this.key(id, sym, true);
      this.key(id, sym, false);
    }
  }

  /** Lets go of everything held: the person looked away with keys down, and their release never came. */
  release(): void {
    for (const id of [...this.held.keys()]) this.key(id, 0, false);
    for (const b of [...this.buttons]) this.button(b, false);
  }
}
