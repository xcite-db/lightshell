// The pane a full-screen program (an editor, a pager, a monitor) draws in.
//
// Shell tabs show commands as blocks, which cannot hold a program that paints
// the whole screen. While such a program runs, this terminal covers the tab:
// what the program draws is written to it, and keys typed here go to the
// program. It goes away when the program gives the screen back.

import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { conn } from './conn.ts';
import { TOUCH, useMedia } from './media.ts';

function colors(): { background: string; foreground: string; cursor: string; selectionBackground: string } {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return {
    background: v('--term-bg', '#16181d'),
    foreground: v('--term-fg', '#e6e6e6'),
    cursor: v('--term-fg', '#e6e6e6'),
    selectionBackground: '#5a7bbf80',
  };
}

/** `keys`: the terminal is for a program that reads single keys but prints like any other, so what scrolls off is kept. */
export function FullScreen({ proj, tab, onStop, keys, repaint = true }: { proj: string; tab: string; onStop: () => void; keys?: boolean; repaint?: boolean }) {
  const holder = useRef<HTMLDivElement>(null);
  const live = useRef<Terminal | null>(null);
  /** Ctrl was tapped in the row of keys: it goes with the next key typed. */
  const ctrl = useRef(false);
  const [ctrlOn, setCtrlOn] = useState(false);
  const touch = useMedia(TOUCH);
  const arm = (on: boolean) => {
    ctrl.current = on;
    setCtrlOn(on);
  };
  /** A key of the row a touch screen gets, sent as a keyboard would send it. */
  const key = (data: string) => {
    const term = live.current;
    // Programs that take over the screen ask for another form of the arrow keys.
    if (term?.modes.applicationCursorKeysMode && /^\x1b\[[ABCD]$/.test(data)) data = `\x1bO${data[2]}`;
    conn.send({ type: 'input', proj, tab, data });
    term?.focus();
  };

  useEffect(() => {
    const el = holder.current;
    if (!el) return;
    const term = new Terminal({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono').trim() || 'monospace',
      fontSize: 13,
      cursorBlink: true,
      scrollback: keys ? 5000 : 0,
      allowProposedApi: false,
      theme: colors(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);

    live.current = term;
    const send = (data: string) => {
      if (ctrl.current) {
        arm(false);
        // Ctrl with a letter is the letter's place in the alphabet; with [ \ ] ^ _ and space, the codes around it.
        if (data.length === 1 && /[a-zA-Z@[\\\]^_ ]/.test(data)) data = String.fromCharCode(data.toUpperCase().charCodeAt(0) & 31);
      }
      conn.send({ type: 'input', proj, tab, data });
    };
    const typed = term.onData(send);
    const binary = term.onBinary(send);
    let cols = 0;
    let rows = 0;
    const size = () => {
      try {
        fit.fit();
      } catch {
        return;
      }
      if (term.cols === cols && term.rows === rows) return;
      cols = term.cols;
      rows = term.rows;
      conn.send({ type: 'resize', proj, tab, cols, rows });
    };
    size();
    // A program already on screen when this pane appears repaints when its size changes.
    const nudge = window.setTimeout(() => {
      if (rows < 3 || !repaint) return;
      conn.send({ type: 'resize', proj, tab, cols, rows: rows - 1 });
      window.setTimeout(() => conn.send({ type: 'resize', proj, tab, cols, rows }), 60);
    }, 120);
    let timer = 0;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = window.setTimeout(size, 80);
    });
    ro.observe(el);
    const off = conn.onTerm(proj, tab, (data) => term.write(data));
    term.focus();

    return () => {
      off();
      ro.disconnect();
      clearTimeout(timer);
      clearTimeout(nudge);
      typed.dispose();
      binary.dispose();
      term.dispose();
      live.current = null;
    };
    // `keys` and `repaint` are read once: a terminal that is there stays as it is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proj, tab]);

  return (
    <div className="fullscreen">
      <div className="fullscreen-bar">
        <span>{keys ? 'Interactive program · every key goes straight to it (Tab, arrows, passwords)' : 'Full-screen program · keys go to it'}</span>
        <button className="stop" onClick={onStop} title="Send Ctrl+C">
          Stop
        </button>
      </div>
      <div className="fullscreen-term" ref={holder} />
      {touch && (
        <div className="term-keys" onPointerDown={(e) => e.preventDefault()}>
          <button type="button" onClick={() => key('\x1b')}>
            Esc
          </button>
          <button type="button" onClick={() => key('\t')}>
            Tab
          </button>
          <button type="button" aria-pressed={ctrlOn} title="Goes with the next key typed" onClick={() => arm(!ctrlOn)}>
            Ctrl
          </button>
          {(
            [
              ['←', '\x1b[D', 'Left'],
              ['↓', '\x1b[B', 'Down'],
              ['↑', '\x1b[A', 'Up'],
              ['→', '\x1b[C', 'Right'],
            ] as const
          ).map(([label, data, name]) => (
            <button type="button" key={name} aria-label={name} onClick={() => key(data)}>
              {label}
            </button>
          ))}
          {['|', '/', '-', '~'].map((c) => (
            <button type="button" key={c} onClick={() => key(c)}>
              {c}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
