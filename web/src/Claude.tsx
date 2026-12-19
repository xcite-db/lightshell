import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { ClaudeEvent, ClaudeMode, ClaudeTask, ProjectView } from '../../server/src/protocol.ts';
import { conn, useConn, type ClaudeTabState } from './conn.ts';
import { Markdown } from './markdown.tsx';
import { PathContext } from './paths.tsx';

type TabView = ProjectView['tabs'][number];
type ToolEvent = Extract<ClaudeEvent, { k: 'tool' }>;

const MODES: { value: ClaudeMode; label: string; hint: string }[] = [
  { value: 'default', label: 'Ask first', hint: 'Claude asks before it edits files or runs commands' },
  { value: 'acceptEdits', label: 'Accept edits', hint: 'File edits are applied without asking; commands still ask' },
  { value: 'plan', label: 'Plan only', hint: 'Claude investigates and proposes a plan without changing anything' },
  { value: 'auto', label: 'Auto', hint: 'A safety check approves routine actions by itself; Claude asks only when the check cannot decide' },
];

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A tool call the user asked to be shown; `done` once the view has moved to it. */
interface Reveal {
  id: string;
  done: boolean;
}
const RevealContext = createContext<Reveal | null>(null);

// ---------- image attachments ----------

interface Attachment {
  mime: string;
  /** base64 */
  data: string;
  /** Object URL for the preview. */
  url: string;
  name: string;
}

const SENDABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_IMAGES = 8;
/** Larger files, and other formats, are redrawn as a JPEG no bigger than MAX_SIDE. */
const MAX_DIRECT_BYTES = 3_500_000;
const MAX_SIDE = 2000;

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

async function prepareImage(file: File): Promise<Attachment> {
  let blob: Blob = file;
  if (!SENDABLE.has(file.type) || file.size > MAX_DIRECT_BYTES) {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('this browser cannot convert the image');
    ctx.fillStyle = '#fff'; // JPEG has no transparency
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('could not convert the image'))), 'image/jpeg', 0.9),
    );
  }
  return { mime: blob.type, data: await toBase64(blob), url: URL.createObjectURL(blob), name: file.name };
}

/** One image of a stored message; its data is fetched from the server the first time it is shown. */
function Thumb({ proj, tab, seq, n }: { proj: string; tab: string; seq: number; n: number }) {
  const url = useConn().image(proj, tab, seq, n);
  if (url === null) return <span className="thumb missing">image unavailable</span>;
  if (!url) return <span className="thumb loading" aria-label="Loading image" />;
  return (
    <a href={url} target="_blank" rel="noreferrer" title="Open full size">
      <img className="thumb" src={url} alt={`Attached image ${n + 1}`} />
    </a>
  );
}

// ---------- questions Claude asks ----------

interface Question {
  question: string;
  header: string;
  multi: boolean;
  options: { label: string; description: string }[];
}

function questionsOf(e: ToolEvent): Question[] {
  const raw = (e.input as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((q) => q && typeof q.question === 'string')
    .map((q) => ({
      question: q.question as string,
      header: str(q.header),
      multi: !!q.multiSelect,
      options: (Array.isArray(q.options) ? q.options : [])
        .filter((o: unknown) => o && typeof (o as { label?: unknown }).label === 'string')
        .map((o: { label: string; description?: unknown }) => ({ label: o.label, description: str(o.description) })),
    }));
}

const Questions = memo(function Questions({ e, proj, tab }: { e: ToolEvent; proj: string; tab: string }) {
  const qs = questionsOf(e);
  const asking = e.perm === 'pending';
  const [picked, setPicked] = useState<Record<number, string[]>>({});
  const [other, setOther] = useState<Record<number, string>>({});

  const answerOf = (i: number) => [...(picked[i] ?? []), ...(other[i]?.trim() ? [other[i].trim()] : [])].join(', ');
  const ready = qs.length > 0 && qs.every((_, i) => answerOf(i));

  const toggle = (i: number, label: string, multi: boolean) => {
    setPicked((p) => {
      const cur = p[i] ?? [];
      return { ...p, [i]: multi ? (cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]) : [label] };
    });
    if (!multi) setOther((o) => ({ ...o, [i]: '' }));
  };
  const typeOther = (i: number, v: string, multi: boolean) => {
    setOther((o) => ({ ...o, [i]: v }));
    if (!multi && v.trim()) setPicked((p) => ({ ...p, [i]: [] }));
  };
  const submit = () => {
    const answers: Record<string, string> = {};
    qs.forEach((q, i) => (answers[q.question] = answerOf(i)));
    conn.send({ type: 'claudeAnswer', proj, tab, id: e.id, answers });
  };
  const skip = () => conn.send({ type: 'claudePermission', proj, tab, id: e.id, decision: 'deny' });

  return (
    <div className={`tool questions${asking ? ' asking' : ''}${e.parent ? ' nested' : ''}`}>
      <div className="q-title">{asking ? 'Claude needs your answer' : 'Claude asked'}</div>
      {qs.map((q, i) => (
        <fieldset key={i} className="q">
          <legend>
            {q.header && <span className="badge">{q.header}</span>}
            {q.question}
          </legend>
          {asking ? (
            <>
              {q.multi && <div className="q-note">Choose any that apply.</div>}
              {q.options.map((o) => (
                <label key={o.label} className="q-opt">
                  <input
                    type={q.multi ? 'checkbox' : 'radio'}
                    name={`${e.id}-${i}`}
                    checked={(picked[i] ?? []).includes(o.label)}
                    onChange={() => toggle(i, o.label, q.multi)}
                  />
                  <span>
                    <span className="q-label">{o.label}</span>
                    {o.description && <span className="q-desc">{o.description}</span>}
                  </span>
                </label>
              ))}
              <input
                className="q-other"
                type="text"
                value={other[i] ?? ''}
                placeholder={q.multi ? 'Something else (optional)' : 'Or type your own answer'}
                aria-label={`Your own answer to: ${q.question}`}
                onChange={(ev) => typeOther(i, ev.target.value, q.multi)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter' && ready) submit();
                }}
              />
            </>
          ) : (
            <div className="q-answer">
              {e.answers?.[q.question] ||
                (e.perm === 'deny' ? 'Skipped' : e.perm === 'expired' ? 'Not answered' : 'No answer recorded')}
            </div>
          )}
        </fieldset>
      ))}
      {asking && (
        <div className="ask" role="group" aria-label="Answer needed">
          <span className="ask-text">{ready ? '' : 'Answer each question to continue.'}</span>
          <button className="primary" disabled={!ready} onClick={submit}>
            Send answers
          </button>
          <button className="ghost bordered" onClick={skip} title="Tell Claude you would rather not answer">
            Skip
          </button>
        </div>
      )}
    </div>
  );
});

/** The one line that best says what a tool call does. */
function summary(e: ToolEvent): string {
  const i = (e.input ?? {}) as Record<string, unknown>;
  return (
    str(i.command) ||
    str(i.file_path) ||
    str(i.notebook_path) ||
    str(i.pattern) ||
    str(i.url) ||
    str(i.query) ||
    str(i.description) ||
    str(i.prompt).slice(0, 120) ||
    ''
  );
}

function ToolInput({ e }: { e: ToolEvent }) {
  const i = (e.input ?? {}) as Record<string, unknown>;
  if (e.name === 'Edit' && typeof i.old_string === 'string' && typeof i.new_string === 'string') {
    return (
      <div className="diff">
        <pre className="del">{i.old_string}</pre>
        <pre className="add">{i.new_string}</pre>
      </div>
    );
  }
  if (e.name === 'Write' && typeof i.content === 'string') return <pre className="add">{i.content}</pre>;
  if (e.name === 'Bash' && typeof i.command === 'string') return <pre>{i.command}</pre>;
  return <pre>{JSON.stringify(e.input, null, 2)}</pre>;
}

const Tool = memo(function Tool({ e, proj, tab }: { e: ToolEvent; proj: string; tab: string }) {
  const asking = e.perm === 'pending';
  const [open, setOpen] = useState(false);
  const shown = open || asking;
  const openPath = useContext(PathContext);
  const reveal = useContext(RevealContext);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!reveal || reveal.done || reveal.id !== e.id) return;
    reveal.done = true;
    box.current?.scrollIntoView({ block: 'center' });
    box.current?.classList.add('flash');
    const timer = window.setTimeout(() => box.current?.classList.remove('flash'), 1600);
    return () => clearTimeout(timer);
  }, [reveal, e.id]);
  const i = (e.input ?? {}) as Record<string, unknown>;
  const filePath = str(i.file_path) || str(i.notebook_path);
  const decide = (decision: 'allow' | 'always' | 'deny') =>
    conn.send({ type: 'claudePermission', proj, tab, id: e.id, decision });
  const state = asking
    ? 'asking'
    : e.perm === 'deny' || e.perm === 'expired'
      ? 'refused'
      : e.isError
        ? 'failed'
        : e.result === undefined
          ? 'running'
          : 'done';
  return (
    <div ref={box} className={`tool ${state}${e.parent ? ' nested' : ''}`}>
      <div className="tool-row">
      <button className="tool-head" onClick={() => setOpen(!open)} aria-expanded={shown}>
        <span className="caret" aria-hidden="true">
          {shown ? '▾' : '▸'}
        </span>
        <span className="tool-name">{toolLabel(e.name)}</span>
        <span className="tool-sum">{summary(e)}</span>
        {state === 'running' && <span className="spinner" />}
        {state === 'failed' && <span className="badge bad">failed</span>}
        {e.perm === 'deny' && <span className="badge warn">denied</span>}
        {e.perm === 'expired' && <span className="badge warn">not answered</span>}
      </button>
      {filePath && openPath && (
        <button className="link tool-open" onClick={() => openPath(filePath)} title={`Open ${filePath} in Files`}>
          Open file
        </button>
      )}
      </div>
      {shown && (
        <div className="tool-body">
          <ToolInput e={e} />
          {e.result !== undefined && e.result !== '' && (
            <pre className={`tool-result${e.isError ? ' err' : ''}`}>{e.result}</pre>
          )}
        </div>
      )}
      {asking && (
        <div className="ask" role="group" aria-label="Approval needed">
          <span className="ask-text">{e.permTitle || `Claude wants to use ${toolLabel(e.name)}`}</span>
          <button className="primary" onClick={() => decide('allow')}>
            Allow
          </button>
          {e.permAlways && (
            <button className="ghost bordered" onClick={() => decide('always')} title="Allow, and stop asking for calls like this one">
              Always allow
            </button>
          )}
          <button className="ghost bordered" onClick={() => decide('deny')}>
            Deny
          </button>
        </div>
      )}
    </div>
  );
});

function seconds(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} m ${Math.round((ms % 60_000) / 1000)} s`;
}

const Entry = memo(function Entry({ e, proj, tab }: { e: ClaudeEvent; proj: string; tab: string }) {
  switch (e.k) {
    case 'user':
      return (
        <div className="msg user">
          <div className="who">You</div>
          {e.text && <div className="plain">{e.text}</div>}
          {e.images && (
            <div className="thumbs">
              {e.images.map((_, n) => (
                <Thumb key={n} proj={proj} tab={tab} seq={e.seq} n={n} />
              ))}
            </div>
          )}
        </div>
      );
    case 'text':
      return (
        <div className={`msg assistant${e.parent ? ' nested' : ''}`}>
          <Markdown text={e.text} />
        </div>
      );
    case 'thinking':
      return (
        <details className={`thinking${e.parent ? ' nested' : ''}`}>
          <summary>Thinking</summary>
          <div className="plain">{e.text}</div>
        </details>
      );
    case 'tool':
      if (e.name === QUESTION_TOOL) return <Questions e={e} proj={proj} tab={tab} />;
      return <Tool e={e} proj={proj} tab={tab} />;
    case 'result':
      return (
        <div className={`turn-end${e.ok ? '' : ' bad'}`} title={`Notional API cost $${e.cost.toFixed(4)}`}>
          {e.ok ? 'Done' : e.subtype === 'success' ? 'Stopped with an error' : e.subtype.replaceAll('_', ' ')}
          {' · '}
          {seconds(e.ms)}
          {e.errors?.length ? ` · ${e.errors.join('; ')}` : ''}
        </div>
      );
    case 'note':
      return <div className="turn-end note">{e.text}</div>;
    case 'error':
      return (
        <div className="msg error" role="alert">
          {e.text}
        </div>
      );
  }
});

// ---------- runs of tool calls ----------

const QUESTION_TOOL = 'AskUserQuestion';

/** Work between two messages: tool calls, the thinking around them, and what subagents say. */
const isWork = (e: ClaudeEvent): boolean =>
  (e.k === 'tool' && e.name !== QUESTION_TOOL) || e.k === 'thinking' || (e.k === 'text' && !!e.parent);

type Item = { one: ClaudeEvent } | { run: ClaudeEvent[] };

/** Folds each run of two or more tool calls into one item, which is shown as a single line until opened. */
function fold(events: ClaudeEvent[]): Item[] {
  const out: Item[] = [];
  let run: ClaudeEvent[] = [];
  const flush = () => {
    if (run.filter((e) => e.k === 'tool').length >= 2) out.push({ run });
    else for (const e of run) out.push({ one: e });
    run = [];
  };
  for (const e of events) {
    if (isWork(e)) run.push(e);
    else {
      flush();
      out.push({ one: e });
    }
  }
  flush();
  return out;
}

/** Runs the user opened, by tab and first entry, so they stay open when the tab is left and shown again. */
const openRuns = new Set<string>();

const Run = memo(
  function Run({ events, proj, tab }: { events: ClaudeEvent[]; proj: string; tab: string }) {
    const id = `${proj}#${tab}#${events[0].seq}`;
    const [open, setOpen] = useState(() => openRuns.has(id));
    const tools = events.filter((e): e is ToolEvent => e.k === 'tool');
    const asking = tools.some((e) => e.perm === 'pending');
    const running = tools.some((e) => e.result === undefined && (!e.perm || e.perm === 'allow' || e.perm === 'always'));
    const failed = tools.filter((e) => e.isError).length;
    const refused = tools.filter((e) => e.perm === 'deny' || e.perm === 'expired').length;
    const shown = open || asking;
    const toggle = (next: boolean) => {
      setOpen(next);
      if (next) openRuns.add(id);
      else openRuns.delete(id);
    };

    // A call that was asked for by name is inside this run: open up so it can be shown.
    const reveal = useContext(RevealContext);
    useEffect(() => {
      if (reveal && !reveal.done && tools.some((e) => e.id === reveal.id)) toggle(true);
    }, [reveal]);

    const names: string[] = [];
    const counts = new Map<string, number>();
    for (const e of tools) {
      const n = toolLabel(e.name);
      if (!counts.has(n)) names.push(n);
      counts.set(n, (counts.get(n) ?? 0) + 1);
    }
    const last = tools[tools.length - 1];
    return (
      <div className={`run${shown ? ' open' : ''}${asking ? ' asking' : ''}`}>
        <button className="run-head" onClick={() => toggle(!open)} aria-expanded={shown} title={shown ? 'Hide these tool calls' : 'Show these tool calls'}>
          <span className="caret" aria-hidden="true">
            {shown ? '▾' : '▸'}
          </span>
          <span className="tool-name">{tools.length} tool calls</span>
          <span className="tool-sum">
            {running && !shown
              ? `${toolLabel(last.name)} ${summary(last)}`
              : names.map((n) => (counts.get(n)! > 1 ? `${n} ×${counts.get(n)}` : n)).join(', ')}
          </span>
          {running && <span className="spinner" />}
          {failed > 0 && <span className="badge bad">{failed} failed</span>}
          {refused > 0 && <span className="badge warn">{refused} not run</span>}
        </button>
        {shown && (
          <div className="run-body">
            {events.map((e) => (
              <Entry key={e.seq} e={e} proj={proj} tab={tab} />
            ))}
          </div>
        )}
      </div>
    );
  },
  (a, b) => a.proj === b.proj && a.tab === b.tab && a.events.length === b.events.length && a.events.every((e, i) => e === b.events[i]),
);

// ---------- subagents and background commands ----------

function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} m ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} m`;
}

const tokens = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k tokens` : `${n} tokens`);

/** Tasks the user cleared from the list, by tab. */
const clearedTasks = new Map<string, Set<string>>();

function Tasks({ tasks, proj, tab, onShow }: { tasks: ClaudeTask[]; proj: string; tab: string; onShow: (toolId: string) => void }) {
  const tabKey = `${proj}#${tab}`;
  const [open, setOpen] = useState(true);
  const [, repaint] = useState(0);
  const cleared = clearedTasks.get(tabKey);
  const list = tasks.filter((t) => !cleared?.has(t.id));
  const running = list.filter((t) => t.status === 'running');
  const background = running.filter((t) => t.background).length;
  const waitedFor = running.length - background;
  const finished = list.length - running.length;

  // Running times move on by themselves.
  useEffect(() => {
    if (!running.length || !open) return;
    const timer = window.setInterval(() => repaint((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [running.length > 0, open]);

  if (!list.length) return null;
  const clear = () => {
    clearedTasks.set(tabKey, new Set([...(cleared ?? []), ...list.filter((t) => t.status !== 'running').map((t) => t.id)]));
    repaint((n) => n + 1);
  };
  const title = [
    background ? `${background} running in the background` : '',
    waitedFor ? `${waitedFor} being waited for` : '',
    finished ? `${finished} finished` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const now = Date.now();
  // Running first, the newest on top; what a subagent started comes right under it.
  const byAge = [...list].sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || b.started - a.started);
  const ids = new Set(list.map((t) => t.id));
  const rows: (ClaudeTask & { child?: boolean })[] = [];
  for (const t of byAge) {
    if (t.parent && ids.has(t.parent)) continue;
    rows.push(t, ...byAge.filter((x) => x.parent === t.id).map((x) => ({ ...x, child: true })));
  }

  return (
    <section className="tasks" aria-label="Subagents and background commands">
      <div className="tasks-head">
        <button className="tasks-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
          <span className="caret" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
          {running.length > 0 && <span className="spinner" />}
          <span>{title}</span>
        </button>
        {open && finished > 0 && (
          <button className="link" onClick={clear} title="Take the finished ones off this list">
            Clear finished
          </button>
        )}
      </div>
      {open && (
        <ul>
          {rows.map((t) => {
            const live = t.status === 'running';
            const facts = [
              live ? (t.background ? 'in the background' : t.child ? 'its agent is waiting' : 'Claude is waiting') : t.status === 'stopped' ? 'stopped' : t.status,
              elapsed((t.ended ?? now) - t.started),
              t.toolUses ? `${t.toolUses} tool ${t.toolUses === 1 ? 'call' : 'calls'}` : '',
              t.tokens ? tokens(t.tokens) : '',
            ].filter(Boolean);
            const note = (t.summary !== t.description && t.summary) || (live && t.lastTool ? `Using ${toolLabel(t.lastTool)}` : '');
            return (
              <li key={t.id} className={`task ${t.status}${t.child ? ' child' : ''}`}>
                <span className="task-mark" aria-hidden="true">
                  {live ? <span className="spinner" /> : t.status === 'completed' ? '✓' : t.status === 'failed' ? '✕' : '■'}
                </span>
                <span className="task-main">
                  <span className="task-line">
                    <span className="badge">{t.kind === 'agent' ? t.agent || 'Agent' : t.kind === 'shell' ? 'Shell' : t.kind}</span>
                    <span className="task-desc" title={t.description}>
                      {t.description || 'No description'}
                    </span>
                  </span>
                  <span className="task-facts">
                    {facts.join(' · ')}
                    {note ? ` · ${note}` : ''}
                  </span>
                </span>
                {t.tool && (
                  <button className="link" onClick={() => onShow(t.tool!)} title="Go to where this was started in the conversation">
                    Show
                  </button>
                )}
                {live && !t.background && t.tool && (
                  <button
                    className="ghost bordered small"
                    onClick={() => conn.send({ type: 'claudeTaskBackground', proj, tab, id: t.id })}
                    title="Let Claude go on while this keeps running"
                  >
                    Background
                  </button>
                )}
                {live && (
                  <button className="stop" onClick={() => conn.send({ type: 'claudeTaskStop', proj, tab, id: t.id })} title="Stop only this one">
                    Stop
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

const drafts = new Map<string, string>();
const draftImages = new Map<string, Attachment[]>();

/** A readable name for a tool; lightshell's own browser tools arrive as mcp__browser__click. */
function toolLabel(name: string): string {
  if (name === 'SubagentHandback') return 'Subagent report';
  const m = /^mcp__browser__(.+)$/.exec(name);
  return m ? `Browser: ${m[1].replace(/_/g, ' ')}` : name;
}

export function ClaudePane({ proj, tab, state }: { proj: string; tab: TabView; state: ClaudeTabState }) {
  const draftKey = `${proj}#${tab.id}`;
  const [text, setText] = useState(() => drafts.get(draftKey) ?? '');
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);
  const lastHeight = useRef(0);
  const firstSeq = useRef<number | undefined>(undefined);
  const busy = tab.busy;

  const [atts, setAtts] = useState<Attachment[]>(() => draftImages.get(draftKey) ?? []);
  const picker = useRef<HTMLInputElement>(null);

  const change = (v: string) => {
    setText(v);
    drafts.set(draftKey, v);
  };
  const changeAtts = (next: Attachment[]) => {
    setAtts(next);
    draftImages.set(draftKey, next);
  };

  const addFiles = async (files: Iterable<File>) => {
    const images = [...files].filter((f) => f.type.startsWith('image/'));
    if (!images.length) return;
    const room = MAX_IMAGES - (draftImages.get(draftKey)?.length ?? 0);
    if (images.length > room) conn.fail(`A message can carry at most ${MAX_IMAGES} images.`);
    const added: Attachment[] = [];
    for (const f of images.slice(0, Math.max(0, room))) {
      try {
        added.push(await prepareImage(f));
      } catch {
        conn.fail(`Could not read ${f.name || 'the image'} as an image.`);
      }
    }
    if (added.length) changeAtts([...(draftImages.get(draftKey) ?? []), ...added]);
  };
  const removeAtt = (i: number) => {
    URL.revokeObjectURL(atts[i].url);
    changeAtts(atts.filter((_, n) => n !== i));
  };

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const first = state.events[0]?.seq;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else if (firstSeq.current !== undefined && first !== undefined && first < firstSeq.current) {
      el.scrollTop += el.scrollHeight - lastHeight.current;
    }
    lastHeight.current = el.scrollHeight;
    firstSeq.current = first;
  });

  useEffect(() => {
    input.current?.focus();
  }, [tab.id]);

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);

  const send = () => {
    if (!text.trim() && !atts.length) return;
    if (conn.status !== 'online') return conn.fail('Not connected to the server; your message was kept.');
    conn.send({
      type: 'claudeSend',
      proj,
      tab: tab.id,
      text,
      images: atts.length ? atts.map(({ mime, data }) => ({ mime, data })) : undefined,
    });
    for (const a of atts) URL.revokeObjectURL(a.url);
    changeAtts([]);
    change('');
    stick.current = true;
  };
  const stop = () => conn.send({ type: 'claudeInterrupt', proj, tab: tab.id });

  // The command menu shows while the message is only a slash and the start of a name.
  const typedCmd = !atts.length ? /^\/([^\s/]*)$/.exec(text)?.[1] : undefined;
  const [menuOff, setMenuOff] = useState(false);
  const [menuAt, setMenuAt] = useState(0);
  const matches = useMemo(() => {
    if (typedCmd === undefined || menuOff) return [];
    const want = typedCmd.toLowerCase();
    const starts = state.commands.filter((c) => c.name.toLowerCase().startsWith(want));
    const within = state.commands.filter((c) => !c.name.toLowerCase().startsWith(want) && c.name.toLowerCase().includes(want));
    return [...starts, ...within].slice(0, 50);
  }, [typedCmd, menuOff, state.commands]);
  useEffect(() => {
    setMenuAt(0);
    if (typedCmd === undefined) setMenuOff(false);
  }, [typedCmd]);
  const pick = (name: string) => {
    change(`/${name} `);
    input.current?.focus();
  };
  const menuList = useRef<HTMLDivElement>(null);
  useEffect(() => {
    menuList.current?.querySelector('.current')?.scrollIntoView({ block: 'nearest' });
  }, [menuAt]);

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (matches.length && !e.nativeEvent.isComposing) {
      const chosen = matches[Math.min(menuAt, matches.length - 1)];
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setMenuAt((menuAt + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
        return;
      }
      // Enter completes the name first; a name typed in full is sent as it is.
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && chosen.name !== typedCmd)) {
        e.preventDefault();
        pick(chosen.name);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMenuOff(true);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    } else if (e.key === 'Escape' && busy) {
      e.preventDefault();
      stop();
    }
  };

  const items = useMemo(() => fold(state.events), [state.events]);
  const [reveal, setReveal] = useState<Reveal | null>(null);
  const show = useCallback(
    (id: string) => {
      if (!state.events.some((e) => e.k === 'tool' && e.id === id)) return conn.fail('That part of the conversation is not loaded. Load earlier messages first.');
      stick.current = false;
      setReveal({ id, done: false });
    },
    [state.events],
  );
  const background = state.tasks.filter((t) => t.status === 'running' && t.background).length;

  const mode = tab.mode ?? 'default';
  const openPath = useCallback(
    (path: string) => conn.send({ type: 'fsReveal', proj, path, base: tab.cwd, from: tab.id }),
    [proj, tab.id, tab.cwd],
  );

  return (
    <div className="terminal claude">
      <div
        className="scroll"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        <div className="chat">
          {!state.loaded && <div className="hint">Loading conversation…</div>}
          {state.loaded && state.more && (
            <button className="link older" disabled={state.loadingMore} onClick={() => conn.loadOlderEvents(proj, tab.id)}>
              {state.loadingMore ? 'Loading…' : 'Load earlier messages'}
            </button>
          )}
          {state.loaded && state.events.length === 0 && (
            <div className="hint">
              Ask Claude to work on this project. It runs on the server, in <code>{tab.cwd}</code>, with the Claude Code
              setup of that machine.
            </div>
          )}
          <PathContext.Provider value={openPath}>
            <RevealContext.Provider value={reveal}>
              {items.map((it) =>
                'run' in it ? (
                  <Run key={`r${it.run[0].seq}`} events={it.run} proj={proj} tab={tab.id} />
                ) : (
                  <Entry key={it.one.seq} e={it.one} proj={proj} tab={tab.id} />
                ),
              )}
            </RevealContext.Provider>
          </PathContext.Provider>
          {state.live && (
            <div className="msg assistant live">
              <Markdown text={state.live} />
            </div>
          )}
          {busy && !state.live && (
            <div className="working">
              <span className="spinner" /> Claude is working…
            </div>
          )}
          {!busy && background > 0 && (
            <div className="working">
              <span className="spinner" /> {background === 1 ? 'A background task is' : `${background} background tasks are`} still running. Claude
              reports back when {background === 1 ? 'it finishes' : 'they finish'}.
            </div>
          )}
          {state.queued.map((m) => (
            <div key={m.id} className="msg user queued">
              <div className="who">
                Queued · sent when Claude finishes
                <button
                  className="x"
                  aria-label="Remove queued message"
                  title="Remove"
                  onClick={() => conn.send({ type: 'claudeUnqueue', proj, tab: tab.id, id: m.id })}
                >
                  ×
                </button>
              </div>
              {m.text && <div className="plain">{m.text}</div>}
              {m.images > 0 && <div className="q-note">{m.images === 1 ? '1 image' : `${m.images} images`}</div>}
            </div>
          ))}
        </div>
      </div>
      <div
        className={`prompt${busy ? ' busy' : ''}`}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) e.preventDefault();
        }}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          void addFiles(e.dataTransfer.files);
        }}
      >
        <div className="chat">
          <Tasks tasks={state.tasks} proj={proj} tab={tab.id} onShow={show} />
          {atts.length > 0 && (
            <div className="thumbs draft">
              {atts.map((a, i) => (
                <span key={a.url} className="att">
                  <img className="thumb" src={a.url} alt={a.name || `Image ${i + 1}`} />
                  <button className="x" aria-label={`Remove ${a.name || `image ${i + 1}`}`} onClick={() => removeAtt(i)}>
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
          <div className="row">
            <span className="sigil" aria-hidden="true">
              ›
            </span>
            {matches.length > 0 && (
              <div className="cmd-menu" role="listbox" aria-label="Slash commands" ref={menuList}>
                {matches.map((cmd, i) => (
                  <button
                    key={cmd.name}
                    type="button"
                    role="option"
                    aria-selected={i === menuAt}
                    className={`cmd-item${i === menuAt ? ' current' : ''}`}
                    // Keep the focus in the message box.
                    onMouseDown={(ev) => ev.preventDefault()}
                    onClick={() => pick(cmd.name)}
                  >
                    <span className="cmd-name">
                      /{cmd.name}
                      {cmd.hint ? <span className="cmd-hint"> {cmd.hint}</span> : null}
                    </span>
                    <span className="cmd-desc">{cmd.description}</span>
                  </button>
                ))}
              </div>
            )}
            <textarea
              ref={input}
              rows={1}
              value={text}
              aria-label="Message to Claude"
              placeholder={busy ? 'Queue a message for when Claude finishes · Esc stops it' : 'Message Claude, or type / for commands'}
              onChange={(e) => change(e.target.value)}
              onKeyDown={onKey}
              onPaste={(e) => {
                const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
                if (!files.length) return;
                e.preventDefault();
                void addFiles(files);
              }}
            />
            <input
              ref={picker}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files) void addFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <button
              className="ghost bordered attach"
              onClick={() => picker.current?.click()}
              title="Attach images. You can also paste or drop them here."
            >
              Image
            </button>
            {busy && (
              <button className="stop" onClick={stop}>
                Stop
              </button>
            )}
            <button
              className="primary send"
              onClick={send}
              disabled={!text.trim() && !atts.length}
              title={busy ? 'Sent when Claude finishes the current turn' : undefined}
            >
              {busy ? 'Queue' : 'Send'}
            </button>
          </div>
          <div className="controls">
            <label>
              Mode
              <select
                value={mode}
                title={MODES.find((m) => m.value === mode)?.hint}
                onChange={(e) => conn.send({ type: 'claudeMode', proj, tab: tab.id, mode: e.target.value as ClaudeMode })}
              >
                {MODES.map((m) => (
                  <option key={m.value} value={m.value} title={m.hint}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Model
              <select
                value={tab.wantModel ?? ''}
                title="The model for the messages that follow"
                onChange={(e) => conn.send({ type: 'claudeModel', proj, tab: tab.id, model: e.target.value || null })}
              >
                <option value="">Default</option>
                {tab.wantModel && !state.models.some((m) => m.value === tab.wantModel) && <option value={tab.wantModel}>{tab.wantModel}</option>}
                {state.models.map((m) => (
                  <option key={m.value} value={m.value} title={m.description}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
            {tab.model && <span className="model" title="The model the last reply came from">{tab.model}</span>}
            {tab.sessionId && <span title={`Session ${tab.sessionId}`}>resumable</span>}
          </div>
        </div>
      </div>
    </div>
  );
}
