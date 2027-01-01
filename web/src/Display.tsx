// A Display tab: the project's screen on the server, where programs with windows open them.
// The server sends the parts of the picture that changed; the mouse and keyboard go back.

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { DisplayInput, ProjectView } from '../../server/src/protocol.ts';
import { conn, useConn, type DisplayFrame } from './conn.ts';
import { TOUCH, useMedia } from './media.ts';

type TabView = ProjectView['tabs'][number];

const SIZES = ['fit', '1280x800', '1440x900', '1920x1080', '1024x768'];
const SIZE_KEY = 'lightshell.displaySize';
const FIT_KEY = 'lightshell.displayFit';
/** The height the bar above the screen takes once there is a screen. */
const BAR = 47;

/** The size for a screen that is started for a command: the one last chosen, or as large as a Display tab would be. */
export function screenSize(): { width: number; height: number } {
  const chosen = /^(\d+)x(\d+)$/.exec(localStorage.getItem(SIZE_KEY) ?? '');
  if (chosen) return { width: +chosen[1], height: +chosen[2] };
  const main = document.querySelector('main');
  const tabs = main?.querySelector('.tabs')?.clientHeight ?? 40;
  const even = (n: number) => Math.floor(n / 2) * 2;
  // Not as small as a phone: few programs' windows fit there.
  return { width: Math.max(1024, even(main?.clientWidth ?? 1280)), height: Math.max(700, even((main?.clientHeight ?? 800) - tabs - BAR)) };
}

/** The pixels of a picture's parts: base64, then deflate, undone. */
async function pixels(data: string): Promise<ArrayBuffer> {
  const bin = atob(data);
  const packed = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) packed[i] = bin.charCodeAt(i);
  return new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
}

export function DisplayPane({ proj, tab, root, onRun }: { proj: string; tab: TabView; root: string; onRun: (cwd: string, text: string) => void }) {
  const c = useConn();
  const st = c.displayOf(proj);
  const state = st.state;
  const view = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const keys = useRef<HTMLInputElement>(null);
  const [painted, setPainted] = useState(false);
  const [size, setSize] = useState(() => localStorage.getItem(SIZE_KEY) ?? 'fit');
  const [fit, setFit] = useState(() => localStorage.getItem(FIT_KEY) !== '0');
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [program, setProgram] = useState(() => localStorage.getItem(`lightshell.displayRun.${proj}`) ?? '');
  const [copied, setCopied] = useState(false);
  const touch = useMedia(TOUCH);
  const online = c.status === 'online';
  const send = (input: DisplayInput) => conn.send({ type: 'displayInput', proj, input });

  // Show the screen while this tab is on screen. Pictures are painted in the order they came.
  useEffect(() => {
    if (!online) return;
    let last: Promise<void> = Promise.resolve();
    let gone = false;
    const stop = conn.onDisplayFrame(proj, (f: DisplayFrame) => {
      last = last
        .then(async () => {
          const bytes = await pixels(f.data);
          const cv = canvas.current;
          if (gone || !cv) return;
          if (cv.width !== f.width || cv.height !== f.height) {
            // Parts of a screen of another size mean nothing; the whole of the new one follows.
            if (!f.full) return;
            cv.width = f.width;
            cv.height = f.height;
          }
          const ctx = cv.getContext('2d')!;
          let at = 0;
          for (const [x, y, w, h] of f.rects) {
            ctx.putImageData(new ImageData(new Uint8ClampedArray(bytes, at, w * h * 4), w, h), x, y);
            at += w * h * 4;
          }
          setPainted(true);
        })
        .catch(() => undefined);
    });
    conn.send({ type: 'displayOpen', proj, tab: tab.id });
    return () => {
      gone = true;
      stop();
      conn.send({ type: 'displayInput', proj, input: { k: 'release' } });
      conn.send({ type: 'displayLeave', proj });
    };
  }, [proj, tab.id, online]);

  useEffect(() => {
    if (!state) setPainted(false);
    setStarting(false);
    setStopping(false);
  }, [state, st.error]);

  /** A pointer position in the screen's own pixels. */
  const point = (e: { clientX: number; clientY: number }): { x: number; y: number } | null => {
    const cv = canvas.current;
    if (!cv || !state) return null;
    const r = cv.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return { x: Math.round(((e.clientX - r.left) * cv.width) / r.width), y: Math.round(((e.clientY - r.top) * cv.height) / r.height) };
  };

  // The wheel listener must be able to stop the outer page from scrolling.
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = point(e);
      if (!p) return;
      const unit = e.deltaMode === 1 ? 40 : 1;
      send({ k: 'wheel', ...p, dx: e.deltaX * unit, dy: e.deltaY * unit });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proj, !!state]);

  /**
   * Fingers: a tap is a click, a drag after a short way is a drag, a long press is a right
   * click, and two fingers moving turn the wheel.
   */
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const finger = useRef<{ start: { x: number; y: number }; dragging: boolean; spent: boolean } | null>(null);
  const moved = useRef<{ x: number; y: number } | null>(null);

  const onDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const p = point(e);
    if (!p) return;
    if (!touch) view.current?.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    if (e.pointerType !== 'touch') return send({ k: 'down', ...p, button: e.button });
    fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (fingers.current.size > 1) {
      if (finger.current?.dragging) send({ k: 'up', ...p, button: 0 });
      if (finger.current) finger.current = { ...finger.current, dragging: false, spent: true };
      return;
    }
    finger.current = { start: p, dragging: false, spent: false };
    send({ k: 'move', ...p });
  };
  const onMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const p = point(e);
    if (!p) return;
    if (e.pointerType === 'touch') {
      const was = fingers.current.get(e.pointerId);
      const f = finger.current;
      if (!was || !f) return;
      fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (fingers.current.size > 1) return send({ k: 'wheel', ...p, dx: (was.x - e.clientX) * 2, dy: (was.y - e.clientY) * 2 });
      if (f.spent) return;
      if (!f.dragging) {
        if (Math.hypot(p.x - f.start.x, p.y - f.start.y) < 10) return;
        f.dragging = true;
        send({ k: 'down', ...f.start, button: 0 });
      }
    }
    // At most one move per painted frame.
    const first = !moved.current;
    moved.current = p;
    if (!first) return;
    requestAnimationFrame(() => {
      const m = moved.current;
      moved.current = null;
      if (m) send({ k: 'move', ...m });
    });
  };
  const onUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const p = point(e);
    if (!p) return;
    if (e.pointerType !== 'touch') return send({ k: 'up', ...p, button: e.button });
    fingers.current.delete(e.pointerId);
    const f = finger.current;
    if (!f || fingers.current.size) return;
    finger.current = null;
    if (f.dragging) return send({ k: 'up', ...p, button: 0 });
    if (f.spent) return;
    send({ k: 'down', ...p, button: 0 });
    send({ k: 'up', ...p, button: 0 });
  };

  const onKey = (down: boolean) => (e: KeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing || e.key === 'Process' || e.key === 'Unidentified' || e.key === 'Dead' || e.key === 'AltGraph') return;
    // Paste arrives as a paste event, with the text of this computer's clipboard.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return;
    e.preventDefault();
    send({ k: 'key', down, key: e.key, code: e.code });
  };

  const start = () => {
    localStorage.setItem(SIZE_KEY, size);
    const el = view.current;
    const even = (n: number) => Math.max(320, Math.floor(n / 2) * 2);
    const [w, h] = size === 'fit' || !/^\d+x\d+$/.test(size) ? [even(el?.clientWidth ?? 1280), even((el?.clientHeight ?? 800) - BAR)] : size.split('x').map(Number);
    setStarting(true);
    conn.send({ type: 'displayStart', proj, width: w, height: Math.max(240, h) });
  };

  const setup = state ? `. '${state.envFile}'` : '';
  const run = () => {
    const text = program.trim();
    if (!text || !state) return;
    localStorage.setItem(`lightshell.displayRun.${proj}`, text);
    onRun(root, `${setup} && ${text}`);
  };

  return (
    <div className="browser display">
      {state && (
        <form
          className="browser-bar"
          onSubmit={(e) => {
            e.preventDefault();
            run();
          }}
        >
          <span className="display-what" title={`Programs started with DISPLAY=${state.display} open their windows here.${state.wm ? '' : ' No window manager is installed on the server, so windows cannot be moved or resized.'}`}>
            {state.display} · {state.width}×{state.height}
          </span>
          <input value={program} spellCheck={false} autoCapitalize="off" aria-label="Program to start on this screen" placeholder="Program to start here, for example build/my-app" onChange={(e) => setProgram(e.target.value)} />
          <button className="primary small" disabled={!program.trim()} title="Runs it in the “run” shell tab, with its windows opening on this screen">
            Start
          </button>
          <button
            type="button"
            className="ghost bordered small"
            title={`Programs run in this project's shell tabs, and new agent tabs, open their windows here. A terminal outside lightshell does after this line, which this copies:\n${setup}`}
            onClick={() => {
              void navigator.clipboard?.writeText(setup).then(
                () => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                },
                () => conn.fail(`Could not copy. The line is: ${setup}`),
              );
            }}
          >
            {copied ? 'Copied' : 'Copy shell setup'}
          </button>
          <button
            type="button"
            className="ghost bordered small"
            aria-pressed={fit}
            title={fit ? 'The screen is shrunk to fit the tab; press to see it at its own size' : 'The screen is at its own size; press to fit it in the tab'}
            onClick={() => {
              localStorage.setItem(FIT_KEY, fit ? '0' : '1');
              setFit(!fit);
            }}
          >
            {fit ? 'Fit' : '1:1'}
          </button>
          {touch && (
            <button type="button" className="ghost bordered small" title="Show the keyboard" aria-label="Show the keyboard" onClick={() => keys.current?.focus()}>
              ⌨
            </button>
          )}
          {stopping ? (
            <>
              <button type="button" className="danger small" title="The programs on the screen end with it" onClick={() => conn.send({ type: 'displayStop', proj })}>
                Stop it and its programs
              </button>
              <button type="button" className="ghost small" onClick={() => setStopping(false)}>
                Keep
              </button>
            </>
          ) : (
            <button type="button" className="ghost bordered small" onClick={() => setStopping(true)}>
              Stop
            </button>
          )}
        </form>
      )}
      <div
        className={`browser-view display-view${fit ? ' fit' : ''}`}
        ref={view}
        tabIndex={0}
        role="application"
        aria-label="Screen"
        onKeyDown={onKey(true)}
        onKeyUp={onKey(false)}
        onBlur={() => send({ k: 'release' })}
        onPaste={(e) => {
          e.preventDefault();
          const text = e.clipboardData.getData('text/plain');
          if (text) send({ k: 'text', text });
        }}
      >
        <canvas
          ref={canvas}
          hidden={!state || !painted}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          onContextMenu={(e) => {
            e.preventDefault();
            const f = finger.current;
            const p = point(e);
            if (!f || f.dragging || f.spent || !p) return;
            f.spent = true;
            send({ k: 'down', ...p, button: 2 });
            send({ k: 'up', ...p, button: 2 });
          }}
        />
        {/* A phone shows its keyboard only for something that takes text. */}
        {touch && state && (
          <input
            ref={keys}
            className="display-keys"
            aria-label="Type on the screen"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            value=""
            onChange={(e) => e.target.value && send({ k: 'text', text: e.target.value })}
            onKeyDown={(e) => {
              if (e.key.length === 1 || e.key === 'Unidentified' || e.key === 'Process') return;
              e.stopPropagation();
              e.preventDefault();
              send({ k: 'key', down: true, key: e.key, code: e.code || e.key });
              send({ k: 'key', down: false, key: e.key, code: e.code || e.key });
            }}
          />
        )}
        {!state && (
          <div className="browser-note">
            {st.error && (
              <div className="msg error" role="alert">
                {st.error}
              </div>
            )}
            {!st.loaded ? (
              <div className="hint">Asking the server…</div>
            ) : (
              <>
                <p className="hint">
                  A screen on the server for programs that open windows.
                  <br />
                  What you start on it shows here, and takes this computer's mouse and keyboard.
                </p>
                <div className="display-start">
                  <label>
                    Size{' '}
                    <select value={size} onChange={(e) => setSize(e.target.value)}>
                      {SIZES.map((s) => (
                        <option key={s} value={s}>
                          {s === 'fit' ? 'As large as this tab' : s.replace('x', ' × ')}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button className="primary" disabled={starting || !online} onClick={start}>
                    {starting ? 'Starting…' : 'Start the screen'}
                  </button>
                </div>
              </>
            )}
          </div>
        )}
        {state && !painted && <div className="browser-note hint">Waiting for the picture…</div>}
      </div>
    </div>
  );
}
