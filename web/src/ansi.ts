// A small terminal-output model: enough of ANSI to show command output as
// text (colours, carriage-return progress bars, cursor-up redraws, clear),
// without being a full terminal emulator.

export interface Style {
  fg?: string;
  bg?: string;
  b?: boolean;
  d?: boolean;
  i?: boolean;
  u?: boolean;
  inv?: boolean;
}

export interface Seg {
  text: string;
  style: Style | null;
}

// Styles are interned so a cell only stores a small number.
const styles: Style[] = [{}];
const styleIds = new Map<string, number>([['{}', 0]]);

function intern(s: Style): number {
  const k = JSON.stringify(s);
  let id = styleIds.get(k);
  if (id === undefined) {
    id = styles.length;
    styles.push({ ...s });
    styleIds.set(k, id);
  }
  return id;
}

export class Line {
  c: string[] = [];
  s: number[] = [];
  private segs: Seg[] | null = null;

  touch(): void {
    this.segs = null;
  }

  segments(): Seg[] {
    if (this.segs) return this.segs;
    const out: Seg[] = [];
    let start = 0;
    for (let i = 1; i <= this.c.length; i++) {
      if (i === this.c.length || this.s[i] !== this.s[start]) {
        const id = this.s[start];
        out.push({ text: this.c.slice(start, i).join(''), style: id ? styles[id] : null });
        start = i;
      }
    }
    return (this.segs = out);
  }
}

const MAX_LINES = 20_000;

function color256(n: number): string {
  if (n < 16) return `var(--a${n})`;
  if (n < 232) {
    const v = n - 16;
    const level = (x: number) => (x ? 55 + x * 40 : 0);
    return `rgb(${level(Math.floor(v / 36))},${level(Math.floor(v / 6) % 6)},${level(v % 6)})`;
  }
  const g = 8 + (n - 232) * 10;
  return `rgb(${g},${g},${g})`;
}

export class AnsiScreen {
  lines: Line[] = [new Line()];
  /** Lines discarded from the top once the screen grew past its cap. */
  dropped = 0;
  private row = 0;
  private col = 0;
  private cur: Style = {};
  private style = 0;
  private pending = '';

  write(data: string): void {
    const s = this.pending + data;
    this.pending = '';
    const n = s.length;
    let i = 0;
    while (i < n) {
      const ch = s[i];
      if (ch === '\x1b') {
        if (i + 1 >= n) {
          this.pending = s.slice(i);
          break;
        }
        const t = s[i + 1];
        if (t === '[') {
          let j = i + 2;
          while (j < n) {
            const code = s.charCodeAt(j);
            if (code < 0x20 || code >= 0x40) break;
            j++;
          }
          if (j >= n) {
            if (n - i > 64) {
              i += 2;
              continue;
            }
            this.pending = s.slice(i);
            break;
          }
          this.csi(s.slice(i + 2, j), s[j]);
          i = j + 1;
        } else if (t === ']') {
          let end = -1;
          for (let j = i + 2; j < n; j++) {
            if (s[j] === '\x07') {
              end = j + 1;
              break;
            }
            if (s[j] === '\x1b' && s[j + 1] === '\\') {
              end = j + 2;
              break;
            }
          }
          if (end < 0) {
            if (n - i > 4096) {
              i += 2;
              continue;
            }
            this.pending = s.slice(i);
            break;
          }
          i = end;
        } else if (t === '(' || t === ')' || t === '#') {
          if (i + 2 >= n) {
            this.pending = s.slice(i);
            break;
          }
          i += 3;
        } else {
          i += 2;
        }
      } else if (ch === '\n') {
        this.row++;
        this.col = 0;
        this.ensureRow();
        i++;
      } else if (ch === '\r') {
        this.col = 0;
        i++;
      } else if (ch === '\b') {
        if (this.col > 0) this.col--;
        i++;
      } else if (ch === '\t') {
        const stop = (Math.floor(this.col / 8) + 1) * 8;
        while (this.col < stop) this.put(' ');
        i++;
      } else if (ch < ' ') {
        i++;
      } else {
        let j = i + 1;
        while (j < n && s[j] >= ' ' && s[j] !== '\x1b') j++;
        for (const cp of s.slice(i, j)) this.put(cp);
        i = j;
      }
    }
  }

  private ensureRow(): void {
    while (this.lines.length <= this.row) this.lines.push(new Line());
    const extra = this.lines.length - MAX_LINES;
    if (extra > 0) {
      this.lines.splice(0, extra);
      this.row -= extra;
      this.dropped += extra;
    }
  }

  private put(cp: string): void {
    const line = this.lines[this.row];
    while (line.c.length < this.col) {
      line.c.push(' ');
      line.s.push(0);
    }
    line.c[this.col] = cp;
    line.s[this.col] = this.style;
    line.touch();
    this.col++;
  }

  private csi(params: string, final: string): void {
    if (params.startsWith('?') || params.startsWith('>')) return; // private modes
    const nums = params.split(/[;:]/).map((p) => (p === '' ? NaN : Number(p)));
    const n1 = Number.isNaN(nums[0]) ? 1 : nums[0];
    const line = this.lines[this.row];
    switch (final) {
      case 'm':
        this.sgr(nums);
        break;
      case 'K': {
        const mode = Number.isNaN(nums[0]) ? 0 : nums[0];
        if (mode === 0) {
          line.c.length = Math.min(line.c.length, this.col);
          line.s.length = line.c.length;
        } else if (mode === 1) {
          for (let k = 0; k < Math.min(this.col + 1, line.c.length); k++) {
            line.c[k] = ' ';
            line.s[k] = 0;
          }
        } else {
          line.c = [];
          line.s = [];
        }
        line.touch();
        break;
      }
      case 'J': {
        const mode = Number.isNaN(nums[0]) ? 0 : nums[0];
        if (mode === 0) {
          line.c.length = Math.min(line.c.length, this.col);
          line.s.length = line.c.length;
          line.touch();
          this.lines.length = this.row + 1;
        } else if (mode === 2 || mode === 3) {
          this.lines = [new Line()];
          this.row = 0;
          this.col = 0;
        }
        break;
      }
      case 'A':
        this.row = Math.max(0, this.row - n1);
        break;
      case 'B':
        this.row += n1;
        this.ensureRow();
        break;
      case 'C':
        this.col += n1;
        break;
      case 'D':
        this.col = Math.max(0, this.col - n1);
        break;
      case 'E':
        this.row += n1;
        this.col = 0;
        this.ensureRow();
        break;
      case 'F':
        this.row = Math.max(0, this.row - n1);
        this.col = 0;
        break;
      case 'G':
        this.col = Math.max(0, n1 - 1);
        break;
      default:
        break; // absolute positioning and the rest are not modelled
    }
  }

  private sgr(nums: number[]): void {
    const c = this.cur;
    for (let k = 0; k < nums.length; k++) {
      const v = Number.isNaN(nums[k]) ? 0 : nums[k];
      if (v === 0) {
        for (const key of Object.keys(c)) delete (c as Record<string, unknown>)[key];
      } else if (v === 1) c.b = true;
      else if (v === 2) c.d = true;
      else if (v === 3) c.i = true;
      else if (v === 4) c.u = true;
      else if (v === 7) c.inv = true;
      else if (v === 22) {
        delete c.b;
        delete c.d;
      } else if (v === 23) delete c.i;
      else if (v === 24) delete c.u;
      else if (v === 27) delete c.inv;
      else if (v >= 30 && v <= 37) c.fg = color256(v - 30);
      else if (v >= 90 && v <= 97) c.fg = color256(v - 90 + 8);
      else if (v === 39) delete c.fg;
      else if (v >= 40 && v <= 47) c.bg = color256(v - 40);
      else if (v >= 100 && v <= 107) c.bg = color256(v - 100 + 8);
      else if (v === 49) delete c.bg;
      else if (v === 38 || v === 48) {
        let col: string | undefined;
        if (nums[k + 1] === 5) {
          col = color256(nums[k + 2] ?? 0);
          k += 2;
        } else if (nums[k + 1] === 2) {
          col = `rgb(${nums[k + 2] || 0},${nums[k + 3] || 0},${nums[k + 4] || 0})`;
          k += 4;
        }
        if (col) {
          if (v === 38) c.fg = col;
          else c.bg = col;
        }
      }
    }
    this.style = intern(c);
  }
}
