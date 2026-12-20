// The pane a full-screen program (an editor, a pager, a monitor) draws in.
//
// Shell tabs show commands as blocks, which cannot hold a program that paints
// the whole screen. While such a program runs, this terminal covers the tab:
// what the program draws is written to it, and keys typed here go to the
// program. It goes away when the program gives the screen back.

import { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { conn } from './conn.ts';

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

    const send = (data: string) => conn.send({ type: 'input', proj, tab, data });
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
    </div>
  );
}
