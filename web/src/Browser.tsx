// A Browser tab: the picture of a page that runs in a browser on the server, with the
// mouse and keyboard forwarded to it. Claude tabs drive the same page with their tools.

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { PageProblem, ProjectView } from '../../server/src/protocol.ts';
import { askBackend, problemNote, useBackend } from './backendData.ts';
import { useDismiss } from './Changes.tsx';
import { conn, useConn } from './conn.ts';
import { hub } from './hub.ts';

type TabView = ProjectView['tabs'][number];

const mods = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
  (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

const BUTTONS = ['left', 'middle', 'right'] as const;

/** Whose eyes the page is seen with: the ordinary browser, or one that belongs to a test person. */
function ViewAs({ proj, tab, dir, person }: { proj: string; tab: string; dir: string; person?: string }) {
  const st = useBackend(proj, dir);
  // They exist in the sandbox, so they are of no use to an app that does not work against it.
  const people = st?.own ? undefined : st?.box?.people;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const box = useDismiss(open || !!note, () => (setOpen(false), setNote(null)));
  if (!people?.length && !person) return null;
  const be = async (name: string | null) => {
    setOpen(false);
    setBusy(true);
    const r = await askBackend(proj, dir, name === person ? { q: 'signIn', tab } : { q: 'person', tab, person: name });
    setBusy(false);
    setNote(r.ok ? (name && !/was signed in/.test(r.note ?? '') ? (r.note ?? null) : null) : (r.error ?? 'It could not be shown.'));
  };
  return (
    <div className="view-as" ref={box}>
      <button type="button" className={`ghost bordered small${person ? ' on' : ''}`} aria-haspopup="menu" aria-expanded={open} disabled={busy} title="See the app as one of the sandbox's people, each in a browser of their own" onClick={() => setOpen(!open)}>
        {busy ? '…' : person ? `As ${person}` : 'As you'} ▾
      </button>
      {open && (
        <div className="view-menu" role="menu">
          <button type="button" role="menuitemradio" aria-checked={!person} onClick={() => void be(null)}>
            You <span className="muted">the ordinary browser</span>
          </button>
          {people?.map((p) => (
            <button key={p.name} type="button" role="menuitemradio" aria-checked={person === p.name} onClick={() => void be(p.name)}>
              {p.name} <span className="muted">{person === p.name ? 'sign in on this page' : p.email}</span>
            </button>
          ))}
        </div>
      )}
      {note && (
        <div className="view-menu note" role="status">
          {note}
        </div>
      )}
    </div>
  );
}

/** What went wrong on the page: nothing at all until something did. */
function Problems({ proj, tab, dir, count, url }: { proj: string; tab: string; dir: string; count: number; url: string }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<PageProblem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useDismiss(open, () => setOpen(false));
  useEffect(() => {
    if (!count) return setOpen(false);
    if (!open) return;
    // What the server found out about them comes a moment after they are counted.
    const read = () => void askBackend(proj, dir, { q: 'problems', tab }).then((r) => r.problems && setList(r.problems));
    read();
    const timer = window.setTimeout(read, 900);
    return () => clearTimeout(timer);
  }, [open, count, proj, dir, tab]);
  if (!count) return null;
  const fix = async (p: PageProblem) => {
    setBusy(true);
    const shot = await conn.browserShot(proj, tab);
    setBusy(false);
    setOpen(false);
    hub.askClaude('Find out why this goes wrong and fix the cause.', {
      cwd: dir,
      title: 'Fix a problem on a page',
      images: shot.image ? [shot.image] : undefined,
      notes: [{ title: p.kind === 'error' ? 'Error on the page' : p.fn ? `${p.fn} failed` : `Failed request${p.status ? ` (${p.status})` : ''}`, text: `On the page ${url}:\n${problemNote(p)}` }],
    });
  };
  // The same thing gone wrong many times is one problem.
  const once = [...new Map((list ?? []).map((p) => [`${p.text}|${p.url}`, p])).values()].reverse().slice(0, 8);
  return (
    <div className="view-as" ref={box}>
      <button type="button" className="problem-pill" aria-expanded={open} title="Something went wrong on this page" onClick={() => setOpen(!open)}>
        {count} {count === 1 ? 'problem' : 'problems'}
      </button>
      {open && (
        <div className="view-menu problems">
          {!list && <span className="muted">Reading…</span>}
          {once.map((p, i) => (
            <div key={i} className="problem">
              <b>{p.kind === 'error' ? 'The page has an error' : p.fn ? `The function ${p.fn} failed` : p.status === 403 || p.status === 401 ? 'The backend did not allow this' : 'A request failed'}</b>
              <span>{p.text.split('\n')[0]}</span>
              {p.fix && <span className="muted">{p.fix.length > 220 ? `${p.fix.slice(0, 219).trimEnd()}…` : p.fix}</span>}
              {p.url && (
                <code>
                  {p.method} {p.url.replace(/^https?:\/\/[^/]+/, '')}
                </code>
              )}
              {!!p.logs?.length && <pre>{p.logs.slice(-6).join('\n')}</pre>}
              <div className="wk-row">
                <button type="button" className={`${i ? 'ghost bordered' : 'primary'} small`} disabled={busy} title="Writes a message for an agent with this problem and a screenshot; nothing is sent until you send it" onClick={() => void fix(p)}>
                  {busy ? '…' : 'Fix this'}
                </button>
                {p.fn && (
                  <button type="button" className="ghost small" onClick={() => hub.openBackend({ id: `function/${p.fn}`, view: 'runs' }, dir)}>
                    Open in Backend
                  </button>
                )}
                {!p.fn && p.reason && (p.status === 403) && (
                  <button type="button" className="ghost small" title="Which rule decided, and what would allow it" onClick={() => hub.openBackend({ id: 'wrong' }, dir)}>
                    Why?
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function BrowserPane({ proj, tab }: { proj: string; tab: TabView }) {
  const c = useConn();
  const st = c.browserTab(proj, tab.id);
  const view = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  /** Size of the page in its own pixels, from the latest picture. */
  const frame = useRef({ width: 0, height: 0 });
  const [hasFrame, setHasFrame] = useState(false);
  const [typed, setTyped] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const online = c.status === 'online';
  const send = conn.send.bind(conn);

  // Show the page while this tab is on screen, at the size of the pane.
  useEffect(() => {
    const el = view.current;
    if (!el || !online) return;
    const size = () => ({ width: Math.round(el.clientWidth), height: Math.round(el.clientHeight), scale: window.devicePixelRatio || 1 });
    send({ type: 'browserOpen', proj, tab: tab.id, ...size() });
    const stopFrames = conn.onBrowserFrame(proj, tab.id, (f) => {
      frame.current = { width: f.width, height: f.height };
      if (img.current) img.current.src = `data:image/jpeg;base64,${f.data}`;
      setHasFrame(true);
    });
    let timer = 0;
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const s = size();
        if (s.width > 0 && s.height > 0) send({ type: 'browserResize', proj, tab: tab.id, ...s });
      }, 200);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      clearTimeout(timer);
      stopFrames();
      send({ type: 'browserLeave', proj, tab: tab.id });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proj, tab.id, online, attempt]);

  // The wheel listener must be able to stop the outer page from scrolling.
  useEffect(() => {
    const el = view.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = point(e);
      if (!p) return;
      const unit = e.deltaMode === 1 ? 40 : 1;
      send({ type: 'browserMouse', proj, tab: tab.id, kind: 'wheel', ...p, dx: e.deltaX * unit, dy: e.deltaY * unit, mods: mods(e) });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proj, tab.id]);

  /** A pointer position in the page's own pixels. */
  function point(e: { clientX: number; clientY: number }): { x: number; y: number } | null {
    const el = img.current;
    const f = frame.current;
    if (!el || !f.width) return null;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    return {
      x: Math.round(((e.clientX - r.left) * f.width) / r.width),
      y: Math.round(((e.clientY - r.top) * f.height) / r.height),
    };
  }

  const moved = useRef<{ x: number; y: number; buttons: number; mods: number } | null>(null);
  const mouse = (kind: 'down' | 'up') => (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = point(e);
    if (!p) return;
    if (kind === 'down') {
      view.current?.focus();
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    send({
      type: 'browserMouse',
      proj,
      tab: tab.id,
      kind,
      ...p,
      button: BUTTONS[e.button] ?? 'left',
      buttons: e.buttons,
      clicks: Math.max(1, e.detail),
      mods: mods(e),
    });
  };
  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = point(e);
    if (!p) return;
    // At most one move per painted frame.
    const first = !moved.current;
    moved.current = { ...p, buttons: e.buttons, mods: mods(e) };
    if (!first) return;
    requestAnimationFrame(() => {
      const m = moved.current;
      moved.current = null;
      if (m) send({ type: 'browserMouse', proj, tab: tab.id, kind: 'move', ...m });
    });
  };

  const onKey = (kind: 'down' | 'up') => (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.key === 'Process' || e.key === 'Unidentified') return;
    // Paste arrives as a paste event, with the text of this computer's clipboard.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return;
    e.preventDefault();
    send({ type: 'browserKey', proj, tab: tab.id, kind, key: e.key, code: e.code, mods: mods(e) });
  };

  const go = (url: string) => {
    setTyped(null);
    send({ type: 'browserNav', proj, tab: tab.id, url });
    view.current?.focus();
  };
  const nav = (action: 'back' | 'forward' | 'reload' | 'stop') => send({ type: 'browserNav', proj, tab: tab.id, action });

  /** Handing the page to another tab: a picture of it and what it wrote to its console. */
  const [handing, setHanding] = useState<'claude' | 'issue' | null>(null);
  const hand = async (to: 'claude' | 'issue') => {
    setHanding(to);
    const r = await conn.browserShot(proj, tab.id);
    setHanding(null);
    if (!r.ok || !r.image) return conn.fail(r.error ?? 'The page could not be pictured.');
    const lines = (r.console ?? '').split('\n').filter(Boolean);
    const errors = lines.filter((l) => /^\[(error|uncaught|warning)/i.test(l));
    const fence = '```';
    const said = (which: string[], title: string) => (which.length ? `${title}:\n\n${fence}\n${which.join('\n').slice(-4000)}\n${fence}\n\n` : '');
    const page = `${r.url ?? 'the page'}${r.title ? ` (“${r.title}”)` : ''}`;
    if (to === 'claude') {
      hub.askClaude(`This is ${page} as it looks now; a screenshot is attached.\n\n${said(errors.length ? errors : lines.slice(-15), errors.length ? 'Its console shows' : 'The end of its console')}What I want: `, {
        cwd: tab.cwd,
        title: 'About a page',
        images: [r.image],
      });
      return;
    }
    // GitHub's command line cannot attach pictures; the clipboard can carry one to the issue's page.
    let shot = false;
    try {
      const bitmap = await createImageBitmap(await (await fetch(`data:${r.image.mime};base64,${r.image.data}`)).blob());
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
      const png = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'));
      if (png) {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
        shot = true;
      }
    } catch {
      /* no clipboard here (it needs HTTPS or localhost, and the window in front) */
    }
    hub.openIssues({ draft: { title: '', body: `Page: ${page}\n\n${said(errors, 'Console')}What goes wrong:\n\n`, shot } });
  };

  const state = st.state;
  const address = state && state.url !== 'about:blank' ? state.url : '';
  const blank = !!state && state.url === 'about:blank';
  const closed = st.loaded && !state && !st.error;

  return (
    <div className="browser">
      <form
        className="browser-bar"
        onSubmit={(e) => {
          e.preventDefault();
          if (typed?.trim()) go(typed);
        }}
      >
        <button type="button" className="ghost bordered small" disabled={!state?.canBack} onClick={() => nav('back')} title="Back" aria-label="Back">
          ←
        </button>
        <button type="button" className="ghost bordered small" disabled={!state?.canForward} onClick={() => nav('forward')} title="Forward" aria-label="Forward">
          →
        </button>
        <button type="button" className="ghost bordered small" disabled={!state} onClick={() => nav(state?.loading ? 'stop' : 'reload')}>
          {state?.loading ? 'Stop' : 'Reload'}
        </button>
        <input
          value={typed ?? address}
          spellCheck={false}
          aria-label="Address"
          placeholder="Address, for example localhost:3000"
          onChange={(e) => setTyped(e.target.value)}
          onFocus={(e) => e.target.select()}
          onBlur={() => setTyped((t) => (t === address ? null : t))}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setTyped(null);
              view.current?.focus();
            }
          }}
        />
        <button className="primary small" disabled={!typed?.trim()}>
          Go
        </button>
        <Problems proj={proj} tab={tab.id} dir={tab.tree ?? tab.cwd} count={state?.problems ?? 0} url={address} />
        <ViewAs proj={proj} tab={tab.id} dir={tab.tree ?? tab.cwd} person={state?.person} />
        <button
          type="button"
          className="ghost bordered small"
          disabled={!state || blank || !!handing}
          title="Writes a message for Claude with a screenshot of this page and its console errors, for you to finish and send"
          onClick={() => void hand('claude')}
        >
          {handing === 'claude' ? '…' : '✳ Send to Claude'}
        </button>
        <button
          type="button"
          className="ghost bordered small"
          disabled={!state || blank || !!handing}
          title="Starts a GitHub issue with this page's address and console errors, and copies a screenshot for you to paste on GitHub"
          onClick={() => void hand('issue')}
        >
          {handing === 'issue' ? '…' : 'File an issue'}
        </button>
      </form>
      {state?.loading && <div className="browser-loading" aria-hidden="true" />}
      <div
        className="browser-view"
        ref={view}
        tabIndex={0}
        role="application"
        aria-label={state?.title ? `Page: ${state.title}` : 'Page'}
        onPointerDown={mouse('down')}
        onPointerUp={mouse('up')}
        onPointerMove={onMove}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={onKey('down')}
        onKeyUp={onKey('up')}
        onPaste={(e) => {
          e.preventDefault();
          const text = e.clipboardData.getData('text/plain');
          if (text) send({ type: 'browserText', proj, tab: tab.id, text });
        }}
      >
        <img ref={img} alt="" draggable={false} hidden={!hasFrame || !state} />
        {st.error && (
          <div className="browser-note">
            <div className="msg error" role="alert">
              {st.error}
            </div>
            <button className="ghost bordered" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
          </div>
        )}
        {closed && (
          <div className="browser-note">
            <div className="hint">The page was closed.</div>
            <button className="ghost bordered" onClick={() => setAttempt((n) => n + 1)}>
              Open it again
            </button>
          </div>
        )}
        {!st.loaded && !st.error && <div className="browser-note hint">Starting the browser…</div>}
        {blank && (
          <div className="browser-note hint">
            <p>
              Type an address above.
              <br />
              This browser runs on the server, so <code>localhost</code> means the server: it can open the apps you
              are developing there. Claude tabs in this project can drive it too.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
