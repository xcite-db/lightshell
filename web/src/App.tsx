import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import qrcode from 'qrcode-generator';
import type { GhAccount, NetworkView, ProjectView, ServerMsg, TabType } from '../../server/src/protocol.ts';
import type { AnsiScreen, Style } from './ansi.ts';
import { BrowserPane } from './Browser.tsx';
import { DisplayPane, screenSize } from './Display.tsx';
import { WorkPane } from './Work.tsx';
import { branchOf, folderOf, Standing } from './Checkouts.tsx';
import { ago, ChangesTab, unsentIn, OwnerPick, useOwner } from './Changes.tsx';
import { addClaudeDraft, ClaudePane, hasClaudeDraft } from './Claude.tsx';
import { NewTabMenu, tabGlyph, tabKinds } from './NewTab.tsx';
import { NARROW, TOUCH, useMedia } from './media.ts';
import { BackendPane } from './Backend.tsx';
import { useBackend } from './backendData.ts';
import { PublishPanel } from './Publish.tsx';
import { hub, want, type ChangesWant, type IssuesWant, type NewTabOptions, writingIssue } from './hub.ts';
import { IssuesPane } from './Issues.tsx';
import { Palette } from './Palette.tsx';
import { XciteBox, XciteOffer } from './Xcite.tsx';
import { FilesPane, hasEdits } from './Files.tsx';
import { LinksContext, PathContext, PathText, type TabLinks } from './paths.tsx';
import { Splitter, useStoredWidth } from './Splitter.tsx';
import { FullScreen } from './Term.tsx';
import { treeName, treeOf, Worktrees } from './Worktrees.tsx';
import { conn, UPDATING_KEY, useConn, type CmdView, type TabState } from './conn.ts';

type TabView = ProjectView['tabs'][number];

// ---------- small helpers ----------

const SEL_KEY = 'lightshell.selection';

interface Selection {
  proj?: string;
  tabs: Record<string, string>;
}

function loadSelection(): Selection {
  try {
    const s = JSON.parse(localStorage.getItem(SEL_KEY) ?? '') as Selection;
    return { proj: s.proj, tabs: s.tabs ?? {} };
  } catch {
    return { tabs: {} };
  }
}

function shortPath(path: string, home: string | undefined): string {
  if (home && (path === home || path.startsWith(home + '/') || path.startsWith(home + '\\'))) {
    return '~' + path.slice(home.length);
  }
  return path;
}

function duration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  if (m < 60) return `${m} m ${s} s`;
  return `${Math.floor(m / 60)} h ${m % 60} m`;
}

function clock(ts: number): string {
  const d = new Date(ts);
  const today = new Date().toDateString() === d.toDateString();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return today ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

function css(style: Style | null): CSSProperties | undefined {
  if (!style) return undefined;
  const out: CSSProperties = {};
  const fg = style.inv ? (style.bg ?? 'var(--bg)') : style.fg;
  const bg = style.inv ? (style.fg ?? 'var(--fg)') : style.bg;
  if (fg) out.color = fg;
  if (bg) out.background = bg;
  if (style.b) out.fontWeight = 650;
  if (style.d) out.opacity = 0.6;
  if (style.i) out.fontStyle = 'italic';
  if (style.u) out.textDecoration = 'underline';
  return out;
}

// ---------- output ----------

const VISIBLE_LINES = 2000;

function Output({ screen, clipped, truncated, trimmed }: { screen: AnsiScreen; clipped: boolean; truncated: boolean; trimmed: boolean; tick: number }) {
  const [all, setAll] = useState(false);
  const lines = screen.lines;
  let end = lines.length;
  while (end > 0 && lines[end - 1].c.length === 0) end--;
  if (end === 0 && !clipped) return null;
  const start = all ? 0 : Math.max(0, end - VISIBLE_LINES);
  const rows = [];
  for (let i = start; i < end; i++) {
    const segs = lines[i].segments();
    rows.push(
      <div className="ln" key={i}>
        {segs.map((s, k) => (
          <span key={k} style={css(s.style)}>
            <PathText text={s.text} />
          </span>
        ))}
      </div>,
    );
  }
  return (
    <div className="output">
      {trimmed ? (
        <div className="note">This command printed more than is kept: the earliest output is gone, the latest is here.</div>
      ) : (
        (clipped || screen.dropped > 0) && <div className="note">Earlier output is not shown.</div>
      )}
      {start > 0 && (
        <button className="link" onClick={() => setAll(true)}>
          Show {start.toLocaleString()} earlier lines
        </button>
      )}
      {rows}
      {truncated && <div className="note">Output passed the storage limit; the rest was not saved.</div>}
    </div>
  );
}

const Block = memo(function Block({
  cmd,
  home,
  tick,
  onReuse,
  onStop,
  onOpenPath,
  onFix,
}: {
  /** Hands a failed command and the end of what it printed to Claude. */
  onFix: (cmd: CmdView) => void;
  /** Opens a path from the output in the Files tab; relative paths start at the command's folder. */
  onOpenPath: (path: string, base: string, command: string) => void;
  cmd: CmdView;
  home: string | undefined;
  /** Changes while the command is running so new output is painted. */
  tick: number;
  onReuse: (text: string) => void;
  onStop: () => void;
}) {
  const { rec } = cmd;
  const running = rec.end === undefined;
  const failed = !running && !rec.interrupted && rec.exit !== 0;
  const openPath = useCallback((path: string) => onOpenPath(path, rec.cwd, rec.text), [onOpenPath, rec.cwd, rec.text]);
  return (
    <section className={`block${running ? ' running' : ''}${failed ? ' failed' : ''}`}>
      <header>
        <span className="cwd" title={rec.cwd}>
          {shortPath(rec.cwd, home)}
        </span>
        <span className="meta">
          {running ? (
            <>
              <span className="spinner" aria-hidden="true" />
              running
              <button className="stop" onClick={onStop} title="Send Ctrl+C">
                Stop
              </button>
            </>
          ) : (
            <>
              {rec.interrupted ? (
                <span className="badge warn">interrupted</span>
              ) : failed ? (
                <>
                  <button className="link fix" title="Opens a Claude tab with this command and the end of its output written out, for you to read and send" onClick={() => onFix(cmd)}>
                    ✳ Ask Claude to fix
                  </button>
                  <span className="badge bad">exit {rec.exit}</span>
                </>
              ) : null}
              <span>{duration(rec.end! - rec.start)}</span>
              <span title={new Date(rec.start).toLocaleString()}>{clock(rec.start)}</span>
            </>
          )}
        </span>
      </header>
      <pre className="cmd" onDoubleClick={() => onReuse(rec.text)} title="Double-click to edit and run again">
        {rec.text}
      </pre>
      <PathContext.Provider value={openPath}>
        <Output screen={cmd.screen} clipped={cmd.clipped} truncated={!!rec.truncated} trimmed={!!rec.trimmed} tick={tick} />
      </PathContext.Provider>
    </section>
  );
});

// ---------- terminal pane ----------

const drafts = new Map<string, string>();
// A command clicked in another tab: it is in the shell tab's command line when that tab is shown.
conn.tap((m) => {
  if (m.type === 'shellDraft') drafts.set(`${m.proj}#${m.tab}`, m.text);
});

/** What to ask before a tab is closed; undefined when nothing is lost with it. */
function closeQuestion(project: ProjectView, t: TabView): string | undefined {
  const key = `${project.id}#${t.id}`;
  const name = `Close “${t.title}”`;
  switch (t.type) {
    case 'shell':
    case 'claude': {
      if (t.busy || t.bg) return `${name}? What is running in it is stopped, and its history is deleted.`;
      if (t.nextSeq > 1) return `${name} and delete its history?`;
      return (t.type === 'claude' ? hasClaudeDraft(key) : drafts.get(key)?.trim()) ? `${name}? What is written in it was not sent.` : undefined;
    }
    case 'files':
      return hasEdits(t.file) ? `${name}? The file shown has changes that were not saved.` : undefined;
    case 'changes': {
      const unsent = unsentIn(key);
      return unsent && `${name}? It has ${unsent}.`;
    }
    case 'issues':
      return writingIssue.has(key) ? `${name}? What is being written in it was not sent.` : undefined;
    case 'display': {
      // The screen, and the programs on it, end with the last tab that shows it.
      const screen = conn.displayOf(project.id);
      const last = !project.tabs.some((x) => x.type === 'display' && x.id !== t.id);
      return last && (screen.state || !screen.loaded) ? `${name}? The project's screen ends with it, and the programs on it lose their windows.` : undefined;
    }
    default:
      return undefined;
  }
}

/** What to ask before a project is archived; undefined when nothing that runs is ended by it. */
function archiveQuestion(project: ProjectView): string | undefined {
  // An agent in the middle of a turn: the server says no, and why.
  if (project.tabs.some((t) => t.busy && t.type === 'claude')) return undefined;
  const ends = project.tabs.filter((t) => t.busy || t.bg).map((t) => `“${t.title}”`);
  if (conn.displayOf(project.id).state) ends.push('its screen for windows');
  return ends.length ? `Archive “${project.name}”? What is running in it is stopped: ${ends.join(', ')}.` : undefined;
}

/** The projects that were put away, to bring back or delete. */
function ArchivedList({ home, onRestore }: { home?: string; onRestore: (proj: string) => void }) {
  const c = useConn();
  return (
    <ul className="archived" aria-label="Archived projects">
      {c.archived.map((p) => (
        <li key={p.id}>
          <div className="line">
            <span className="name" title={p.name}>
              {p.name}
            </span>
            <button className="ghost" title="Bring it back as it was" aria-label={`Restore project ${p.name}`} onClick={() => onRestore(p.id)}>
              Restore
            </button>
            <button
              className="ghost"
              title="Delete project"
              aria-label={`Delete archived project ${p.name}`}
              onClick={() => {
                if (confirm(`Delete project “${p.name}” with all its tabs and history? Files on disk are not touched.`)) conn.send({ type: 'deleteProject', proj: p.id });
              }}
            >
              ×
            </button>
          </div>
          <div className="sub" title={p.root}>
            {shortPath(p.root, home)}
          </div>
          <div className="when">
            {p.tabs} {p.tabs === 1 ? 'tab' : 'tabs'} · archived {ago(p.archived)}
          </div>
        </li>
      ))}
    </ul>
  );
}

let linksKey = '';
let linksValue: TabLinks = {};
/** What links to other tabs do from one tab; the same object as long as the tab is the same. */
function linksFor(proj: string, tab: string | undefined, type: TabType | undefined): TabLinks {
  const k = `${proj}#${tab}#${type}`;
  if (k !== linksKey) {
    linksKey = k;
    linksValue = {
      url: (url) => conn.send({ type: 'browserReveal', proj, url }),
      // In a shell tab the command line is right there.
      command: type === 'shell' ? undefined : (text) => conn.send({ type: 'shellReveal', proj, text, from: tab }),
    };
  }
  return linksValue;
}

function Terminal({ proj, tab, state, home, tick }: { proj: string; tab: TabView; state: TabState; home?: string; tick: number }) {
  const draftKey = `${proj}#${tab.id}`;
  const [text, setText] = useState(() => drafts.get(draftKey) ?? '');
  const [histAt, setHistAt] = useState(-1);
  const touch = useMedia(TOUCH);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const stick = useRef(true);
  const lastHeight = useRef(0);
  const firstSeq = useRef<number | undefined>(undefined);

  const running = state.commands.at(-1)?.rec.end === undefined && state.commands.length > 0;
  const fullScreen = useRef(false);
  /** The running command has a terminal: it draws the whole screen, or reads single keys. */
  const hasTerm = state.screen !== undefined || state.keys !== undefined;
  fullScreen.current = hasTerm;
  // Back from a full-screen program: typing goes to the command line again.
  useEffect(() => {
    if (!hasTerm) input.current?.focus();
  }, [hasTerm]);

  // A password is asked for: the terminal says so (echo is off), or, where it cannot be asked
  // (Windows), the last thing the command printed looks like it.
  const lastLine = () => {
    const lines = state.commands.at(-1)?.screen.lines ?? [];
    let end = lines.length;
    while (end > 0 && lines[end - 1].c.length === 0) end--;
    return end ? lines[end - 1].segments().map((s) => s.text).join('') : '';
  };
  const secret = running && !hasTerm && (!!state.hidden || /(password|passphrase)[^:]*:\s*$/i.test(lastLine()));
  /** What is typed for a password: kept out of the draft, which is stored and shared. */
  const [pass, setPass] = useState('');
  const passInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (secret) passInput.current?.focus();
    else {
      setPass('');
      if (running) input.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secret]);

  const past = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (let i = state.commands.length - 1; i >= 0; i--) {
      const t = state.commands[i].rec.text;
      if (!seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
    }
    return out;
  }, [state.commands]);

  const change = (v: string) => {
    setText(v);
    drafts.set(draftKey, v);
  };

  // Keep the view pinned to the bottom, or in place when older history is added on top.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const first = state.commands[0]?.rec.seq;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else if (firstSeq.current !== undefined && first !== undefined && first < firstSeq.current) {
      el.scrollTop += el.scrollHeight - lastHeight.current;
    }
    lastHeight.current = el.scrollHeight;
    firstSeq.current = first;
  });

  // Tell the shell how wide the pane is, in characters.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !state.loaded) return;
    let sent = 0;
    let timer = 0;
    const measure = () => {
      const w = probe.current?.getBoundingClientRect().width;
      // A full-screen program's terminal reports its own size.
      if (!w || fullScreen.current) return;
      const cols = Math.floor((el.clientWidth - 40) / (w / 20));
      if (cols > 20 && cols !== sent) {
        sent = cols;
        conn.send({ type: 'resize', proj, tab: tab.id, cols, rows: 40 });
      }
    };
    measure();
    const ro = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = window.setTimeout(measure, 150);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      clearTimeout(timer);
    };
    // After a program's terminal has gone the shell is told the pane's own width again.
  }, [proj, tab.id, state.loaded, hasTerm]);

  useEffect(() => {
    input.current?.focus();
  }, [tab.id]);

  // Grow the input with its content.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  const stop = useCallback(() => conn.send({ type: 'interrupt', proj, tab: tab.id }), [proj, tab.id]);
  const fix = useCallback((cmd: CmdView) => {
    const lines = cmd.screen.lines;
    let end = lines.length;
    while (end > 0 && lines[end - 1].c.length === 0) end--;
    const tail = lines
      .slice(Math.max(0, end - 60), end)
      .map((l) => l.segments().map((s) => s.text).join(''))
      .join('\n')
      .slice(-6000);
    hub.askClaude(
      `This command failed with exit code ${cmd.rec.exit} in ${cmd.rec.cwd}:\n\n    ${cmd.rec.text.replace(/\n/g, '\n    ')}\n\n` +
        (tail.trim() ? `The end of what it printed:\n\n\`\`\`\n${tail}\n\`\`\`\n\n` : 'It printed nothing.\n\n') +
        'Find out why it failed and fix the cause.',
      { cwd: cmd.rec.cwd, title: 'Fix a failed command' },
    );
  }, []);
  const openPath = useCallback(
    (path: string, base: string, command: string) =>
      conn.send({ type: 'fsReveal', proj, path, base, from: tab.id, command }),
    [proj, tab.id],
  );
  const reuse = useCallback(
    (t: string) => {
      change(t);
      input.current?.focus();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [draftKey],
  );

  // Tab completion: one match is filled in; several fill in what they share and are listed.
  const [choices, setChoices] = useState<{ from: number; to: number; items: { insert: string; label: string; dir?: boolean }[] } | null>(null);
  const latest = useRef(text);
  latest.current = text;
  const putWord = (from: number, to: number, insert: string) => {
    const next = latest.current.slice(0, from) + insert + latest.current.slice(to);
    change(next);
    const at = from + insert.length;
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(at, at);
    });
    return at;
  };
  const completeAt = async (pos: number) => {
    const asked = latest.current;
    const r = await conn.complete(proj, tab.id, asked, pos);
    if (!r || latest.current !== asked) return;
    if (r.items.length === 0) return setChoices(null);
    if (r.items.length === 1) {
      const it = r.items[0];
      putWord(r.from, r.to, it.insert + (it.dir ? '' : ' '));
      return setChoices(null);
    }
    let shared = r.items[0].insert;
    for (const it of r.items) {
      let n = 0;
      while (n < shared.length && n < it.insert.length && shared[n] === it.insert[n]) n++;
      shared = shared.slice(0, n);
    }
    const typed = asked.slice(r.from, r.to);
    const to = shared.length > typed.length ? putWord(r.from, r.to, shared) : r.to;
    setChoices({ from: r.from, to, items: r.items });
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      setChoices(null);
      if (running) {
        conn.send({ type: 'input', proj, tab: tab.id, data: text + '\r' });
        change('');
      } else if (text.trim()) {
        conn.send({ type: 'run', proj, tab: tab.id, text, screen: screenSize() });
        change('');
        setHistAt(-1);
        stick.current = true;
      }
      return;
    }
    if (e.ctrlKey && !e.altKey && !e.metaKey) {
      const noSelection = el.selectionStart === el.selectionEnd && !window.getSelection()?.toString();
      if (e.key === 'c' && running && noSelection) {
        e.preventDefault();
        stop();
        return;
      }
      if (e.key === 'd' && running && !text) {
        e.preventDefault();
        conn.send({ type: 'input', proj, tab: tab.id, data: '\x04' });
        return;
      }
    }
    if (running) return;
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && el.selectionStart === el.selectionEnd && text.trim()) {
      e.preventDefault();
      void completeAt(el.selectionStart);
      return;
    }
    if (e.key === 'Escape' && choices) {
      e.preventDefault();
      setChoices(null);
      return;
    }
    if (e.key === 'ArrowUp' && !text.slice(0, el.selectionStart).includes('\n')) {
      const next = Math.min(histAt + 1, past.length - 1);
      if (next >= 0 && next !== histAt) {
        e.preventDefault();
        setHistAt(next);
        change(past[next]);
      }
    } else if (e.key === 'ArrowDown' && histAt >= 0 && !text.slice(el.selectionEnd).includes('\n')) {
      e.preventDefault();
      const next = histAt - 1;
      setHistAt(next);
      change(next >= 0 ? past[next] : '');
    }
  };

  /** A key from the row of buttons a touch screen gets: it does what the key does. */
  const press = (key: string) => {
    const el = input.current;
    if (!el) return;
    onKey({ key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, currentTarget: el, preventDefault() {}, nativeEvent: { isComposing: false } } as unknown as KeyboardEvent<HTMLTextAreaElement>);
    el.focus();
  };

  return (
    <div className="terminal">
      {hasTerm && <FullScreen proj={proj} tab={tab.id} onStop={stop} keys={state.keys !== undefined} repaint={state.screen !== undefined} />}
      <div
        className="scroll"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        onMouseUp={() => {
          if (!window.getSelection()?.toString()) input.current?.focus();
        }}
      >
        <span className="probe" ref={probe} aria-hidden="true">
          MMMMMMMMMMMMMMMMMMMM
        </span>
        {!state.loaded && <div className="hint">Loading history…</div>}
        {state.loaded && state.more && (
          <button className="link older" disabled={state.loadingMore} onClick={() => conn.loadOlder(proj, tab.id)}>
            {state.loadingMore ? 'Loading…' : 'Load older commands'}
          </button>
        )}
        {state.loaded && state.commands.length === 0 && (
          <div className="hint">
            No commands yet. Type one below and press Enter.
            <br />
            Shift+Enter adds a line; ↑ and ↓ walk through this tab’s history.
          </div>
        )}
        {state.commands.map((c) => (
          <Block
            key={c.rec.seq}
            cmd={c}
            home={home}
            tick={c.rec.end === undefined ? tick : 0}
            onReuse={reuse}
            onStop={stop}
            onOpenPath={openPath}
            onFix={fix}
          />
        ))}
      </div>
      <div className={`prompt${running ? ' busy' : ''}`}>
        <div className="where" title={tab.cwd}>
          {running ? 'input to the running command' : shortPath(tab.cwd, home)}
          {running && !hasTerm && (
            <button
              className="link keys"
              title="Gives the running program a terminal that takes every key: Tab, arrows, Ctrl keys. It happens by itself for ssh and other programs that read single keys."
              onClick={() => conn.send({ type: 'keys', proj, tab: tab.id })}
            >
              ⌨ type straight into it
            </button>
          )}
        </div>
        <div className="row">
          {choices && (
            <div className="cmd-menu completions" role="listbox" aria-label="Completions">
              {choices.items.map((it) => (
                <button
                  key={it.insert}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className={`cmd-item${it.dir ? ' dir' : ''}`}
                  onMouseDown={(ev) => ev.preventDefault()}
                  onClick={() => {
                    putWord(choices.from, choices.to, it.insert + (it.dir ? '' : ' '));
                    setChoices(null);
                  }}
                >
                  {it.label}
                </button>
              ))}
            </div>
          )}
          <span className="sigil" aria-hidden="true">
            {running ? '›' : '$'}
          </span>
          {secret && (
            <input
              ref={passInput}
              type="password"
              className="secret"
              value={pass}
              autoComplete="off"
              aria-label="Password for the running command"
              placeholder="The command asks for a password · typing is hidden · Enter sends"
              onChange={(e) => setPass(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  conn.send({ type: 'input', proj, tab: tab.id, data: pass + '\r' });
                  setPass('');
                } else if (e.ctrlKey && e.key === 'c') {
                  e.preventDefault();
                  stop();
                } else if (e.ctrlKey && e.key === 'd' && !pass) {
                  e.preventDefault();
                  conn.send({ type: 'input', proj, tab: tab.id, data: '\x04' });
                }
              }}
            />
          )}
          <textarea
            hidden={secret}
            ref={input}
            rows={1}
            value={text}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={running ? 'Input to the running command' : 'Command'}
            placeholder={running ? 'Enter sends a line · Ctrl+C stops · Ctrl+D ends input' : 'Type a command · Tab completes names'}
            onChange={(e) => {
              change(e.target.value);
              setChoices(null);
              setHistAt(-1);
            }}
            onKeyDown={onKey}
          />
        </div>
        {touch && !secret && (
          // A phone's keyboard has no Tab, no arrows and no Ctrl: these stand in for them.
          <div className="touch-keys" onPointerDown={(e) => e.preventDefault()}>
            {running ? (
              <>
                <button type="button" onClick={stop} title="Stop the command">
                  Ctrl+C
                </button>
                <button type="button" onClick={() => conn.send({ type: 'input', proj, tab: tab.id, data: '\x04' })} title="End the input">
                  Ctrl+D
                </button>
              </>
            ) : (
              <>
                <button type="button" onClick={() => press('Tab')} title="Complete the name being typed">
                  Tab
                </button>
                <button type="button" onClick={() => press('ArrowUp')} aria-label="Earlier command">
                  ↑
                </button>
                <button type="button" onClick={() => press('ArrowDown')} aria-label="Later command">
                  ↓
                </button>
              </>
            )}
            <span className="grow" />
            <button type="button" className="go" onClick={() => press('Enter')}>
              {running ? 'Send' : 'Run'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- password ----------

/** Plain HTTP to anything but this computer sends what is typed unencrypted. */
const openLine = location.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) && !location.hostname.endsWith('.localhost');

function PasswordBox({ has, result }: { has: boolean; result: { ok: boolean; error?: string } | null }) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!busy || !result) return;
    setBusy(false);
    if (!result.ok) return setProblem(result.error ?? 'The password was not changed.');
    setOpen(false);
    setCurrent('');
    setNext('');
    setAgain('');
    setNote(has ? 'Password saved. Other browsers have to sign in again.' : 'Password removed. Other browsers have to sign in again.');
  }, [result]);

  const ask = (password: string | null) => {
    setProblem(null);
    if (password !== null && password !== again) return setProblem('The two new passwords are not the same.');
    if (password !== null && password.length < 8) return setProblem('The password must have at least 8 characters.');
    if (has && !current) return setProblem('Type the current password.');
    setBusy(true);
    conn.setPassword(has ? current : undefined, password);
  };

  if (!open)
    return (
      <div className="password-closed">
        <button
          className="link"
          onClick={() => {
            setOpen(true);
            setNote(null);
            setProblem(null);
          }}
          title="A password lets you sign in from another computer without the access token"
        >
          {has ? 'Change password' : 'Set a password'}
        </button>
        {note && <div className="muted">{note}</div>}
      </div>
    );

  return (
    <form
      className="project-form password-form"
      onSubmit={(e) => {
        e.preventDefault();
        ask(next);
      }}
    >
      {has && (
        <label>
          Current password
          <input type="password" autoFocus autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
        </label>
      )}
      <label>
        New password
        <input type="password" autoFocus={!has} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
      </label>
      <label>
        Type it again
        <input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
      </label>
      {openLine && <div className="muted">This connection is not encrypted, so the password can be read by others on this network.</div>}
      {problem && (
        <div className="msg error" role="alert">
          {problem}
        </div>
      )}
      <div className="row">
        <button className="primary small" disabled={busy}>
          {has ? 'Change' : 'Set password'}
        </button>
        <button type="button" className="ghost small" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      {has && (
        <button type="button" className="link" disabled={busy} onClick={() => ask(null)} title="After this, only the access token signs in">
          Remove the password
        </button>
      )}
    </form>
  );
}

// ---------- networks ----------

/** A QR code for an address, to open it on a phone without typing. Always dark on white, which is what cameras expect. */
function QrCode({ text }: { text: string }) {
  const path = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 4} ${r + 4}h1v1h-1z`;
    return { d, size: n + 8 };
  }, [text]);
  return (
    <svg className="qr" viewBox={`0 0 ${path.size} ${path.size}`} role="img" aria-label={`QR code for ${text}`} shapeRendering="crispEdges">
      <rect width={path.size} height={path.size} fill="#fff" />
      <path d={path.d} fill="#000" />
    </svg>
  );
}

/** Which networks other computers may connect on. Shown only on the server's own computer. */
function NetworkBox({ networks, port, hasPassword }: { networks: NetworkView[]; port: number; hasPassword: boolean }) {
  const [open, setOpen] = useState(false);
  const [qr, setQr] = useState<string | null>(null);
  const fresh = networks.filter((n) => n.here && n.state === 'new');
  const serving = networks.filter((n) => n.serving);
  const allow = (n: NetworkView) => {
    const ok = confirm(
      `Let other computers on “${n.name}” open lightshell?\n\n` +
        'They sign in with your password. The connection is plain HTTP, so allow this only on a network you trust, such as the one at home. ' +
        'lightshell remembers the network and asks again on any other.',
    );
    if (ok) conn.setNetwork(n.id, true);
  };
  const url = (host: string | undefined) => `http://${host}:${port}/`;
  const status = (n: NetworkView) =>
    n.serving
      ? 'Other computers can open:'
      : n.error
        ? `Allowed, but not reachable: ${n.error}`
        : n.state === 'blocked'
          ? 'Blocked for other computers'
          : n.state === 'new'
            ? 'New here. Other computers cannot connect.'
            : !n.here
              ? 'Allowed. This computer is not on it now.'
              : 'Allowed, but no password is set, so other computers cannot connect.';
  const row = (n: NetworkView) => (
    <div className={`network${n.state === 'new' && n.here ? ' fresh' : ''}`} key={n.id}>
      <div className="name" title={n.subnet}>
        {n.name}
      </div>
      <div className="muted">{status(n)}</div>
      {n.serving && (
        <>
          {n.host && (
            <div className="address" title="This computer's name on the network">
              {url(n.host)}
            </div>
          )}
          <div className="address" title={n.host ? 'The same, for devices that do not find the name' : undefined}>
            {url(n.address)}
          </div>
          {qr === n.id && <QrCode text={url(n.address)} />}
        </>
      )}
      <div className="row">
        {n.serving && (
          <button className="ghost small" aria-pressed={qr === n.id} title="Show a code to open the address with a phone's camera" onClick={() => setQr(qr === n.id ? null : n.id)}>
            {qr === n.id ? 'Hide QR code' : 'QR code'}
          </button>
        )}
        {n.state !== 'allowed' && n.here && (
          <button className="primary small" disabled={!hasPassword} title={hasPassword ? undefined : 'Set a password first: other computers sign in with it'} onClick={() => allow(n)}>
            Allow
          </button>
        )}
        {n.state !== 'blocked' && n.here && (
          <button className="ghost small" onClick={() => conn.setNetwork(n.id, false)}>
            Block
          </button>
        )}
        {n.state !== 'new' && (
          <button className="ghost small" title="Forget what was decided; lightshell asks again the next time" onClick={() => conn.setNetwork(n.id, null)}>
            Forget
          </button>
        )}
      </div>
    </div>
  );
  const shown = open ? networks : fresh;
  return (
    <div className="network-box">
      <button className="link" onClick={() => setOpen(!open)} title="Which networks other computers may connect on" aria-expanded={open}>
        {serving.length ? `Network: shared on ${serving.map((n) => n.name).join(', ')}` : 'Network: this computer only'}
      </button>
      {shown.map(row)}
      {!hasPassword && shown.some((n) => n.here && n.state !== 'allowed') && <div className="muted">Set a password below before allowing a network.</div>}
      {open && !networks.length && <div className="muted">This computer is not on a network lightshell can recognise.</div>}
    </div>
  );
}

/** Beside the name in the sidebar: how the connection is, and the way to restarting and updating the server. */
function ServerButton() {
  const c = useConn();
  const u = c.update;
  const can = !!u && u.available > 0 && !u.blocked && !u.error;
  const going = !!u?.running;
  return (
    <button
      className={`ghost server-btn${can ? ' has' : ''}`}
      aria-expanded={c.updateOpen}
      title={`Server: ${c.status}${can ? `. A newer lightshell is there (${u.available} new).` : u?.stale ? '. Its sources were changed after the last build.' : ''}\nClick to restart or update lightshell`}
      onClick={() => conn.showUpdate(!c.updateOpen)}
    >
      {going ? <span className="spinner" /> : can ? <span className="pill">Update</span> : u?.stale ? <span className="pill quiet">Build</span> : null}
      <span className={`dot ${c.status}`} />
      <span className="gear" aria-hidden>
        ⚙
      </span>
    </button>
  );
}

/** Above the tabs: the agent sessions that a stop of the server cut off, to take up again or let be. */
function CutOff({ onShow }: { onShow: (proj: string, tab: string) => void }) {
  const c = useConn();
  const cut = c.projects.flatMap((p) => p.tabs.flatMap((t) => (t.cut === undefined ? [] : [{ proj: p.id, tab: t.id, name: `${p.name} › ${t.title}`, at: t.cut }])));
  if (!cut.length) return null;
  const act = (list: typeof cut, dismiss = false) => conn.send({ type: 'cutResume', tabs: list.map(({ proj, tab }) => ({ proj, tab })), dismiss });
  const off = c.status !== 'online';
  return (
    <section className="cut-off" aria-label="Sessions that were cut off">
      <div className="row">
        <b>{cut.length === 1 ? '1 session was' : `${cut.length} sessions were`} cut off when lightshell stopped</b>
        <span className="grow" />
        {cut.length > 1 && (
          <>
            <button className="primary small" disabled={off} title="Asks each agent to carry on from where it was" onClick={() => act(cut)}>
              Resume all
            </button>
            <button className="ghost small" disabled={off} title="Takes them off this list; the conversations stay" onClick={() => act(cut, true)}>
              Dismiss all
            </button>
          </>
        )}
      </div>
      <ul>
        {cut.map((x) => (
          <li key={`${x.proj}#${x.tab}`} className="row">
            <button className="link name" title="Show this session" onClick={() => onShow(x.proj, x.tab)}>
              {x.name}
            </button>
            <span className="muted" title={new Date(x.at).toLocaleString()}>
              {ago(x.at)}
            </span>
            <span className="grow" />
            <button className={cut.length > 1 ? 'ghost bordered small' : 'primary small'} disabled={off} aria-label={`Resume ${x.name}`} title="Asks the agent to carry on from where it was" onClick={() => act([x])}>
              Resume
            </button>
            <button className="ghost small" disabled={off} aria-label={`Dismiss ${x.name}`} title="Takes it off this list; the conversation stays" onClick={() => act([x], true)}>
              Dismiss
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Under the sidebar's head, opened from the server button there: the version, whether a newer one is there, and updating or restarting the server. */
function ServerBox() {
  const c = useConn();
  const u = c.update;
  const open = c.updateOpen;
  /** Since when the server has been away for a restart asked for here. */
  const [away, setAway] = useState(0);
  const [, tick] = useState(0);
  const logRef = useRef<HTMLPreElement>(null);
  const restarting = !!u?.running?.restarting;
  useEffect(() => {
    if (restarting && !away) setAway(Date.now());
    if (!restarting && c.status === 'online' && away) setAway(0);
  }, [restarting, c.status, away]);
  useEffect(() => {
    if (!away) return;
    const t = window.setInterval(() => tick((n) => n + 1), 5000);
    return () => clearInterval(t);
  }, [away]);
  useEffect(() => {
    if (u?.last) sessionStorage.removeItem(UPDATING_KEY);
  }, [u?.last]);
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [u?.running?.log]);
  if (!c.info) return null;

  const can = !!u && u.available > 0 && !u.blocked && !u.error;
  const busy = c.projects.flatMap((p) => p.tabs.filter((t) => t.busy).map((t) => `${p.name} › ${t.title}`));
  const go = (how: 'update' | 'build' | 'restart') => {
    const what = how === 'restart' ? 'Restart lightshell?' : how === 'build' ? 'Build lightshell from its sources and restart it?' : `Update lightshell (${newThings}) and restart it?`;
    const cost =
      'Everything running in tabs stops with the server: shells, commands and agents in the middle of a turn. What they printed and the conversations are kept, ' +
      'and an agent that was cut off is asked to carry on when the server is back.' +
      (busy.length ? `\n\nBusy now: ${busy.join(', ')}` : '\n\nNothing is busy now.');
    if (window.confirm(`${what}\n\n${cost}`)) conn.runUpdate(how);
  };
  /** Agents in the middle of a turn, which a restart can wait for. */
  const working = c.projects.flatMap((p) => p.tabs.filter((t) => t.busy && t.type === 'claude').map((t) => `${p.name} › ${t.title}`));
  /** What the one button does: whatever there is to do. */
  const main = can ? 'update' : u?.stale ? 'build' : 'restart';
  const unit = u?.install === 'npm' ? 'version' : 'commit';
  const newThings = u ? `${u.available} new ${unit}${u.available === 1 ? '' : 's'}` : '';
  if (!open) return null;
  return (
    <div className="update-box" role="group" aria-label="Update or restart lightshell">
      <div className="row head">
        <b>
          Server · lightshell {c.info.version}
          {u?.current && u.install === 'git' ? <span className="muted"> ({u.current})</span> : null}
        </b>
        <button className="ghost small close" aria-label="Close" title="Close" onClick={() => conn.showUpdate(false)}>
          ×
        </button>
      </div>
      {u?.running ? (
        <>
          <div className="row" role="status">
            <span className="spinner" />
            {restarting ? 'Restarting…' : `${u.running.step}…${u.running.of ? ` (step ${u.running.n} of ${u.running.of})` : ''}`}
          </div>
          {restarting && (
            <div className="muted">
              {away && Date.now() - away > 60_000
                ? 'It has not come back. On the server, look at update.log and server.log in the update folder of its data folder (~/.lightshell/data/update), and start lightshell by hand.'
                : 'This page reconnects by itself when the server is back.'}
            </div>
          )}
          {u.running.log && (
            <pre className="update-log" ref={logRef}>
              {u.running.log}
            </pre>
          )}
        </>
      ) : !u ? (
        <div className="muted">Looking…</div>
      ) : u.waiting ? (
        <>
          <div className="row" role="status">
            <span className="spinner" />
            Waiting for {working.length ? working.join(', ') : 'the agents'} to finish.
          </div>
          <div className="muted">Then lightshell {main === 'restart' ? 'restarts' : main === 'build' ? 'is built and restarts' : 'is updated and restarts'}. No agent starts a new turn meanwhile: messages you send wait for the server that comes back.</div>
          <div className="row">
            <button className="ghost bordered small" title="Does not wait: agents in the middle of a turn are cut off, and asked to carry on afterwards" onClick={() => go(main)}>
              Do it now
            </button>
            <button className="ghost small" onClick={() => conn.cancelUpdate()}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <>
          {u.last && (
            <div className={u.last.ok ? 'said ok' : 'said bad'} role="status">
              {u.last.text}
            </div>
          )}
          {u.last && !u.last.ok && u.last.log && <pre className="update-log">{u.last.log}</pre>}
          {c.updateProblem && (
            <div className="said bad" role="alert">
              {c.updateProblem}
            </div>
          )}
          {u.install === 'none' ? (
            <div className="muted">This copy is neither a git checkout nor installed with npm, so it cannot update itself.</div>
          ) : u.error ? (
            <div className="said bad">Could not look for a newer version: {u.error}</div>
          ) : u.available ? (
            <>
              <div>
                {newThings[0].toUpperCase() + newThings.slice(1)}
                {u.latest ? <span className="muted"> ({u.latest})</span> : null}
              </div>
              {!!u.notes?.length && (
                <ul className="update-notes">
                  {u.notes.slice(0, 8).map((n, i) => (
                    <li key={i}>{n}</li>
                  ))}
                  {u.notes.length > 8 || u.available > u.notes.length ? <li className="muted">and {u.available - Math.min(8, u.notes.length)} more</li> : null}
                </ul>
              )}
              {u.blocked && <div className="said bad">{u.blocked}</div>}
            </>
          ) : (
            <div className="muted">
              {u.blocked ?? 'This is the newest version.'}
              {u.checked ? ` Looked ${ago(u.checked)}.` : ''}
            </div>
          )}
          <div className="row">
            {/* One button: it updates when there is something to update to, builds when the sources are newer than the build, and only restarts otherwise. */}
            <button
              className={main === 'restart' ? 'ghost bordered small' : 'primary small'}
              title={
                main === 'restart'
                  ? 'Stops the server and starts it again with the same options'
                  : main === 'build'
                    ? 'Runs npm run build, and restarts the server when that went well'
                    : u.install === 'npm'
                      ? 'Installs the newest version with npm, then restarts the server'
                      : 'Pulls, runs npm install and npm run build, and restarts the server when all of it went well'
              }
              onClick={() => go(main)}
            >
              {main === 'update' ? 'Update and restart' : main === 'build' ? 'Build and restart' : 'Restart'}
            </button>
            {working.length > 0 && (
              <button
                className="ghost bordered small"
                title={`Waits for ${working.join(', ')} to finish, starting no new turn meanwhile, and then does the same. Commands running in shell tabs are not waited for.`}
                onClick={() => conn.runUpdate(main, true)}
              >
                …when agents finish
              </button>
            )}
            <button className="ghost small" onClick={() => conn.checkUpdate(true)}>
              Look again
            </button>
          </div>
          {u.stale && <div className="muted">The sources here were changed after the last build{main === 'update' ? '; updating builds them too' : ', so a restart alone would change nothing'}.</div>}
          {main !== 'restart' && (
            <button className="link" title="Stops the server and starts it again as it is" onClick={() => go('restart')}>
              Restart only
            </button>
          )}
        </>
      )}
    </div>
  );
}

// ---------- inline rename ----------

function Editable({ value, onSave, className }: { value: string; onSave: (v: string) => void; className?: string }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  if (!editing) {
    return (
      <span
        className={className}
        title="Double-click to rename"
        onDoubleClick={(e) => {
          e.stopPropagation();
          setDraft(value);
          setEditing(true);
        }}
      >
        {value}
      </span>
    );
  }
  const done = (save: boolean) => {
    setEditing(false);
    if (save && draft.trim() && draft.trim() !== value) onSave(draft.trim());
  };
  return (
    <input
      className="rename"
      autoFocus
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => done(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') done(true);
        if (e.key === 'Escape') done(false);
      }}
    />
  );
}

// ---------- project form ----------

type Where = 'existing' | 'new' | 'clone';
const WHERE: { id: Where; label: string; title: string }[] = [
  { id: 'existing', label: 'Existing', title: 'A folder that is on the server already' },
  { id: 'new', label: 'New folder', title: 'Make a folder, and a git repository if you like' },
  { id: 'clone', label: 'Clone', title: 'Copy a repository from GitHub or another address' },
];
const PARENT_KEY = 'lightshell.projectParent';

/** A folder name for a project name: "My App" becomes my-app. */
const folderFor = (name: string): string =>
  name
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^[-.]+|-+$/g, '');

function ProjectForm({ home, windows, onDone, onMade, autoFocus }: { home?: string; windows?: boolean; onDone?: () => void; onMade?: (proj: string, xcite: boolean) => void; autoFocus?: boolean }) {
  const [where, setWhere] = useState<Where>('existing');
  const [name, setName] = useState('');
  const [root, setRoot] = useState('');
  /** The folder a new or cloned project's folder is made in. */
  const [parent, setParent] = useState(() => localStorage.getItem(PARENT_KEY) ?? '');
  const [repo, setRepo] = useState('');
  const [git, setGit] = useState(true);
  const [github, setGithub] = useState(false);
  const [priv, setPriv] = useState(true);
  const [xcite, setXcite] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [account, setAccount] = useState<GhAccount | null>(null);
  const [owner, setOwner] = useOwner(account);

  useEffect(() => {
    if (where !== 'existing' && !account) void conn.gh(undefined, undefined, { q: 'account' }).then((r) => setAccount(r.account ?? { installed: false }));
  }, [where]);

  const sep = windows ? '\\' : '/';
  const into = (parent.trim() || home || '').replace(/[\\/]+$/, '');
  const repoName = /([^/:\\]+?)(\.git)?\/?$/.exec(repo.trim())?.[1] ?? '';
  const folder = where === 'clone' ? repoName : folderFor(name);
  const title = name.trim() || (where === 'clone' ? repoName : '');
  const ready = !!title && (where === 'existing' || (!!folder && (where === 'new' || !!repo.trim())));
  const canGithub = !!account?.login;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setProblem(null);
    const r = await conn.createProject(
      where === 'existing'
        ? { name: title, root: root.trim() || undefined }
        : where === 'new'
          ? { name: title, root: `${into}${sep}${folder}`, make: 'folder', git: git || (github && canGithub), github: github && canGithub ? (priv ? 'private' : 'public') : undefined, owner: github && canGithub && owner !== account?.login ? owner : undefined }
          : { name: title, root: into, make: 'clone', repo: repo.trim() },
    );
    setBusy(false);
    if (!r.ok) return setProblem(r.error ?? 'The project was not made.');
    if (where !== 'existing' && parent.trim()) localStorage.setItem(PARENT_KEY, parent.trim());
    if (r.warning) conn.fail(r.warning);
    setName('');
    setRoot('');
    setRepo('');
    setBrowsing(false);
    setXcite(false);
    if (r.proj) onMade?.(r.proj, xcite);
    onDone?.();
  };
  return (
    <form className="project-form" onSubmit={(e) => void submit(e)}>
      <div className="seg" role="group" aria-label="Where the project's folder comes from">
        {WHERE.map((w) => (
          <button
            key={w.id}
            type="button"
            aria-pressed={where === w.id}
            title={w.title}
            onClick={() => {
              setWhere(w.id);
              setBrowsing(false);
              setProblem(null);
            }}
          >
            {w.label}
          </button>
        ))}
      </div>
      {where === 'clone' && (
        <label>
          Repository
          <input value={repo} onChange={(e) => setRepo(e.target.value)} autoFocus placeholder="owner/name, or its address" spellCheck={false} autoCapitalize="off" />
        </label>
      )}
      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} autoFocus={autoFocus && where !== 'clone'} placeholder={where === 'clone' ? repoName || 'my-app' : 'my-app'} />
      </label>
      {where === 'existing' ? (
        <label>
          Directory on the server
          <span className="dir-row">
            <input value={root} onChange={(e) => setRoot(e.target.value)} placeholder={home ?? 'home directory'} spellCheck={false} />
            <button type="button" className="ghost small" aria-expanded={browsing} onClick={() => setBrowsing(!browsing)}>
              {browsing ? 'Close' : 'Browse…'}
            </button>
          </span>
        </label>
      ) : (
        <label>
          {where === 'clone' ? 'Clone into' : 'Create in'}
          <span className="dir-row">
            <input value={parent} onChange={(e) => setParent(e.target.value)} placeholder={home ?? 'home directory'} spellCheck={false} />
            <button type="button" className="ghost small" aria-expanded={browsing} onClick={() => setBrowsing(!browsing)}>
              {browsing ? 'Close' : 'Browse…'}
            </button>
          </span>
        </label>
      )}
      {browsing && <DirPicker key={where} start={(where === 'existing' ? root : parent).trim() || undefined} onPick={where === 'existing' ? setRoot : setParent} />}
      {where !== 'existing' && folder && (
        <div className="muted path" title={`${into}${sep}${folder}`}>
          {shortPath(`${into}${sep}${folder}`, home)}
        </div>
      )}
      {where === 'new' && (
        <>
          <label className="check">
            <input type="checkbox" checked={git || (github && canGithub)} disabled={github && canGithub} onChange={(e) => setGit(e.target.checked)} />
            Start a git repository
          </label>
          <label className="check" title={canGithub ? `As ${account?.login}` : account ? (account.installed ? 'gh is not signed in on the server: run gh auth login in a shell tab' : 'Needs the GitHub command line tool, gh, on the server') : undefined}>
            <input type="checkbox" checked={github && canGithub} disabled={!canGithub} onChange={(e) => setGithub(e.target.checked)} />
            Create it on GitHub too
          </label>
          {github && canGithub && (
            <div className="check choice">
              {account && <OwnerPick account={account} owner={owner} setOwner={setOwner} />}
              <label>
                <input type="radio" name="project-vis" checked={priv} onChange={() => setPriv(true)} /> Private
              </label>
              <label>
                <input type="radio" name="project-vis" checked={!priv} onChange={() => setPriv(false)} /> Public
              </label>
            </div>
          )}
          {account && !canGithub && <div className="muted">{account.installed ? 'To use GitHub, run gh auth login in a shell tab.' : 'To use GitHub, install gh (cli.github.com) on the server.'}</div>}
        </>
      )}
      <XciteOffer on={xcite} setOn={setXcite} />
      {problem && (
        <div className="msg error" role="alert">
          {problem}
        </div>
      )}
      <div className="actions">
        {onDone && (
          <button type="button" className="ghost" onClick={onDone}>
            Cancel
          </button>
        )}
        <button type="submit" className="primary" disabled={!ready || busy}>
          {busy ? (where === 'clone' ? 'Cloning…' : 'Creating…') : where === 'clone' ? 'Clone' : 'Create project'}
        </button>
      </div>
    </form>
  );
}

// ---------- git status in the tab bar ----------

/** The state of the checkout in the project's folder, always in view: branch, changes, commits to push and pull. */
/** What the checkout on screen works against, and the way to publish it. Nothing for a project without either. */
function BackendChip({ proj, dir, publishing, onPublish }: { proj: string; dir: string; publishing: boolean; onPublish: () => void }) {
  const st = useBackend(proj, dir);
  if (!st) return null;
  return (
    <>
      {st.connected && (
        <button
          className={`ghost git-chip env${st.box || st.own ? '' : ' live'}`}
          title={st.own ? 'This app uses the keys in its own files.\nClick to see what is deployed, and to deploy' : st.box ? `This checkout works in the sandbox ${st.box.name}${st.box.shared ? ', which it shares with another' : ''}. Nothing done here reaches live data.\nClick to see what is deployed, and to deploy` : 'This checkout has no sandbox: its app uses live data.\nClick to make one'}
          onClick={() => hub.openBackend(undefined, dir)}
        >
          {st.own ? 'Backend' : st.box ? 'Sandbox' : 'Live data'}
        </button>
      )}
      {st.site && (
        <button className={`ghost bordered small publish-btn${publishing ? ' on' : ''}`} aria-expanded={publishing} title={st.published ? `Published at ${st.published.url}` : 'Put this app on the web'} onClick={onPublish}>
          Publish
        </button>
      )}
    </>
  );
}

function GitChip({ proj, onOpen }: { proj: string; onOpen: () => void }) {
  const c = useConn();
  const st = c.repo.get(proj);
  const ci = c.ciOf(proj);
  useEffect(() => {
    const ask = () => conn.send({ type: 'gitStatus', proj });
    const off = conn.tap((m) => {
      // Something was done in one of the project's tabs: do not wait for the next look.
      if (m.type === 'gitDone' && m.proj === proj) ask();
    });
    ask();
    const timer = window.setInterval(() => {
      if (!document.hidden && conn.status === 'online') ask();
    }, 6000);
    window.addEventListener('focus', ask);
    return () => {
      off();
      clearInterval(timer);
      window.removeEventListener('focus', ask);
    };
  }, [proj]);
  if (!st || st.error) return null;
  const n = st.files.length;
  const said = [
    `On ${st.branch || `commit ${st.head ?? ''}`}${st.github ? `, ${st.github}` : st.remote ? '' : ', not on a remote yet'}`,
    n ? `${n} ${n === 1 ? 'file' : 'files'} changed and not committed` : 'Nothing to commit',
    st.ahead ? `${st.ahead} ${st.ahead === 1 ? 'commit' : 'commits'} to push` : '',
    st.behind ? `${st.behind} ${st.behind === 1 ? 'commit' : 'commits'} to pull` : '',
    st.merging ? 'A merge is waiting to be finished' : '',
    'Click to open the Changes tab',
  ].filter(Boolean);
  return (
    <>
      {ci && ci.state !== 'passing' && (
        <button
          className={`ghost git-chip ci ${ci.state}`}
          title={`${ci.state === 'failing' ? 'Failing' : 'Running'} on ${st.branch}: ${ci.runs.map((r) => r.workflow).join(', ')}\nClick to see the run`}
          onClick={() => hub.openIssues({ run: ci.runs[0].id })}
        >
          {ci.state === 'failing' ? '✗' : '…'} <span>{ci.runs.length === 1 ? ci.runs[0].workflow : 'CI'}</span>
        </button>
      )}
      <button className="ghost git-chip" title={said.join('\n')} onClick={onOpen}>
        ⑂ <span className="branch">{st.branch || st.head || '?'}</span>
        {n ? <span className="changed">●{n}</span> : null}
        {st.ahead ? <span>↑{st.ahead}</span> : null}
        {st.behind ? <span className="behind">↓{st.behind}</span> : null}
        {st.merging ? <span className="behind">merging</span> : null}
      </button>
    </>
  );
}

/** In the project list: whether a project has changes to commit, or commits to push or pull. */
function RepoMark({ st, failing }: { st: ReturnType<typeof conn.repo.get>; failing?: string }) {
  if (!st || st.error) return null;
  const n = st.files.length;
  if (!n && !st.ahead && !st.behind && !st.merging && !failing) return null;
  const said = [
    `On ${st.branch || `commit ${st.head ?? ''}`}`,
    n ? `${n} ${n === 1 ? 'file' : 'files'} changed and not committed` : '',
    st.ahead ? `${st.ahead} ${st.ahead === 1 ? 'commit' : 'commits'} to push` : '',
    st.behind ? `${st.behind} ${st.behind === 1 ? 'commit' : 'commits'} to pull` : '',
    st.merging ? 'A merge is waiting to be finished' : '',
    failing ? `Failing on GitHub: ${failing}` : '',
  ].filter(Boolean);
  return (
    <span className="repo-mark" title={said.join('\n')}>
      {failing ? <span className="failing">✗</span> : null}
      {n ? <span className="changed">●</span> : null}
      {st.ahead ? <span>↑{st.ahead}</span> : null}
      {st.behind || st.merging ? <span className="behind">{st.merging ? '!' : `↓${st.behind}`}</span> : null}
    </span>
  );
}

type DirListed = Extract<ServerMsg, { type: 'dirListed' }>;
let dirAsk = 0;

/** Folders on the server, to walk through; every folder opened becomes the picked one. */
/** Gives a project another folder: its own, renamed or moved on disk, or one that is already there. */
function MoveForm({ proj, name, root, onDone }: { proj: string; name: string; root: string; onDone: () => void }) {
  const [to, setTo] = useState(root);
  const [rename, setRename] = useState(true);
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ready = !!to.trim() && to.trim().replace(/[\\/]+$/, '') !== root;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setProblem(null);
    const r = await conn.moveProject(proj, to.trim(), rename);
    setBusy(false);
    if (!r.ok) return setProblem(r.error ?? 'The folder was not changed.');
    if (r.warning) conn.fail(r.warning);
    onDone();
  };
  return (
    <form className="project-form move-form" onSubmit={(e) => void submit(e)} onClick={(e) => e.stopPropagation()}>
      <div className="seg" role="group" aria-label="What to do">
        <button type="button" aria-pressed={rename} title="Rename or move the project's folder on disk" onClick={() => setRename(true)}>
          Rename folder
        </button>
        <button type="button" aria-pressed={!rename} title="The folder was moved already, or the project should use another one: only the project changes" onClick={() => setRename(false)}>
          Use another
        </button>
      </div>
      <label>
        {rename ? `New path for the folder of “${name}”` : `Folder “${name}” should use`}
        <span className="dir-row">
          <input value={to} onChange={(e) => setTo(e.target.value)} autoFocus spellCheck={false} autoCapitalize="off" onKeyDown={(e) => e.key === 'Escape' && onDone()} />
          {!rename && (
            <button type="button" className="ghost small" aria-expanded={browsing} onClick={() => setBrowsing(!browsing)}>
              Browse…
            </button>
          )}
        </span>
      </label>
      {!rename && browsing && <DirPicker start={to.trim() || undefined} onPick={setTo} />}
      <div className="muted move-note">
        {rename
          ? 'The folder is renamed on disk with everything in it. Shells of this project start again in it; tabs must not be working.'
          : 'Nothing on disk is touched. Tabs go to the same place inside the other folder, where there is one.'}
      </div>
      {problem && (
        <div className="msg error" role="alert">
          {problem}
        </div>
      )}
      <div className="actions">
        <button type="button" className="ghost" onClick={onDone}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={!ready || busy}>
          {busy ? 'Working…' : rename ? 'Rename' : 'Use it'}
        </button>
      </div>
    </form>
  );
}

function DirPicker({ start, onPick }: { start?: string; onPick: (path: string) => void }) {
  const [list, setList] = useState<DirListed | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const asked = useRef(0);

  const open = (path: string | undefined) => {
    asked.current = ++dirAsk;
    conn.send({ type: 'dirList', id: asked.current, path });
  };

  useEffect(() => {
    const off = conn.tap((m) => {
      if (m.type !== 'dirListed' || m.id !== asked.current) return;
      if (m.error) {
        setProblem(`${m.path}: ${m.error}`);
        // Nothing on screen yet (a mistyped start): fall back to the home folder.
        setList((cur) => {
          if (!cur) open(undefined);
          return cur;
        });
        return;
      }
      setProblem(null);
      setList(m);
      if (m.path) onPick(m.path);
    });
    open(start);
    return off;
  }, []);

  if (!list) return <div className="dir-picker muted">{problem ?? 'Loading…'}</div>;
  return (
    <div className="dir-picker">
      <div className="dir-here" title={list.path}>
        {list.path || 'Drives'}
      </div>
      {problem && (
        <div className="msg error" role="alert">
          {problem}
        </div>
      )}
      <ul>
        {list.parent !== null && (
          <li>
            <button type="button" onClick={() => open(list.parent!)}>
              ↑ Up one folder
            </button>
          </li>
        )}
        {list.folders.map((f) => (
          <li key={f.path}>
            <button type="button" onClick={() => open(f.path)} title={f.path}>
              {f.name}
            </button>
          </li>
        ))}
        {!list.folders.length && <li className="muted">No folders inside this one.</li>}
        {list.truncated && <li className="muted">Only the first part of this folder is listed.</li>}
      </ul>
    </div>
  );
}

// ---------- token screen ----------

function TokenScreen() {
  const c = useConn();
  const [token, setToken] = useState('');
  return (
    <div className="center">
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          if (token.trim()) conn.signIn(token);
        }}
      >
        <h1>lightshell</h1>
        <p>
          Enter this server's password. If no password is set, paste the access token instead: the server prints
          it when it starts, as the part after <code>#token=</code> in its link.
        </p>
        {c.signInError && (
          <div className="msg error" role="alert">
            {c.signInError}
          </div>
        )}
        <input
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          autoFocus
          aria-label="Password or access token"
          placeholder="Password or access token"
          autoComplete="current-password"
        />
        <button type="submit" className="primary" disabled={!token.trim()}>
          Sign in
        </button>
      </form>
    </div>
  );
}

// ---------- app ----------

export function App() {
  const c = useConn();
  const [sel, setSel] = useState<Selection>(loadSelection);
  const [adding, setAdding] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  /** The project whose folder is being changed. */
  const [moving, setMoving] = useState<string | null>(null);
  const [sideWidth, setSideWidth] = useStoredWidth('lightshell.sidebar.width', 230);
  /** Set when the user asks for a new tab, so it is selected once it exists. */
  const awaitingTab = useRef<{ proj: string; had: Set<string>; options?: NewTabOptions } | null>(null);
  /** The tab being dragged to a new place in the tab bar, and where it would land. */
  const [drag, setDrag] = useState<{ id: string; over?: string; after?: boolean } | null>(null);
  const [palette, setPalette] = useState(false);
  /** The project being connected to XCiteDB. */
  const [xcite, setXcite] = useState<string | null>(null);
  const made = (proj: string, connect: boolean) => {
    setSel((x) => ({ ...x, proj }));
    if (connect) setXcite(proj);
  };
  /** The checkout being published: the panel for it is open. */
  const [publishing, setPublishing] = useState<{ proj: string; dir: string } | null>(null);
  const closePublish = useCallback(() => setPublishing(null), []);
  const xciteProject = c.projects.find((p) => p.id === xcite);
  const narrow = useMedia(NARROW);
  /** On a narrow screen the project list is out of sight until asked for. */
  const [drawer, setDrawer] = useState(false);
  useEffect(() => {
    if (!narrow) setDrawer(false);
  }, [narrow]);
  useEffect(() => {
    if (!drawer) return;
    const esc = (e: globalThis.KeyboardEvent) => e.key === 'Escape' && setDrawer(false);
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [drawer]);
  // A phone's keyboard covers the bottom of the page without making it shorter: the app is given the height that is left.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const fit = () => {
      document.documentElement.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
      // Safari scrolls the page up to show the focused box; the app already fits what is seen.
      if (vv.offsetTop > 0) window.scrollTo(0, 0);
    };
    fit();
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
    return () => {
      vv.removeEventListener('resize', fit);
      vv.removeEventListener('scroll', fit);
    };
  }, []);
  useEffect(() => {
    const key = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((on) => !on);
      }
    };
    // Before the pane under it sees the key: a browser page or a full-screen program would take it.
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, []);

  useEffect(() => {
    localStorage.setItem(SEL_KEY, JSON.stringify(sel));
  }, [sel]);

  const project = c.projects.find((p) => p.id === sel.proj) ?? c.projects[0];
  const tab = project ? (project.tabs.find((t) => t.id === sel.tabs[project.id]) ?? project.tabs[0]) : undefined;
  const isClaude = tab?.type === 'claude';
  const isFiles = tab?.type === 'files';
  const isBrowser = tab?.type === 'browser';
  const state = project && tab && tab.type === 'shell' ? c.tab(project.id, tab.id) : undefined;
  const claudeState = project && tab && isClaude ? c.claudeTab(project.id, tab.id) : undefined;
  const loaded = (state ?? claudeState)?.loaded;

  useEffect(() => {
    if (project && tab && (tab.type === 'shell' || tab.type === 'claude') && !loaded && c.status === 'online') conn.openTab(project.id, tab.id, tab.type);
  }, [project?.id, tab?.id, loaded, c.status]);

  const waiting = c.unread.size;
  useEffect(() => {
    document.title = (waiting ? `(${waiting}) ` : '') + (project ? `${project.name} · lightshell` : 'lightshell');
  }, [project?.name, waiting]);

  // What is on screen counts as seen, also when coming back to the window.
  const viewKey = project && tab ? `${project.id}#${tab.id}` : '';
  useEffect(() => {
    conn.view(viewKey);
    const back = () => conn.view(viewKey);
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => {
      window.removeEventListener('focus', back);
      document.removeEventListener('visibilitychange', back);
    };
  }, [viewKey]);

  // A clicked notification shows its tab.
  useEffect(() => {
    const w = c.wanted;
    if (w) setSel((s) => ({ proj: w.proj, tabs: { ...s.tabs, [w.proj]: w.tab } }));
  }, [c.wanted]);

  useEffect(() => {
    const want = awaitingTab.current;
    const p = want && c.projects.find((x) => x.id === want.proj);
    // The new tab is the one that was not there; it need not be the last.
    const id = want && p?.tabs.find((t) => !want.had.has(t.id))?.id;
    if (!want || !p || !id) return;
    awaitingTab.current = null;
    if (want.options?.draft || want.options?.notes) addClaudeDraft(`${p.id}#${id}`, want.options.draft ?? '', want.options.images, want.options.notes);
    want.options?.then?.(`${p.id}#${id}`);
    setSel((s) => ({ proj: p.id, tabs: { ...s.tabs, [p.id]: id } }));
  }, [c.projects]);

  // A path was opened from a shell or Claude tab: show the Files tab it landed in.
  const revealed = c.revealed;
  useEffect(() => {
    // A window that a command opened does not take anyone away from another tab.
    if (revealed?.from && (project?.id !== revealed.proj || tab?.id !== revealed.from)) return;
    if (revealed) setSel((s) => ({ proj: revealed.proj, tabs: { ...s.tabs, [revealed.proj]: revealed.tab } }));
  }, [revealed]);

  // The tab that is shown is in sight in the tab bar, which scrolls when there are many or the screen is narrow.
  useEffect(() => {
    document.querySelector('.tabs-open .tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab?.id, narrow]);

  // What is in the project's checkouts and branches, kept current while it is on screen.
  const front = project?.id;
  useEffect(() => {
    if (!front) return;
    const look = (now = false) => void (document.hidden || conn.lookAtCheckouts(front, now));
    look(true);
    const timer = window.setInterval(look, 6000);
    const off = conn.tap((m) => {
      if ((m.type === 'gitDone' || m.type === 'worktrees') && m.proj === front) look(true);
    });
    const focus = () => look();
    window.addEventListener('focus', focus);
    return () => {
      clearInterval(timer);
      off();
      window.removeEventListener('focus', focus);
    };
  }, [front, c.status]);

  if (c.status === 'needToken') return <TokenScreen />;

  const pickTab = (proj: string, id: string) => setSel((s) => ({ proj, tabs: { ...s.tabs, [proj]: id } }));
  const restore = (proj: string) => {
    conn.send({ type: 'archiveProject', proj, on: false });
    setSel((s) => ({ ...s, proj }));
    setDrawer(false);
  };
  const home = c.info?.home;
  const windows = c.info?.platform === 'win32';
  const trees = project ? c.worktreesOf(project.id)?.list : undefined;
  const projectId = project?.id;
  const newTab = (kind: TabType, cwd?: string, options?: NewTabOptions) => {
    if (!projectId) return;
    awaitingTab.current = { proj: projectId, had: new Set(project?.tabs.map((t) => t.id)), options };
    conn.send({ type: 'createTab', proj: projectId, kind, cwd, title: options?.title, agent: options?.agent });
  };
  const kinds = tabKinds(c.info?.agents, c.info?.platform);
  /**
   * Runs a command where it can be watched: in the shell tab kept for this, named "run", or
   * a new one while something is still running in that.
   */
  const runInShell = (cwd: string, text: string) => {
    if (!project) return;
    const proj = project.id;
    const free = project.tabs.find((t) => t.type === 'shell' && t.title === 'run' && !t.busy);
    if (!free) return newTab('shell', cwd, { title: 'run', then: (key) => conn.send({ type: 'run', proj, tab: key.slice(key.indexOf('#') + 1), text, screen: screenSize() }) });
    // Written for the server's shell, which on Windows may be Git Bash as well as PowerShell.
    const go = free.cwd === cwd ? '' : c.info?.shellKind === 'powershell' ? `cd '${cwd.replace(/'/g, "''")}'; ` : `cd '${cwd.replace(/'/g, `'\\''`)}' && `;
    conn.send({ type: 'run', proj, tab: free.id, text: go + text, screen: screenSize() });
    pickTab(proj, free.id);
  };
  /** The checkout a folder is in: a worktree's folder, or the project's for the main one. */
  const checkoutOf = (path: string | undefined): string => treeOf(path, trees, windows)?.path ?? project?.root ?? '';
  /** Shows the Changes tab of a checkout (the project's own without one), making it when there is none. */
  const openChanges = (cwd?: string, w?: ChangesWant) => {
    if (!project) return;
    const at = checkoutOf(cwd);
    const all = project.tabs.filter((t) => t.type === 'changes');
    const have = all.find((t) => checkoutOf(t.cwd) === at) ?? all[0];
    if (!have) return newTab('changes', at === project.root ? undefined : at, { then: w ? (key) => want(`${key}@${at}`, w) : undefined });
    // One that shows another checkout is turned to this one.
    const there = checkoutOf(have.cwd) === at;
    if (!there) conn.send({ type: 'changesDir', proj: project.id, tab: have.id, path: treeOf(cwd, trees, windows)?.path ?? trees?.find((x) => x.main)?.path ?? project.root });
    if (w) want(`${project.id}#${have.id}@${there ? have.cwd : at}`, w);
    pickTab(project.id, have.id);
  };
  const openIssues = (w: IssuesWant) => {
    if (!project) return;
    const have = project.tabs.find((t) => t.type === 'issues');
    if (have) {
      want(`${project.id}#${have.id}`, w);
      pickTab(project.id, have.id);
    } else newTab('issues', undefined, { then: (key) => want(key, w) });
  };
  const claudeTabs = (cwd: string | undefined): TabView[] => {
    const at = checkoutOf(cwd);
    return project ? project.tabs.filter((t) => t.type === 'claude' && checkoutOf(t.tree ?? t.cwd) === at) : [];
  };
  /** The project's folder in the checkout of the tab on screen. */
  const here = checkoutOf(tab?.tree ?? tab?.cwd) || project?.root || '';
  hub.checkout = () => here || undefined;
  hub.openBackend = (w, cwd) => {
    if (!project) return;
    const at = checkoutOf(cwd ?? here);
    const have = project.tabs.find((t) => t.type === 'backend');
    if (!have) return newTab('backend', at === project.root ? undefined : at, { title: 'backend', then: w ? (key) => want(key, w) : undefined });
    if (checkoutOf(have.cwd) !== at) conn.send({ type: 'changesDir', proj: project.id, tab: have.id, path: treeOf(at, trees, windows)?.path ?? trees?.find((x) => x.main)?.path ?? project.root });
    if (w) want(`${project.id}#${have.id}`, w);
    pickTab(project.id, have.id);
  };
  hub.showAs = (person) => {
    if (!project) return;
    const show = (key: string) => {
      const id = key.slice(key.indexOf('#') + 1);
      void conn.backend(project.id, here, { q: 'person', tab: id, person }).then((r) => !r.ok && conn.fail(r.error ?? 'It could not be shown.'));
    };
    const have = project.tabs.find((t) => t.type === 'browser');
    if (!have) return newTab('browser', undefined, { then: show });
    show(`${project.id}#${have.id}`);
    pickTab(project.id, have.id);
  };
  hub.publish = () => project && setPublishing({ proj: project.id, dir: here });
  hub.newTab = newTab;
  hub.openChanges = openChanges;
  hub.openIssues = openIssues;
  hub.openWork = (w) => {
    if (!project) return;
    const have = project.tabs.find((t) => t.type === 'work');
    if (have) {
      want(`${project.id}#${have.id}`, w);
      pickTab(project.id, have.id);
    } else newTab('work', undefined, { then: (key) => want(key, w) });
  };
  hub.showTab = (id) => project && pickTab(project.id, id);
  hub.claudeTabs = claudeTabs;
  hub.workingClaude = (cwd) => claudeTabs(cwd).find((t) => t.busy);
  hub.agentName = (t) => (project ? c.agentOf(project.id, t.id).name : 'Claude');
  hub.askClaude = (text, o) => {
    if (!project) return;
    const there = claudeTabs(o.cwd);
    // The one that is free to listen, and of those the one used last.
    const t = there.findLast((x) => !x.busy) ?? there[there.length - 1];
    if (!t) return newTab('claude', o.cwd, { title: o.title, draft: text, images: o.images, notes: o.notes });
    // Pictures go along only to an agent that takes them.
    addClaudeDraft(`${project.id}#${t.id}`, text, c.agentOf(project.id, t.id).images ? o.images : undefined, o.notes);
    pickTab(project.id, t.id);
  };

  // Tabs are shown by checkout: the project's own first, then each worktree's together.
  const groups: { tree?: ReturnType<typeof treeOf>; tabs: TabView[] }[] = [];
  for (const t of project?.tabs ?? []) {
    // (A Changes or Backend tab goes from checkout to checkout; it says itself which one it shows.)
    const tree = t.type === 'changes' || t.type === 'backend' ? undefined : treeOf(t.tree ?? t.cwd, trees, windows);
    const g = groups.find((x) => x.tree?.path === tree?.path);
    if (g) g.tabs.push(t);
    else if (tree) groups.push({ tree, tabs: [t] });
    else groups.unshift({ tabs: [t] });
  }
  const shownTabs = groups.flatMap((g) => g.tabs);
  const dropTab = () => {
    if (!project || !drag?.over || drag.over === drag.id) return;
    const order = shownTabs.map((t) => t.id).filter((id) => id !== drag.id);
    order.splice(order.indexOf(drag.over) + (drag.after ? 1 : 0), 0, drag.id);
    if (order.some((id, i) => id !== project.tabs[i].id)) conn.orderTabs(project.id, order);
  };

  /** The worktree the tab on screen works in, when that is not the project's folder. */
  const elsewhere = tab && tab.type !== 'work' && tab.type !== 'issues' ? treeOf(tab.tree ?? tab.cwd, trees, windows) : undefined;
  const overview = project && c.overview.get(project.id);
  const elsewhereState = elsewhere && overview?.checkouts.find((w) => w.path === elsewhere.path);
  const mainTree = trees?.find((w) => w.main);

  /** What stands at the right of the tab bar; on a narrow screen, in the row above it. */
  const tools = project && (
    <>
      <button className="ghost new-tab" title="Go to a tab, file, branch or issue (Ctrl+K)" aria-label="Go to a tab, file, branch or issue" onClick={() => setPalette(true)}>
        ⌕
      </button>
      {elsewhere ? (
        // The tab on screen works in another checkout than the project's folder: that one's state is what is shown.
        <button
          className="ghost git-chip"
          title={`${elsewhere.path}\nThis tab works in this worktree, on ${elsewhere.branch ? `the branch ${elsewhere.branch}` : `commit ${elsewhere.head ?? ''}`}${mainTree?.branch ? `; the project's folder is on ${mainTree.branch}` : ''}.\nClick to open the Changes tab on it`}
          onClick={() => openChanges(elsewhere.path)}
        >
          ⑂ <span className="branch">{branchOf(elsewhere)}</span>
          {elsewhereState && <Standing w={elsewhereState} main={overview?.defaultBranch} brief />}
          <span className="muted">in {folderOf(elsewhere.path)}</span>
        </button>
      ) : (
        <GitChip key={`chip-${project.id}`} proj={project.id} onOpen={() => openChanges(project.root)} />
      )}
      <BackendChip key={`env-${project.id}-${here}`} proj={project.id} dir={here} publishing={publishing?.proj === project.id} onPublish={() => setPublishing(publishing?.proj === project.id ? null : { proj: project.id, dir: here })} />
      <Worktrees key={project.id} project={project} windows={windows} short={(p) => shortPath(p, home)} onNewTab={newTab} />
    </>
  );
  const unreadElsewhere = c.projects.some((p) => p.id !== project?.id && p.tabs.some((t) => c.unread.has(`${p.id}#${t.id}`)));

  return (
    <div className={`app${narrow ? ' narrow' : ''}${drawer ? ' drawer' : ''}`}>
      {narrow && drawer && <div className="scrim" onClick={() => setDrawer(false)} />}
      <aside className="sidebar" style={narrow ? undefined : { width: sideWidth }} aria-hidden={narrow && !drawer ? true : undefined}>
        <div className="brand">
          lightshell
          <ServerButton />
        </div>
        <ServerBox />
        <nav>
          {c.projects.map((p) => (
            <div
              key={p.id}
              className={`project${p.id === project?.id ? ' active' : ''}`}
              onClick={() => {
                setSel((s) => ({ ...s, proj: p.id }));
                setDrawer(false);
              }}
            >
              <div className="line">
                <Editable
                  className="name"
                  value={p.name}
                  onSave={(name) => conn.send({ type: 'renameProject', proj: p.id, name })}
                />
                <RepoMark st={c.repo.get(p.id)} failing={((ci) => (ci?.state === 'failing' ? ci.runs.map((r) => r.workflow).join(', ') : undefined))(c.ciOf(p.id))} />
                {p.tabs.some((t) => t.busy) && <span className="spinner" title="A command is running" />}
                {p.tabs.some((t) => c.unread.has(`${p.id}#${t.id}`)) && <span className="unread-dot" title="Something finished or is waiting for you" />}
                <button
                  className="x"
                  title="Rename or change the project's folder"
                  aria-label={`Change the folder of project ${p.name}`}
                  aria-expanded={moving === p.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    setMoving(moving === p.id ? null : p.id);
                  }}
                >
                  ✎
                </button>
                <button
                  className="x"
                  title="Archive project: put it away with its tabs, to restore later"
                  aria-label={`Archive project ${p.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const ask = archiveQuestion(p);
                    if (!ask || confirm(ask)) conn.send({ type: 'archiveProject', proj: p.id, on: true });
                  }}
                >
                  ⤓
                </button>
                <button
                  className="x"
                  title="Delete project"
                  aria-label={`Delete project ${p.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (confirm(`Delete project “${p.name}” with all its tabs and history? Files on disk are not touched.`)) {
                      conn.send({ type: 'deleteProject', proj: p.id });
                    }
                  }}
                >
                  ×
                </button>
              </div>
              <div className="sub" title={p.root}>
                {shortPath(p.root, home)}
              </div>
              {moving === p.id && <MoveForm key={p.root} proj={p.id} name={p.name} root={p.root} onDone={() => setMoving(null)} />}
            </div>
          ))}
        </nav>
        {adding ? (
          <ProjectForm home={home} windows={windows} onDone={() => setAdding(false)} onMade={made} autoFocus />
        ) : (
          <button className="ghost add" onClick={() => setAdding(true)}>
            + New project
          </button>
        )}
        {c.archived.length > 0 && (
          <>
            <button className="ghost add" aria-expanded={showArchived} onClick={() => setShowArchived(!showArchived)}>
              {showArchived ? '▾' : '▸'} Archived ({c.archived.length})
            </button>
            {showArchived && <ArchivedList home={home} onRestore={restore} />}
          </>
        )}
        {c.info && c.lan && <NetworkBox networks={c.lan.networks} port={c.lan.port} hasPassword={c.info.hasPassword} />}
        {c.info && <PasswordBox has={c.info.hasPassword} result={c.passwordResult} />}
        {c.canNotify && (
          <label className="notify" title="Show a desktop notification when Claude finishes or needs an answer, or a long command ends, while you are looking elsewhere">
            <input type="checkbox" checked={c.notifyOn} onChange={(e) => void conn.setNotify(e.target.checked)} />
            Notify me
          </label>
        )}
        {c.info && (
          <div className="foot" title={c.info.shell}>
            {c.info.platform} ·{' '}
            <button className="link" title="Restart or update lightshell" onClick={() => conn.showUpdate(!c.updateOpen)}>
              v{c.info.version}
            </button>{' '}
            ·{' '}
            <a href="https://github.com/xcite-db" target="_blank" rel="noreferrer" title="lightshell is made by XCiteDB">
              by XCiteDB
            </a>
          </div>
        )}
      </aside>
      {!narrow && <Splitter
        width={sideWidth}
        onChange={setSideWidth}
        min={150}
        keepRight={420}
        initial={230}
        label="Resize the project list"
      />}

      <main>
        {narrow && (
          <div className="topbar">
            <button className="ghost menu-btn" aria-label="Projects and settings" aria-expanded={drawer} onClick={() => setDrawer(true)}>
              ☰{unreadElsewhere && <span className="unread-dot" title="Something in another project finished or is waiting for you" />}
            </button>
            <span className="topbar-name">{project?.name ?? 'lightshell'}</span>
            <span className={`dot ${c.status}`} title={c.status} />
            <span className="grow" />
            {tools}
          </div>
        )}
        {c.status === 'offline' && <div className="banner">Connection lost. Reconnecting…</div>}
        {c.error && (
          <div className="banner error" role="alert">
            {c.error}
            <button className="x" aria-label="Dismiss" onClick={() => conn.clearError()}>
              ×
            </button>
          </div>
        )}
        <CutOff onShow={pickTab} />
        {!project ? (
          <div className="center">
            {c.status === 'connecting' ? (
              <div className="hint">Connecting…</div>
            ) : (
              <div className="card">
                {c.archived.length > 0 && (
                  <>
                    <h1>All projects are archived</h1>
                    <ArchivedList home={home} onRestore={restore} />
                  </>
                )}
                <h1>{c.archived.length ? 'Or create a new one' : 'Create your first project'}</h1>
                <p>A project is a directory on the server with its own set of tabs. Tabs and their history are kept until you delete them.</p>
                <ProjectForm home={home} windows={windows} onMade={made} autoFocus />
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="tabs">
              <div className="tabs-open" role="tablist">
              {groups.map((g) => (
                <div key={g.tree?.path ?? ''} className={`tab-group${g.tree ? ' tree' : ''}`} role="presentation">
                {g.tree && (
                  <span className="tab-group-name" title={`Tabs in the worktree ${g.tree.path}`}>
                    ⑂ {treeName(g.tree)}
                  </span>
                )}
                {g.tabs.map((t) => {
                return (
                <div
                  key={t.id}
                  role="tab"
                  aria-selected={t.id === tab?.id}
                  className={`tab${t.id === tab?.id ? ' active' : ''}${c.unread.has(`${project.id}#${t.id}`) ? ' unread' : ''}${
                    drag?.id === t.id ? ' dragging' : drag?.over === t.id ? (drag.after ? ' drop-after' : ' drop-before') : ''
                  }`}
                  onClick={() => pickTab(project.id, t.id)}
                  draggable
                  onDragStart={(e) => {
                    // Dragging inside the rename box selects text.
                    if ((e.target as HTMLElement).tagName === 'INPUT') return e.preventDefault();
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', t.title);
                    setDrag({ id: t.id });
                  }}
                  onDragOver={(e) => {
                    if (!drag) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    const r = e.currentTarget.getBoundingClientRect();
                    const after = e.clientX > r.left + r.width / 2;
                    if (drag.over !== t.id || drag.after !== after) setDrag({ id: drag.id, over: t.id, after });
                  }}
                  onDrop={(e) => {
                    if (!drag) return;
                    e.preventDefault();
                    dropTab();
                    setDrag(null);
                  }}
                  onDragEnd={() => setDrag(null)}
                >
                  {t.busy ? (
                    <span className="spinner" />
                  ) : (
                    <span className="kind" aria-hidden="true">
                      {tabGlyph(t.type, t.type === 'claude' ? c.agentOf(project.id, t.id) : undefined)}
                    </span>
                  )}
                  <Editable
                    value={t.title}
                    onSave={(title) => conn.send({ type: 'renameTab', proj: project.id, tab: t.id, title })}
                  />
                  {(t.type === 'changes' || t.type === 'backend') && treeOf(t.cwd, trees, windows) ? <span className="tree-badge">{treeName(treeOf(t.cwd, trees, windows)!)}</span> : null}
                  {t.bg ? (
                    <span className="bg-badge" title={`${t.bg} background ${t.bg === 1 ? 'task is' : 'tasks are'} running`}>
                      {t.bg}
                    </span>
                  ) : null}
                  <button
                    className="x"
                    title="Close tab"
                    aria-label={`Close tab ${t.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const ask = closeQuestion(project, t);
                      if (!ask || confirm(ask)) {
                        conn.send({ type: 'closeTab', proj: project.id, tab: t.id });
                      }
                    }}
                  >
                    ×
                  </button>
                </div>
                );
              })}
                </div>
              ))}
              </div>
              <NewTabMenu key={`new-${project.id}`} kinds={kinds} onNewTab={(kind, agent) => newTab(kind, undefined, { agent })} />
              {!narrow && <div className="tabs-new">{tools}</div>}
            </div>
            <LinksContext.Provider value={linksFor(project.id, tab?.id, tab?.type)}>
            {tab && tab.type === 'changes' ? (
              <ChangesTab key={tab.id} project={project} tab={tab} onNewTab={newTab} />
            ) : tab && tab.type === 'backend' ? (
              <BackendPane key={tab.id + tab.cwd} proj={project.id} tab={tab} onConnect={() => setXcite(project.id)} />
            ) : tab && tab.type === 'issues' ? (
              <IssuesPane key={tab.id} proj={project.id} tab={tab} onNewTab={newTab} />
            ) : tab && isBrowser ? (
              <BrowserPane key={tab.id} proj={project.id} tab={tab} />
            ) : tab && isFiles ? (
              <FilesPane key={tab.id} proj={project.id} tab={tab} root={project.root} onRun={runInShell} />
            ) : tab && tab.type === 'work' ? (
              <WorkPane key={tab.id} proj={project.id} tab={tab} tabs={project.tabs} onNewTab={newTab} />
            ) : tab && tab.type === 'display' ? (
              <DisplayPane key={tab.id} proj={project.id} tab={tab} root={project.root} onRun={runInShell} />
            ) : tab && claudeState ? (
              <ClaudePane key={tab.id} proj={project.id} tab={tab} state={claudeState} />
            ) : tab && state ? (
              <Terminal key={tab.id} proj={project.id} tab={tab} state={state} home={home} tick={c.getVersion()} />
            ) : (
              <div className="center">
                <div className="hint empty-new">
                  <div>This project has no tabs. Open one:</div>
                  <div className="empty-kinds">
                    {kinds.map((k) => (
                      <button key={k.kind + (k.agent ?? '')} className="ghost bordered" title={k.about} onClick={() => newTab(k.kind, undefined, { agent: k.agent })}>
                        <span className="new-glyph" aria-hidden="true">
                          {k.glyph}
                        </span>{' '}
                        {k.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
            </LinksContext.Provider>
            {publishing?.proj === project.id && <PublishPanel key={publishing.dir} proj={project.id} dir={publishing.dir} name={project.name} onClose={closePublish} />}
          </>
        )}
      </main>
      {palette && <Palette projects={c.projects} project={project} newTabs={kinds} onPickTab={pickTab} onXcite={setXcite} onClose={() => setPalette(false)} />}
      {xciteProject && <XciteBox key={xciteProject.id} proj={xciteProject.id} name={xciteProject.name} root={xciteProject.root} onClose={() => setXcite(null)} />}
    </div>
  );
}
