import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { ClaudeEvent, ClaudeTask, CpArea, ImageData, ProjectView, QuotaWindow } from '../../server/src/protocol.ts';
import { conn, useConn, type ClaudeTabState } from './conn.ts';
import { WorkStrip } from './Work.tsx';
import { KIND_WORD, partOf } from './backendData.ts';
import { hub, type DraftNote } from './hub.ts';
import { Markdown } from './markdown.tsx';
import { PathContext } from './paths.tsx';

type TabView = ProjectView['tabs'][number];
type ToolEvent = Extract<ClaudeEvent, { k: 'tool' }>;

/** What the agent of a tab is called. */
const nameOf = (proj: string, tab: string): string => conn.agentOf(proj, tab).name;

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

/**
 * The reply while it is being written. All of it is parsed again each time it is drawn, which
 * gets slow for a long one when done on every frame, so it is redrawn a few times a second.
 */
function LiveReply({ text }: { text: string }) {
  const [shown, setShown] = useState(text);
  const latest = useRef(text);
  latest.current = text;
  const timer = useRef(0);
  useEffect(() => {
    if (timer.current) return;
    timer.current = window.setTimeout(() => {
      timer.current = 0;
      setShown(latest.current);
    }, 120);
  }, [text]);
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      timer.current = 0;
    },
    [],
  );
  return useMemo(() => <Markdown text={shown} />, [shown]);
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
      <div className="q-title">{asking ? `${nameOf(proj, tab)} needs your answer` : `${nameOf(proj, tab)} asked`}</div>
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
          <button className="ghost bordered" onClick={skip} title={`Tell ${nameOf(proj, tab)} you would rather not answer`}>
            Skip
          </button>
        </div>
      )}
    </div>
  );
});

// ---------- what goes along with a message ----------

/** Notes are part of the message's text, at its end, so every agent reads them and none has to know of them. */
const NOTE = /\n*<attached title="([^"\n]*)">\n([\s\S]*?)\n<\/attached>/g;
const withNotes = (text: string, notes: DraftNote[]): string =>
  [text.trimEnd(), ...notes.map((n) => `<attached title="${n.title.replace(/["\n]/g, "'")}">\n${n.text.replace(/<\/attached>/g, '</ attached>')}\n</attached>`)].filter(Boolean).join('\n\n');
function Said({ text }: { text: string }) {
  const notes = [...text.matchAll(NOTE)].map((m) => ({ title: m[1], text: m[2] }));
  const own = notes.length ? text.replace(NOTE, '').trimEnd() : text;
  return (
    <>
      {own && <div className="plain">{own}</div>}
      {notes.map((n, i) => (
        <details key={i} className="note-chip">
          <summary>{n.title}</summary>
          <pre>{n.text}</pre>
        </details>
      ))}
    </>
  );
}

// ---------- the backend, in what an agent does ----------

/** What a tool is asked for, before it was done. */
function wantsTo(name: string, input: unknown): string {
  const x = (input ?? {}) as { function?: string; person?: string | null };
  if (name === 'mcp__backend__try_function') return `call the function ${x.function ?? ''} in the sandbox${x.person ? ` as ${x.person}` : ''}`;
  if (name === 'mcp__backend__view_as') return x.person ? `show the Browser tab as ${x.person}` : 'show the ordinary Browser tab again';
  return `use ${toolLabel(name)}`;
}
const BACKEND_DID: Record<string, string> = {
  status: 'Looked at the backend',
  diff: 'Compared an element with a server',
  data: 'Read data',
  runs: 'Read a function’s log',
  check_access: 'Checked who can do what',
  live_errors: 'Looked for live errors',
  apply: 'Updated the sandbox',
  try_function: 'Tried a function',
  view_as: 'Switched who the app is shown to',
};
/** The functions and rules that these calls wrote, or tried, each once. */
function backendParts(tools: ToolEvent[]): { kind: CpArea; name: string }[] {
  const out = new Map<string, { kind: CpArea; name: string }>();
  for (const e of tools) {
    if (e.isError || e.perm === 'deny' || e.perm === 'expired') continue;
    const i = (e.input ?? {}) as Record<string, unknown>;
    const p = /^(Write|Edit|MultiEdit)$/.test(e.name) ? partOf(str(i.file_path)) : undefined;
    if (p) out.set(`${p.kind} ${p.name}`, p);
  }
  return [...out.values()];
}
function BackendParts({ tools }: { tools: ToolEvent[] }) {
  const parts = backendParts(tools);
  if (!parts.length) return null;
  return (
    <div className="bk-parts">
      {parts.map((p) => (
        <button key={p.kind + p.name} title={p.kind === 'function' ? 'Open it in the Backend tab, to change it, try it or see how it ran' : 'Show it in the Backend tab'} onClick={() => hub.openBackend({ id: `${p.kind}/${p.name}` })}>
          <span className="muted">{KIND_WORD[p.kind]}</span> {p.name}
        </button>
      ))}
    </div>
  );
}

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
    str(i.function) ||
    str(i.path) ||
    str(i.person) ||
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
          <span className="ask-text">{e.permTitle || `${nameOf(proj, tab)} wants to ${wantsTo(e.name, e.input)}`}</span>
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

/** Asks the user to sign in to the agent, or says how that went. */
function Signin({ e, proj, tab }: { e: Extract<ClaudeEvent, { k: 'signin' }>; proj: string; tab: string }) {
  const who = nameOf(proj, tab);
  const act = (a: 'login' | 'again' | 'api' | 'drop') => conn.send({ type: 'claudeSignin', proj, tab, act: a });
  if (e.state === 'done') return <div className="turn-end note">Signed in to {who}.</div>;
  if (e.state === 'api') return <div className="turn-end note">You allowed billing per use in this project, to {e.source}.</div>;
  const why =
    e.why === 'api'
      ? `Your ${who} subscription is not signed in, and ${who} would now be billed per use, to ${e.source}. Nothing was sent.`
      : e.why === 'expired'
        ? `${who} is not signed in, or its sign-in has expired.`
        : `Sign in to ${who}.`;
  if (e.state === 'old') return e.why === 'asked' ? null : <div className="turn-end note">{why}</div>;
  return (
    <div className="signin" role="group" aria-label={`Sign in to ${who}`}>
      <p>{why}</p>
      {e.note && <p className="q-note">{e.note}</p>}
      {e.state === 'running' ? (
        <p>
          The sign-in runs in a shell tab: follow what it says there.{' '}
          <button className="link" onClick={() => hub.showTab(e.shell!)}>
            Show it
          </button>
        </p>
      ) : (
        e.held && <p>Your message is kept, and goes on once this is settled.</p>
      )}
      <div className="buttons">
        {e.state === 'open' && (
          <button className="primary" onClick={() => act('login')}>
            Sign in
          </button>
        )}
        {e.why !== 'asked' && (
          <button className="ghost bordered" onClick={() => act('again')} title="If you have signed in somewhere else meanwhile">
            Try again
          </button>
        )}
        {e.source && (
          <button className="ghost bordered" onClick={() => act('api')} title={`Uses ${e.source}, in this project, until you sign in again`}>
            Bill per use instead
          </button>
        )}
        <button className="ghost" onClick={() => act('drop')}>
          Not now
        </button>
      </div>
      {e.source && <p className="q-note">Billing per use goes to {e.source}, and holds for this project until you sign in again.</p>}
    </div>
  );
}

/** `inRun`: inside a folded run, which says itself what of the backend it touched. */
const Entry = memo(function Entry({ e, proj, tab, inRun }: { e: ClaudeEvent; proj: string; tab: string; inRun?: boolean }) {
  switch (e.k) {
    case 'user':
      return (
        <div className="msg user">
          <div className="who">You</div>
          {e.text && <Said text={e.text} />}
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
      return (
        <>
          <Tool e={e} proj={proj} tab={tab} />
          {!inRun && <BackendParts tools={[e]} />}
        </>
      );
    case 'result':
      return (
        <div className={`turn-end${e.ok ? '' : ' bad'}`} title={`Notional API cost $${e.cost.toFixed(4)}`}>
          {e.ok ? 'Done' : e.subtype === 'success' ? 'Stopped with an error' : e.subtype.replaceAll('_', ' ')}
          {' · '}
          {seconds(e.ms)}
          {e.errors?.length ? ` · ${e.errors.join('; ')}` : ''}
          {e.changed && (
            <button
              className="review-chip"
              title="Opens the Changes tab on what this turn changed, where you can comment on lines and send the comments back"
              onClick={() => hub.openChanges(e.changed!.root, { turn: { from: e.changed!.from, to: e.changed!.to } })}
            >
              Review {e.changed.files === 1 ? 'the changed file' : `the ${e.changed.files} changed files`}
            </button>
          )}
        </div>
      );
    case 'signin':
      return <Signin e={e} proj={proj} tab={tab} />;
    case 'status':
      return (
        <div className="status-card">
          {e.sections.map((s, i) => (
            <section key={i}>
              {s.title && <h4>{s.title}</h4>}
              <dl>
                {s.rows.map((r, n) => (
                  <div key={n}>
                    <dt>{r.label}</dt>
                    <dd>{r.value}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      );
    case 'btw':
      return (
        <div className="btw">
          <div className="who">By the way · not part of the conversation</div>
          <Said text={e.q} />
          {e.a !== undefined ? (
            <div className="msg assistant">
              <Markdown text={e.a} />
            </div>
          ) : e.error ? (
            <div className="msg error" role="alert">
              {e.error}
            </div>
          ) : (
            <div className="working">
              <span className="spinner" /> Answering…
            </div>
          )}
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
              <Entry key={e.seq} e={e} proj={proj} tab={tab} inRun />
            ))}
          </div>
        )}
        <BackendParts tools={tools} />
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

/** The tool call a subagent's entry belongs to, when it is one. */
const parentOf = (e: ClaudeEvent): string | undefined => (e.k === 'tool' || e.k === 'text' || e.k === 'thinking' ? e.parent : undefined);

/**
 * Per tab, once the user opened or closed the sidebar: 'open', or the tasks that were listed when it was closed.
 * A closed one opens again when a new subagent or background command starts.
 */
const sideChoice = new Map<string, 'open' | Set<string>>();
/** Tasks whose work is shown in the sidebar, by tab and task. */
const openWork = new Set<string>();

function taskStatus(t: ClaudeTask, child: boolean, who: string): string {
  if (t.status !== 'running') return t.status;
  if (t.paused) return t.held ? 'paused' : 'pausing';
  return t.background ? 'in the background' : child ? 'its agent is waiting' : `${who} is waiting`;
}

function TaskCard({ t, child, work, proj, tab, onShow }: { t: ClaudeTask; child: boolean; work: ClaudeEvent[]; proj: string; tab: string; onShow: (toolId: string) => void }) {
  const workKey = `${proj}#${tab}#${t.id}`;
  const [open, setOpen] = useState(() => openWork.has(workKey));
  const live = t.status === 'running';
  const asking = work.some((e) => e.k === 'tool' && e.perm === 'pending');
  const shown = open || asking;
  const steps = work.filter((e) => e.k === 'tool').length;
  const act = (type: 'claudeTaskStop' | 'claudeTaskBackground' | 'claudeTaskPause' | 'claudeTaskResume' | 'claudeTaskRemove') =>
    conn.send({ type, proj, tab, id: t.id });
  const what = t.kind === 'agent' ? 'subagent' : 'command';
  const remove = () => {
    if (live && !confirm(`Stop this ${what} and take it off the list? What it has done so far is kept; it cannot be continued.`)) return;
    act('claudeTaskRemove');
  };
  const toggle = () => {
    if (open) openWork.delete(workKey);
    else openWork.add(workKey);
    setOpen(!open);
  };
  const facts = [
    elapsed((t.ended ?? Date.now()) - t.started),
    t.toolUses ? `${t.toolUses} tool ${t.toolUses === 1 ? 'call' : 'calls'}` : '',
    t.tokens ? tokens(t.tokens) : '',
  ].filter(Boolean);
  const note =
    t.paused
      ? t.held
        ? 'It waits here until you resume it.'
        : 'It finishes the step it is in, then waits.'
      : (t.summary !== t.description && t.summary) || (live && t.lastTool ? `Using ${toolLabel(t.lastTool)}` : '');
  return (
    <li className={`task ${t.status}${t.paused ? ' paused' : ''}${child ? ' child' : ''}${asking ? ' asking' : ''}`}>
      <div className="task-line">
        <span className="task-mark" aria-hidden="true">
          {live ? t.paused && t.held ? '‖' : <span className="spinner" /> : t.status === 'completed' ? '✓' : t.status === 'failed' ? '✕' : '■'}
        </span>
        <span className="badge">{t.kind === 'agent' ? t.agent || 'Agent' : t.kind === 'shell' ? 'Shell' : t.kind}</span>
        <span className="task-state">{taskStatus(t, child, nameOf(proj, tab))}</span>
        <button className="x" onClick={remove} aria-label={`Delete this ${what}`} title={live ? 'Stop it and take it off this list' : 'Take it off this list'}>
          ×
        </button>
      </div>
      <div className="task-desc" title={t.prompt || t.description}>
        {t.description || 'No description'}
      </div>
      <div className="task-facts">{facts.join(' · ')}</div>
      {note && <div className="task-facts">{note}</div>}
      <div className="task-acts">
        {live && t.kind === 'agent' && !t.paused && (
          <button className="ghost bordered small" onClick={() => act('claudeTaskPause')} title="Keep it from going on. It finishes the step it is in, then waits until you resume it.">
            Pause
          </button>
        )}
        {live && t.paused && (
          <button className="primary small" onClick={() => act('claudeTaskResume')} title="Let it go on from where it waits">
            Resume
          </button>
        )}
        {live && !t.background && t.tool && (
          <button className="ghost bordered small" onClick={() => act('claudeTaskBackground')} title={`Let ${nameOf(proj, tab)} go on while this keeps running`}>
            Background
          </button>
        )}
        {live && (
          <button className="stop small" onClick={() => act('claudeTaskStop')} title="Stop only this one. It cannot be continued afterwards.">
            Stop
          </button>
        )}
        {(work.length > 0 || t.prompt) && (
          <button className="link" onClick={toggle} aria-expanded={shown} title="What it was asked and what it did">
            {shown ? 'Hide work' : steps ? `Show work (${steps})` : 'Show work'}
          </button>
        )}
        {t.tool && !child && (
          <button className="link" onClick={() => onShow(t.tool!)} title="Go to where this was started in the conversation">
            Find in chat
          </button>
        )}
      </div>
      {shown && (
        <div className="task-work">
          {t.prompt && (
            <details className="thinking">
              <summary>What it was asked</summary>
              <div className="plain">{t.prompt}</div>
            </details>
          )}
          {work.map((e) => (
            <Entry key={e.seq} e={e} proj={proj} tab={tab} />
          ))}
          {!work.length && <div className="task-facts">Nothing to show yet.</div>}
        </div>
      )}
    </li>
  );
}

/** The sidebar of a Claude tab: its subagents and background commands, with what each one did. */
function TaskSide({ tasks, events, proj, tab, onShow, onClose }: { tasks: ClaudeTask[]; events: ClaudeEvent[]; proj: string; tab: string; onShow: (toolId: string) => void; onClose: () => void }) {
  const [, repaint] = useState(0);
  const running = tasks.filter((t) => t.status === 'running');
  const finished = tasks.filter((t) => t.status !== 'running');

  // Running times move on by themselves.
  useEffect(() => {
    if (!running.length) return;
    const timer = window.setInterval(() => repaint((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [running.length > 0]);

  const work = useMemo(() => {
    const tools = new Set(tasks.map((t) => t.tool).filter(Boolean));
    const by = new Map<string, ClaudeEvent[]>();
    for (const e of events) {
      const p = parentOf(e);
      if (!p || !tools.has(p)) continue;
      const list = by.get(p);
      if (list) list.push(e);
      else by.set(p, [e]);
    }
    return by;
  }, [tasks, events]);

  // Running first, the newest on top; what a subagent started comes right under it.
  const byAge = [...tasks].sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || b.started - a.started);
  const ids = new Set(tasks.map((t) => t.id));
  const rows: { t: ClaudeTask; child: boolean }[] = [];
  for (const t of byAge) {
    if (t.parent && ids.has(t.parent)) continue;
    rows.push({ t, child: false }, ...byAge.filter((x) => x.parent === t.id).map((x) => ({ t: x, child: true })));
  }
  const paused = running.filter((t) => t.paused).length;
  const title = [running.length - paused ? `${running.length - paused} running` : '', paused ? `${paused} paused` : '', finished.length ? `${finished.length} finished` : '']
    .filter(Boolean)
    .join(' · ');

  return (
    <aside className="side" aria-label="Subagents and background commands">
      <div className="side-head">
        <span className="side-title">
          <strong>Subagents</strong>
          <span className="task-facts">{title}</span>
        </span>
        {finished.length > 0 && (
          <button
            className="link"
            onClick={() => finished.forEach((t) => conn.send({ type: 'claudeTaskRemove', proj, tab, id: t.id }))}
            title="Take the finished ones off this list"
          >
            Clear finished
          </button>
        )}
        <button className="x" onClick={onClose} aria-label="Close the subagents sidebar" title="Close. It opens again when a new subagent starts.">
          ×
        </button>
      </div>
      <ul>
        {rows.map(({ t, child }) => (
          <TaskCard key={t.id} t={t} child={child} work={(t.tool && work.get(t.tool)) || NO_WORK} proj={proj} tab={tab} onShow={onShow} />
        ))}
      </ul>
    </aside>
  );
}

const NO_WORK: ClaudeEvent[] = [];

// ---------- context and plan limits ----------

/** A small bar that fills as something is used up; it turns amber, then red, near the end. */
function Meter({ label, used, title }: { label: string; used: number; title: string }) {
  const level = used >= 90 ? ' bad' : used >= 75 ? ' warn' : '';
  const text = `${Math.max(0, Math.min(100, Math.round(used)))}% used`;
  return (
    <span className={`meter${level}`} title={title} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(used)} aria-valuetext={`${label}: ${text}`}>
      {label}
      <span className="meter-bar" aria-hidden="true">
        <span style={{ width: `${Math.max(0, Math.min(100, used))}%` }} />
      </span>
      {text}
    </span>
  );
}

function resetText(w: QuotaWindow): string {
  if (!w.resets) return '';
  const d = new Date(w.resets);
  const sameDay = d.toDateString() === new Date().toDateString();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return ` It starts again from zero ${sameDay ? `at ${time}` : `on ${d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })} at ${time}`}.`;
}

const kTokens = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

const drafts = new Map<string, string>();
/** Puts text in a Claude tab's message box before the tab is shown. `key` is proj#tab. */
export const setClaudeDraft = (key: string, text: string): void => void drafts.set(key, text);
const draftImages = new Map<string, Attachment[]>();
const draftNotes = new Map<string, DraftNote[]>();
/** Panes to tell that something was added to a message box, by the box's key. */
const boxes = new Map<string, () => void>();
/** Whether something is written in a tab's message box that was not sent. */
export const hasClaudeDraft = (key: string): boolean => !!drafts.get(key)?.trim() || !!draftImages.get(key)?.length || !!draftNotes.get(key)?.length;
/** Adds to what is in a Claude tab's message box, with pictures and notes to go along. */
export function addClaudeDraft(key: string, text: string, images?: ImageData[], notes?: DraftNote[]): void {
  // The pane, when it is on screen, reads what is there now.
  queueMicrotask(() => boxes.get(key)?.());
  if (notes?.length) draftNotes.set(key, [...(draftNotes.get(key) ?? []).filter((n) => !notes.some((x) => x.title === n.title)), ...notes]);
  const had = drafts.get(key)?.trimEnd();
  // Asked twice, it need not be said twice.
  if (!had?.endsWith(text.trimEnd())) drafts.set(key, had ? `${had}\n\n${text}` : text);
  if (!images?.length) return;
  const more = images.map((i, n) => ({ mime: i.mime, data: i.data, url: `data:${i.mime};base64,${i.data}`, name: `screenshot-${n + 1}` }));
  draftImages.set(key, [...(draftImages.get(key) ?? []), ...more].slice(0, MAX_IMAGES));
}

/** A readable name for a tool; lightshell's own browser tools arrive as mcp__browser__click. */
function toolLabel(name: string): string {
  if (name === 'SubagentHandback') return 'Subagent report';
  const m = /^mcp__browser__(.+)$/.exec(name);
  if (m) return `Browser: ${m[1].replace(/_/g, ' ')}`;
  const b = /^mcp__backend__(.+)$/.exec(name);
  return b ? (BACKEND_DID[b[1]] ?? `Backend: ${b[1].replace(/_/g, ' ')}`) : name;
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
  const c = useConn();
  const agent = c.agentOf(proj, tab.id);
  const who = agent.name;
  const quota = c.quotas.get(agent.id);

  const [atts, setAtts] = useState<Attachment[]>(() => draftImages.get(draftKey) ?? []);
  const [notes, setNotes] = useState<DraftNote[]>(() => draftNotes.get(draftKey) ?? []);
  const changeNotes = (next: DraftNote[]) => {
    setNotes(next);
    draftNotes.set(draftKey, next);
  };
  useEffect(() => {
    boxes.set(draftKey, () => {
      setText(drafts.get(draftKey) ?? '');
      setAtts(draftImages.get(draftKey) ?? []);
      setNotes(draftNotes.get(draftKey) ?? []);
      input.current?.focus();
    });
    return () => void boxes.delete(draftKey);
  }, [draftKey]);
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
    if (!agent.images) return conn.fail(`${who} does not take pictures.`);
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

  const send = (wait = false) => {
    if (!text.trim() && !atts.length && !notes.length) return;
    if (conn.status !== 'online') return conn.fail('Not connected to the server; your message was kept.');
    conn.send({
      type: 'claudeSend',
      proj,
      tab: tab.id,
      text: withNotes(text, notes),
      images: atts.length ? atts.map(({ mime, data }) => ({ mime, data })) : undefined,
      wait: wait || undefined,
    });
    for (const a of atts) URL.revokeObjectURL(a.url);
    changeAtts([]);
    changeNotes([]);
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

  // What the listed subagents did is shown in the sidebar, not in the conversation.
  const sideTools = useMemo(() => new Set(state.tasks.map((t) => t.tool).filter(Boolean)), [state.tasks]);
  const items = useMemo(
    () => fold(sideTools.size ? state.events.filter((e) => !sideTools.has(parentOf(e))) : state.events),
    [state.events, sideTools],
  );
  // The sidebar opens when a subagent or background command starts, and whenever one of them needs an answer.
  const [, repaintSide] = useState(0);
  const choice = sideChoice.get(draftKey);
  const sideAsking = state.events.some((e) => e.k === 'tool' && e.perm === 'pending' && !!e.parent && sideTools.has(e.parent));
  const sideOpen =
    state.tasks.length > 0 &&
    (sideAsking ||
      choice === 'open' ||
      // A command Claude is waiting for does not open it; that one is already in the conversation.
      state.tasks.some((t) => (t.kind === 'agent' || t.background) && !(choice && choice.has(t.id))));
  const setSide = (open: boolean) => {
    sideChoice.set(draftKey, open ? 'open' : new Set(state.tasks.map((t) => t.id)));
    repaintSide((n) => n + 1);
  };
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

  const modes = agent.modes;
  const mode = modes.some((m) => m.id === tab.mode) ? tab.mode! : (modes[0]?.id ?? '');
  const openPath = useCallback(
    (path: string) => conn.send({ type: 'fsReveal', proj, path, base: tab.cwd, from: tab.id }),
    [proj, tab.id, tab.cwd],
  );

  return (
    <div className="terminal claude">
      <div className="claude-main">
      <WorkStrip proj={proj} tab={tab} />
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
              Ask {who} to work on this project. It runs on the server, in <code>{tab.cwd}</code>
              {agent.id === 'claude' ? ', with the Claude Code setup of that machine' : ''}.
              {agent.unavailable && <div className="q-note">{agent.unavailable}</div>}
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
              <LiveReply text={state.live} />
            </div>
          )}
          {busy && !state.live && (
            <div className="working">
              <span className="spinner" /> {who} is working…
            </div>
          )}
          {!busy && background > 0 && (
            <div className="working">
              <span className="spinner" /> {background === 1 ? 'A background task is' : `${background} background tasks are`} still running. {who}
              reports back when {background === 1 ? 'it finishes' : 'they finish'}.
            </div>
          )}
          {state.queued.map((m) => (
            <div key={m.id} className="msg user queued">
              <div className="who">
                {m.handed ? `Sent · ${who} reads it at its next step` : `Queued · sent when ${who} finishes`}
                {!m.handed && <button
                  className="x"
                  aria-label="Remove queued message"
                  title="Remove"
                  onClick={() => conn.send({ type: 'claudeUnqueue', proj, tab: tab.id, id: m.id })}
                >
                  ×
                </button>}
              </div>
              {m.text && <Said text={m.text} />}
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
          {notes.length > 0 && (
            <div className="notes draft">
              {notes.map((n) => (
                <details key={n.title} className="note-chip">
                  <summary>
                    {n.title}
                    <button className="x" aria-label={`Remove ${n.title}`} title="Leave it out" onClick={(e) => (e.preventDefault(), changeNotes(notes.filter((x) => x !== n)))}>
                      ×
                    </button>
                  </summary>
                  <pre>{n.text}</pre>
                </details>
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
              aria-label={`Message to ${who}`}
              placeholder={busy ? (agent.steers ? `Message ${who} while it works: it reads it at its next step · Esc stops it` : `Queue a message for when ${who} finishes · Esc stops it`) : `Message ${who}${agent.commands ? ', or type / for commands' : ''}`}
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
            {agent.images && (
              <button
                className="ghost bordered attach"
                onClick={() => picker.current?.click()}
                title="Attach images. You can also paste or drop them here."
              >
                Image
              </button>
            )}
            {busy && (
              <button className="stop" onClick={stop}>
                Stop
              </button>
            )}
            {busy && agent.steers && (
              <button className="send queue" onClick={() => send(true)} disabled={!text.trim() && !atts.length && !notes.length} title={`Sent when ${who} finishes the current turn`}>
                Queue
              </button>
            )}
            <button
              className="primary send"
              onClick={() => send()}
              disabled={!text.trim() && !atts.length && !notes.length}
              title={busy ? (agent.steers ? `${who} reads it at its next step` : `Sent when ${who} finishes the current turn`) : undefined}
            >
              {busy && !agent.steers ? 'Queue' : 'Send'}
            </button>
          </div>
          <div className="controls">
            {modes.length > 0 && (
              <label>
                Mode
                <select
                  value={mode}
                  title={modes.find((m) => m.id === mode)?.hint}
                  onChange={(e) => conn.send({ type: 'claudeMode', proj, tab: tab.id, mode: e.target.value })}
                >
                  {modes.map((m) => (
                    <option key={m.id} value={m.id} title={m.hint}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {agent.models && (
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
            )}
            {tab.model && <span className="model" title="The model the last reply came from">{tab.model}</span>}
            {tab.sessionId && <span title={`Session ${tab.sessionId}`}>resumable</span>}
            {state.tasks.length > 0 && (
              <button
                className="link side-toggle"
                onClick={() => setSide(!sideOpen)}
                aria-expanded={sideOpen}
                title={sideOpen ? 'Hide the subagents sidebar' : 'Show the subagents and background commands of this conversation'}
              >
                {(() => {
                  const live = state.tasks.filter((t) => t.status === 'running').length;
                  return live ? `Subagents · ${live} running` : 'Subagents';
                })()}
              </button>
            )}
            <span className="meters">
              {state.context && (
                <Meter
                  label="Context"
                  used={state.context.pct}
                  title={`${kTokens(state.context.tokens)} of ${kTokens(state.context.max)} tokens of this conversation's context are in use. When it fills up, earlier messages are replaced by a summary.`}
                />
              )}
              {quota?.session && (
                <Meter
                  label="5 hours"
                  used={quota.session.used}
                  title={`${Math.round(quota.session.used)}% of your plan's five-hour allowance is used.${resetText(quota.session)}`}
                />
              )}
              {quota?.week && (
                <Meter
                  label="Week"
                  used={quota.week.used}
                  title={`${Math.round(quota.week.used)}% of your plan's weekly allowance is used.${resetText(quota.week)}`}
                />
              )}
            </span>
          </div>
        </div>
      </div>
      </div>
      {sideOpen && (
        <PathContext.Provider value={openPath}>
          <TaskSide tasks={state.tasks} events={state.events} proj={proj} tab={tab.id} onShow={show} onClose={() => setSide(false)} />
        </PathContext.Provider>
      )}
    </div>
  );
}
