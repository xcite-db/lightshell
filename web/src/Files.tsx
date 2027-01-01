import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import type { FsEntry, ProjectView } from '../../server/src/protocol.ts';
import { DiffView } from './Changes.tsx';
import { conn, useConn, type FileInfo, type FilesTabState } from './conn.ts';
import { hub } from './hub.ts';
import { PathContext } from './paths.tsx';
import { Markdown } from './markdown.tsx';
import { mdKey, MdToolbar, put } from './MdTools.tsx';
import { JsonSide, JsonTree, lineCol, parseJson } from './JsonTools.tsx';
import { Code, Shaped, ShapedSide, shapeOf } from './Formats.tsx';
import { Splitter, useStoredWidth } from './Splitter.tsx';

type TabView = ProjectView['tabs'][number];

/** How much of a text file is fetched for its preview. */
const TEXT_PREVIEW_BYTES = 512 * 1024;
const HIDDEN_KEY = 'lightshell.files.hidden';
const SORT_KEY = 'lightshell.files.sort';
const WRAP_KEY = 'lightshell.files.wrap';
const LIST_WIDTH = 340;
/** The Modified column appears once the list is at least this wide. */
const DATE_COLUMN_FROM = 430;

function size(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
}

/** Widths of the Size and Modified columns; the name has the rest. Each can be dragged at its left edge. */
const COLS = {
  size: { key: 'lightshell.files.col.size', initial: 64, min: 40, max: 160 },
  date: { key: 'lightshell.files.col.date', initial: 92, min: 56, max: 280 },
} as const;
/** With room for it, the Modified column is this wide by itself and has the time as well as the day. */
const DATE_WITH_TIME = 150;
const TIME_FROM = 128;
const ROOM_FOR_TIME = 540;

const storedCol = (which: keyof typeof COLS): number | null => {
  const n = Number(localStorage.getItem(COLS[which].key));
  return n >= COLS[which].min && n <= COLS[which].max ? n : null;
};

/** The day and the time, for a Modified column wide enough to hold both. */
function longWhen(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric', hour: 'numeric', minute: '2-digit' });
}

function when(ms: number): string {
  return ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';
}

/** A compact date for the list: the time for today, otherwise the day. */
function shortWhen(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { timeStyle: 'short' });
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  });
}

// ---------- icons ----------

type IconKind = 'folder' | 'image' | 'media' | 'doc' | 'code' | 'file';

const ICON_BY_EXT: Record<string, IconKind> = {};
for (const [kind, exts] of Object.entries({
  image: 'png jpg jpeg gif webp avif bmp ico svg',
  media: 'mp4 m4v webm mov ogv mkv mp3 wav ogg oga opus m4a aac flac',
  doc: 'md markdown txt pdf html htm log rtf',
  code: 'ts tsx js jsx mjs cjs json css scss py rs go c h cpp hpp java kt rb php sh bash ps1 yml yaml toml xml sql lua swift cs',
})) {
  for (const ext of exts.split(' ')) ICON_BY_EXT[ext] = kind as IconKind;
}

function iconOf(e: FsEntry): IconKind {
  if (e.dir) return 'folder';
  const dot = e.name.lastIndexOf('.');
  return (dot > 0 && ICON_BY_EXT[e.name.slice(dot + 1).toLowerCase()]) || 'file';
}

const ICON_PATHS: Record<IconKind, ReactNode> = {
  folder: <path d="M1.5 3.5h4l1.5 1.5h7.5v8h-13z" />,
  file: <path d="M3.5 1.5h6l3 3v10h-9zM9.5 1.5v3h3" />,
  doc: <path d="M3.5 1.5h6l3 3v10h-9zM9.5 1.5v3h3M5.5 8h5M5.5 10.5h5" />,
  code: <path d="M3.5 1.5h6l3 3v10h-9zM9.5 1.5v3h3M7 8l-1.5 1.5L7 11M9 8l1.5 1.5L9 11" />,
  image: <path d="M1.5 2.5h13v11h-13zM1.5 11l3.5-3.5 3 3 2-2 4.5 4M10.5 5.5h.01" />,
  media: <path d="M1.5 2.5h13v11h-13zM6.5 5.5v5l4-2.5z" />,
};

function Icon({ kind }: { kind: IconKind }) {
  return (
    <svg className={`icon ${kind}`} viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
      {ICON_PATHS[kind]}
    </svg>
  );
}

// ---------- preview ----------

/** The start of a file as text. */
function useText(file: FileInfo, wanted: boolean): { text?: string; error?: string } {
  const [state, setState] = useState<{ text?: string; error?: string }>({});
  useEffect(() => {
    setState({});
    if (!wanted) return;
    const stop = new AbortController();
    fetch(file.url, {
      signal: stop.signal,
      headers: file.size > TEXT_PREVIEW_BYTES ? { Range: `bytes=0-${TEXT_PREVIEW_BYTES - 1}` } : undefined,
    })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`the server answered ${r.status}`))))
      .then((text) => setState({ text }))
      .catch((err: Error) => {
        if (err.name !== 'AbortError') setState({ error: err.message });
      });
    return () => stop.abort();
  }, [file.url, file.mtime, file.size, wanted]);
  return state;
}

/** Text being edited. Kept outside the component so it survives switching tabs and files. */
interface Draft {
  text: string;
  /** The file's modification time when editing began, to notice changes made elsewhere. */
  mtime: number;
  /** The file used Windows line endings; they are put back on save. */
  crlf: boolean;
  /** The file began with a byte-order mark; it is put back on save. */
  bom: boolean;
  changed: boolean;
}
const editing = new Map<string, Draft>();
/** Whether a file has edits in the editor that were not saved. */
export const hasEdits = (path: string | undefined): boolean => !!path && !!editing.get(path)?.changed;
/** Larger files are not opened in the editor. */
const EDIT_MAX_BYTES = 2 * 1024 * 1024;

/** Reads a whole file for editing; fails for files that are not UTF-8 text. */
async function loadForEdit(file: FileInfo): Promise<Draft> {
  if (file.size > EDIT_MAX_BYTES) throw new Error(`it is larger than ${size(EDIT_MAX_BYTES)}`);
  const r = await fetch(file.url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`the server answered ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('it is not UTF-8 text');
  }
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return { text: text.replace(/\r\n/g, '\n'), mtime: file.mtime, crlf: text.includes('\r\n'), bom, changed: false };
}

interface PreviewProps {
  file: FileInfo;
  proj: string;
  tab: string;
  saved: FilesTabState['saved'];
  onClose: () => void;
  /** The file is in a git repository. */
  repo: boolean;
  /** How git sees it, when it has uncommitted changes. */
  git?: string;
}

const GIT_SAYS: Record<string, string> = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', '?': 'New', U: 'Conflict' };

function Preview({ file, proj, tab, saved, onClose, repo, git }: PreviewProps) {
  /** The file's uncommitted changes, when asked for. */
  const [changes, setChanges] = useState<{ diff?: string; clipped?: boolean; error?: string } | null>(null);
  const toggleChanges = async () => {
    if (changes) return setChanges(null);
    setChanges({});
    const r = await conn.gitShow(proj, tab, { path: file.path });
    setChanges((cur) => (cur ? (r.ok ? { diff: r.diff, clipped: r.clipped } : { error: r.error ?? 'The changes could not be read.' }) : cur));
  };
  const [draft, setDraftState] = useState<Draft | undefined>(() => editing.get(file.path));
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<{ conflict: boolean; text: string } | null>(null);
  const seenSave = useRef(saved?.n);
  const editable = file.kind === 'text' || file.kind === 'markdown' || file.kind === 'html';

  const setDraft = (d: Draft | undefined) => {
    if (d) editing.set(file.path, d);
    else editing.delete(file.path);
    setDraftState(d);
  };
  const startEdit = () => {
    loadForEdit(file).then(setDraft, (err: Error) => conn.fail(`Cannot edit ${file.name}: ${err.message}.`));
  };
  const save = (overwrite = false) => {
    if (!draft || saving) return;
    setSaving(true);
    setProblem(null);
    const body = draft.crlf ? draft.text.replace(/\n/g, '\r\n') : draft.text;
    conn.send({
      type: 'fsWrite',
      proj,
      tab,
      path: file.path,
      text: (draft.bom ? '\uFEFF' : '') + body,
      mtime: overwrite ? undefined : draft.mtime,
    });
  };
  const discard = () => {
    if (draft?.changed && !window.confirm(`Discard your changes to ${file.name}?`)) return;
    setProblem(null);
    setDraft(undefined);
  };

  // The server's answer to a save.
  useEffect(() => {
    if (!saved || saved.n === seenSave.current || saved.path !== file.path) return;
    seenSave.current = saved.n;
    setSaving(false);
    if (saved.ok) setDraft(undefined);
    else if (saved.conflict) setProblem({ conflict: true, text: 'This file changed on disk after you opened it.' });
    else setProblem({ conflict: false, text: `Could not save: ${saved.error ?? 'unknown error'}` });
  }, [saved]);

  const onEditKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      save();
    } else if (file.kind === 'markdown' && mdKey(e)) {
      // Done there.
    } else if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      const el = e.currentTarget;
      el.setRangeText('\t', el.selectionStart, el.selectionEnd, 'end');
      setDraft({ ...draft!, text: el.value, changed: true });
    }
  };

  /** A text file whose name says it holds data: shown as a tree or a table. */
  const shape = file.kind === 'text' ? shapeOf(file.name) : undefined;
  const json = shape === 'json';
  const pdf = file.kind === 'binary' && /\.pdf$/i.test(file.name);
  const canRender = file.kind === 'markdown' || file.kind === 'html' || !!shape;
  const editArea = useRef<HTMLTextAreaElement>(null);
  const [source, setSource] = useState(false);
  const [wrap, setWrap] = useState(() => localStorage.getItem(WRAP_KEY) === '1');
  const [copied, setCopied] = useState(false);
  const [dims, setDims] = useState('');
  const asText = file.kind === 'text' || file.kind === 'markdown' || (file.kind === 'html' && source);
  const { text, error } = useText(file, asText && !draft);
  const clipped = asText && file.size > TEXT_PREVIEW_BYTES;
  // The tree of a JSON file, when the whole of it is here and it can be read.
  const tree = useMemo(() => (json && !source && !clipped && text ? parseJson(text) : undefined), [json, source, clipped, text]);
  /** What the tree beside the editor changed goes into the text as typing does, so Ctrl+Z takes it back. */
  const treeSplice = (from: number, to: number, insert: string) => {
    const el = editArea.current;
    if (!el) return;
    const top = el.scrollTop;
    put(el, from, to, insert, from + insert.length);
    el.scrollTop = top;
  };
  const goTo = (at: number) => {
    const el = editArea.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(at, Math.min(el.value.length, at + 1));
    el.scrollTop = Math.max(0, (lineCol(el.value, at).line - 4) * 18.75);
  };
  /** Read by a library, not here: it shows the text itself when the file is not what its name says. */
  const shaped = shape && !json && !source && !clipped && !!text ? shape : undefined;
  const showsSource = asText && !(file.kind === 'markdown' && !source) && !tree?.ok && !shaped;

  // Links inside a Markdown file open relative to that file's folder.
  const openPath = useCallback(
    (path: string) =>
      conn.send({ type: 'fsReveal', proj, path, base: file.path.replace(/[\\/][^\\/]*$/, '') || '/', from: tab }),
    [proj, tab, file.path],
  );

  const copyPath = () => {
    void navigator.clipboard?.writeText(file.path).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  let body: ReactNode;
  if (draft) {
    body = (
      <div className="editor-col">
        {file.kind === 'markdown' && <MdToolbar area={() => editArea.current} />}
      <div className="editor">
        <textarea
          ref={editArea}
          autoFocus
          className={wrap ? 'wrap' : ''}
          value={draft.text}
          spellCheck={false}
          aria-label={`Contents of ${file.name}`}
          onChange={(e) => setDraft({ ...draft, text: e.target.value, changed: true })}
          onKeyDown={onEditKey}
        />
        {file.kind === 'markdown' && (
          <div className="editor-preview msg assistant doc" aria-label="Rendered preview">
            <Markdown text={draft.text} />
          </div>
        )}
        {json && <JsonSide text={draft.text} onSplice={treeSplice} onGoto={goTo} />}
        {shape && !json && <ShapedSide shape={shape} text={draft.text} name={file.name} />}
      </div>
      </div>
    );
  } else if (file.kind === 'image') {
    body = (
      <img
        className="fit"
        src={file.url}
        alt={file.name}
        onLoad={(e) => setDims(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`)}
      />
    );
  } else if (file.kind === 'video') body = <video className="fit" src={file.url} controls />;
  else if (file.kind === 'audio') body = <audio src={file.url} controls />;
  else if (file.kind === 'html' && !source) {
    // No sandbox attribute: the server sends `Content-Security-Policy: sandbox` with every file,
    // which isolates the page however it is opened, and some embedded browsers refuse to load
    // frames that carry the attribute.
    body = <iframe className="page" src={file.url} title={file.name} />;
  } else if (pdf) {
    // The browser's own reader. The server sends PDF files without the sandbox that other files get, which that reader does not work in.
    body = <iframe className="page" src={file.url} title={file.name} />;
  } else if (file.kind === 'binary') {
    body = (
      <div className="hint center-hint">
        There is no preview for this kind of file.{' '}
        <a href={file.url} target="_blank" rel="noreferrer">
          Open it in a new tab
        </a>
        .
      </div>
    );
  } else if (error) {
    body = (
      <div className="msg error" role="alert">
        Could not load the file: {error}
      </div>
    );
  } else if (text === undefined) body = <div className="hint">Loading…</div>;
  else if (text === '') body = <div className="hint center-hint">This file is empty.</div>;
  else if (file.kind === 'markdown' && !source) {
    body = (
      <div className="msg assistant doc">
        <Markdown text={text} />
      </div>
    );
  } else if (tree?.ok) body = <JsonTree root={tree.node} />;
  else if (shaped) body = <Shaped shape={shaped} text={text} name={file.name} wrap={wrap} />;
  else body = <Code text={text} name={file.name} wrap={wrap} />;
  if (changes && !draft) {
    body = changes.error ? (
      <div className="hint">{changes.error}</div>
    ) : changes.diff === undefined ? (
      <div className="hint">Loading…</div>
    ) : (
      <>
        <DiffView text={changes.diff || 'No differences in content.'} file={file.name} />
        {changes.clipped && <div className="hint">The rest of this difference is too long to show.</div>}
      </>
    );
  }

  const media = file.kind === 'image' || file.kind === 'video' || file.kind === 'audio';
  return (
    <div className="preview">
      <div className="preview-head">
        <span className="preview-name" title={file.path}>
          {file.name}
        </span>
        <span className="meta">
          {size(file.size)}
          {dims && ` · ${dims}`} · {when(file.mtime)}
        </span>
        <span className="grow" />
        {draft && (
          <>
            {draft.changed && <span className="unsaved">Unsaved changes</span>}
            <button className="primary small" disabled={!draft.changed || saving} onClick={() => save()} title="Save (Ctrl+S)">
              {saving ? 'Saving…' : 'Save'}
            </button>
            <button className="ghost bordered small" onClick={discard}>
              {draft.changed ? 'Discard' : 'Done'}
            </button>
          </>
        )}
        {git && !draft && (
          <button className="ghost bordered small" aria-pressed={!!changes} title={`${GIT_SAYS[git] ?? git} since the last commit`} onClick={() => void toggleChanges()}>
            {changes ? 'Show the file' : 'Show changes'}
          </button>
        )}
        {repo && git !== '?' && !draft && (
          <button className="ghost bordered small" title="The commits that changed this file, in the Changes tab" onClick={() => hub.openChanges(file.path, { history: file.path })}>
            History
          </button>
        )}
        {editable && !draft && !changes && (
          <button className="ghost bordered small" onClick={startEdit}>
            Edit
          </button>
        )}
        {(showsSource || draft) && (
          <button
            className="ghost bordered small"
            aria-pressed={wrap}
            onClick={() => {
              setWrap(!wrap);
              localStorage.setItem(WRAP_KEY, wrap ? '0' : '1');
            }}
          >
            {wrap ? 'No wrap' : 'Wrap lines'}
          </button>
        )}
        {canRender && !draft && (
          <button className="ghost bordered small" onClick={() => setSource(!source)}>
            {source ? (shape === 'csv' ? 'Show table' : shape ? 'Show tree' : 'Show rendered') : 'Show source'}
          </button>
        )}
        <button className="ghost bordered small" onClick={copyPath} title={file.path}>
          {copied ? 'Copied' : 'Copy path'}
        </button>
        <a className="small" href={file.url} target="_blank" rel="noreferrer">
          Open in new tab
        </a>
        <button className="ghost small close" onClick={onClose} aria-label="Close preview" title="Close preview">
          ×
        </button>
      </div>
      {problem && (
        <div className="preview-note problem" role="alert">
          {problem.text}
          {problem.conflict && (
            <>
              <button className="ghost bordered small" onClick={() => save(true)}>
                Overwrite it
              </button>
              <button className="ghost bordered small" onClick={() => setProblem(null)}>
                Keep editing
              </button>
            </>
          )}
        </div>
      )}
      {tree && !tree.ok && !draft && (
        <div className="preview-note">
          Shown as text, because it is not valid JSON: {tree.error} (line {lineCol(text!, tree.at).line}, column {lineCol(text!, tree.at).col}).
        </div>
      )}
      {clipped && !draft && text !== undefined && (
        <div className="preview-note">Showing the first {size(TEXT_PREVIEW_BYTES)} of this file.</div>
      )}
      <div
        className={`preview-body${media && !draft ? ' media' : ''}${draft || pdf || (file.kind === 'html' && !source) ? ' framed' : ''}`}
      >
        <PathContext.Provider value={openPath}>{body}</PathContext.Provider>
      </div>
    </div>
  );
}

// ---------- folder path ----------

interface Crumb {
  label: string;
  path: string;
}

/** The folders leading to `path`, each with the path that opens it. */
function crumbsOf(path: string): Crumb[] {
  const windows = /^[A-Za-z]:/.test(path) || path === '';
  if (windows) {
    const out: Crumb[] = [{ label: 'Drives', path: '' }];
    const parts = path.split('\\').filter(Boolean);
    let at = '';
    parts.forEach((p, i) => {
      at = i === 0 ? `${p}\\` : `${at}${at.endsWith('\\') ? '' : '\\'}${p}`;
      out.push({ label: p, path: at });
    });
    return out;
  }
  const out: Crumb[] = [{ label: '/', path: '/' }];
  let at = '';
  for (const p of path.split('/').filter(Boolean)) {
    at += `/${p}`;
    out.push({ label: p, path: at });
  }
  return out;
}

type SortBy = 'name' | 'size' | 'mtime';
interface Sort {
  by: SortBy;
  desc: boolean;
}

function loadSort(): Sort {
  try {
    const s = JSON.parse(localStorage.getItem(SORT_KEY) ?? '') as Sort;
    if (s.by === 'name' || s.by === 'size' || s.by === 'mtime') return { by: s.by, desc: !!s.desc };
  } catch {
    /* nothing saved */
  }
  return { by: 'name', desc: false };
}

/** Programs that run a file of a kind, by the end of its name. */
const RUN_WITH: Record<string, string> = { sh: 'bash', bash: 'bash', zsh: 'zsh', fish: 'fish', py: 'python3', js: 'node', mjs: 'node', cjs: 'node', ts: 'npx tsx', mts: 'npx tsx', rb: 'ruby', pl: 'perl', php: 'php', lua: 'lua', R: 'Rscript', jl: 'julia' };
const RUN_WINDOWS: Record<string, string> = { ps1: 'powershell -File', py: 'python' };
const RUNS_ITSELF = new Set(['exe', 'bat', 'cmd', 'com']);

/** The command that runs a file from its own folder; undefined for one that is not a program. */
function runLine(e: FsEntry, powershell: boolean): string | undefined {
  if (e.dir) return undefined;
  const windows = /^[A-Za-z]:|^\\\\/.test(e.path);
  const ext = /\.([^.]+)$/.exec(e.name)?.[1] ?? '';
  const plain = /^[\w.+@%-]+$/.test(e.name);
  // The command is read by the server's shell, which on Windows is Git Bash when it is installed.
  const name = plain ? e.name : powershell ? `'${e.name.replace(/'/g, "''")}'` : `'${e.name.replace(/'/g, `'\\''`)}'`;
  const itself = powershell ? (plain ? `.\\${e.name}` : `& ${name.replace("'", "'.\\")}`) : `./${name}`;
  const how = windows ? (RUNS_ITSELF.has(ext.toLowerCase()) ? '' : (RUN_WINDOWS[ext] ?? RUN_WITH[ext])) : e.exec ? '' : RUN_WITH[ext];
  return how === '' ? itself : how ? `${how} ${name}` : undefined;
}

const RUN_TAB = 'run';

export function FilesPane({ proj, tab, root, onRun }: { proj: string; tab: TabView; root: string; onRun: (cwd: string, text: string) => void }) {
  const c = useConn();
  const st = c.filesTab(proj, tab.id);
  const powershell = c.info?.shellKind === 'powershell';
  const [showHidden, setShowHidden] = useState(() => localStorage.getItem(HIDDEN_KEY) === '1');
  const [sort, setSort] = useState<Sort>(loadSort);
  const [filter, setFilter] = useState('');
  const [typed, setTyped] = useState<string | null>(null);
  const [width, setWidth] = useStoredWidth('lightshell.files.width', LIST_WIDTH);
  const entriesEl = useRef<HTMLDivElement>(null);
  const crumbsEl = useRef<HTMLDivElement>(null);
  /** Set when a folder was opened from the keyboard, so focus lands in the new listing. */
  const refocus = useRef(false);
  const needList = !st.list && c.status === 'online';
  /** A file action in progress: naming something new, renaming, or confirming a delete. */
  const [act, setAct] = useState<{ kind: 'create' | 'mkdir' | 'rename' | 'delete' | 'run'; path: string; name: string } | null>(null);
  const [uploading, setUploading] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!needList) return;
    conn.send({ type: 'fsList', proj, tab: tab.id });
    if (tab.file) conn.send({ type: 'fsOpen', proj, tab: tab.id, path: tab.file });
  }, [needList, proj, tab.id]);

  const list = st.list;
  const here = list?.path ?? tab.cwd;

  useEffect(() => {
    setFilter('');
    // Keep the end of a long path, the part that matters, in view.
    if (crumbsEl.current) crumbsEl.current.scrollLeft = crumbsEl.current.scrollWidth;
    if (refocus.current) {
      refocus.current = false;
      entriesEl.current?.querySelector<HTMLElement>('.entry')?.focus();
    }
  }, [here]);

  const go = (path: string) => {
    setTyped(null);
    conn.send({ type: 'fsList', proj, tab: tab.id, path });
  };
  const openFile = (path: string | null) => conn.send({ type: 'fsOpen', proj, tab: tab.id, path });
  const runAct = () => {
    if (!act) return;
    if (act.kind !== 'delete' && !act.name.trim()) return;
    if (act.kind === 'run') {
      onRun(here, act.name.trim());
      return setAct(null);
    }
    conn.send({ type: 'fsOp', proj, tab: tab.id, op: act.kind, path: act.path, name: act.kind === 'delete' ? undefined : act.name.trim() });
    setAct(null);
  };
  const upload = async (files: File[]) => {
    const dir = here;
    let n = 0;
    for (const f of files) {
      setUploading(`Uploading ${f.name} (${++n} of ${files.length})…`);
      const error = await conn.upload(dir, f);
      if (error) conn.fail(`${f.name}: ${error}`);
    }
    setUploading(null);
    conn.send({ type: 'fsList', proj, tab: tab.id, path: dir });
  };
  const nameForm = (label: string) =>
    act && (
      <form
        className="entry-act"
        onSubmit={(e) => {
          e.preventDefault();
          runAct();
        }}
      >
        <input
          autoFocus
          value={act.name}
          aria-label={label}
          placeholder={label}
          spellCheck={false}
          onChange={(e) => setAct({ ...act, name: e.target.value })}
          onFocus={(e) => {
            const dot = e.target.value.lastIndexOf('.');
            e.target.setSelectionRange(0, dot > 0 ? dot : e.target.value.length);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Escape') setAct(null);
          }}
        />
        <button className="primary small">{act.kind === 'rename' ? 'Rename' : 'Create'}</button>
        <button type="button" className="ghost small" onClick={() => setAct(null)}>
          Cancel
        </button>
      </form>
    );

  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const rows = (list?.entries ?? []).filter(
      (e) => (showHidden || !e.name.startsWith('.')) && (!needle || e.name.toLowerCase().includes(needle)),
    );
    const dir = sort.desc ? -1 : 1;
    return rows.sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1; // folders stay on top
      const byName = a.name.localeCompare(b.name, undefined, { numeric: true });
      if (sort.by === 'size' && !a.dir) return (a.size - b.size) * dir || byName;
      if (sort.by === 'mtime') return (a.mtime - b.mtime) * dir || byName;
      return byName * dir;
    });
  }, [list, showHidden, filter, sort]);

  const total = list?.entries.length ?? 0;
  const hiddenCount = (list?.entries ?? []).filter((e) => e.name.startsWith('.')).length;

  const sortBy = (by: SortBy) => {
    const next = { by, desc: sort.by === by ? !sort.desc : by !== 'name' };
    setSort(next);
    localStorage.setItem(SORT_KEY, JSON.stringify(next));
  };
  const arrow = (by: SortBy) => (sort.by === by ? (sort.desc ? ' ↓' : ' ↑') : '');

  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const rows = [...(entriesEl.current?.querySelectorAll<HTMLElement>('.entry') ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    let to = -1;
    if (e.key === 'ArrowDown') to = Math.min(rows.length - 1, at + 1);
    else if (e.key === 'ArrowUp') to = Math.max(0, at - 1);
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = rows.length - 1;
    else if ((e.key === 'Backspace' || e.key === 'ArrowLeft') && list && list.parent !== null) {
      e.preventDefault();
      refocus.current = true;
      go(list.parent);
      return;
    } else return;
    e.preventDefault();
    rows[to]?.focus();
  };

  const crumbs = crumbsOf(here);
  const wide = width >= DATE_COLUMN_FROM;
  const [cols, setCols] = useState(() => ({ size: storedCol('size'), date: storedCol('date') }));
  const colSize = cols.size ?? COLS.size.initial;
  const colDate = cols.date ?? (width >= ROOM_FOR_TIME ? DATE_WITH_TIME : COLS.date.initial);
  /** The handle at a column's left edge: dragging it left widens the column, a double click undoes that. */
  const grip = (which: keyof typeof COLS, now: number) => (
    <span
      className="col-grip"
      role="separator"
      aria-orientation="vertical"
      aria-label={`Width of the ${which === 'size' ? 'Size' : 'Modified'} column`}
      title="Drag to resize; double-click to reset"
      onPointerDown={(e) => {
        e.preventDefault();
        const el = e.currentTarget;
        const from = e.clientX;
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          /* the pointer is gone already */
        }
        let to = now;
        const move = (m: PointerEvent) => {
          to = Math.round(Math.min(COLS[which].max, Math.max(COLS[which].min, now + from - m.clientX)));
          setCols((c) => ({ ...c, [which]: to }));
        };
        const up = () => {
          el.removeEventListener('pointermove', move);
          el.removeEventListener('pointerup', up);
          el.removeEventListener('pointercancel', up);
          if (to !== now) localStorage.setItem(COLS[which].key, String(to));
        };
        el.addEventListener('pointermove', move);
        el.addEventListener('pointerup', up);
        el.addEventListener('pointercancel', up);
      }}
      onDoubleClick={() => {
        localStorage.removeItem(COLS[which].key);
        setCols((c) => ({ ...c, [which]: null }));
      }}
    />
  );

  return (
    <div className={`files${st.file || st.fileError ? ' has-file' : ''}`}>
      <div
        className={`files-list${wide ? ' wide' : ''}${dropping ? ' dropping' : ''}`}
        style={{ width, '--col-size': `${colSize}px`, '--col-date': `${colDate}px` } as CSSProperties}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          setDropping(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
        }}
        onDrop={(e) => {
          if (!e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          setDropping(false);
          const files = [...e.dataTransfer.files];
          if (files.length && here) void upload(files);
        }}
      >
        <div className="pathbar">
          <button
            className="ghost bordered small"
            disabled={!list || list.parent === null}
            onClick={() => list && list.parent !== null && go(list.parent)}
            title="Go to the folder above (Backspace)"
          >
            Up
          </button>
          <button className="ghost bordered small" onClick={() => go(root)} title={`Go to the project folder: ${root}`}>
            Project
          </button>
          <button className="ghost bordered small" onClick={() => go(here)} title="Read the folder again">
            Refresh
          </button>
          <span className="grow" />
          <button
            className="ghost bordered small"
            onClick={() => setTyped(typed === null ? here : null)}
            aria-pressed={typed !== null}
            title="Type or paste a folder path"
          >
            {typed === null ? 'Edit path' : 'Cancel'}
          </button>
        </div>
        {typed === null ? (
          <div className="crumbs" ref={crumbsEl} aria-label="Folder path">
            {crumbs.map((cr, i) => (
              <span key={cr.path} className="crumb-wrap">
                {i > 0 && (
                  <span className="crumb-sep" aria-hidden="true">
                    ›
                  </span>
                )}
                <button
                  className={`crumb${i === crumbs.length - 1 ? ' last' : ''}`}
                  onClick={() => go(cr.path)}
                  title={cr.path || 'All drives'}
                >
                  {cr.label}
                </button>
              </span>
            ))}
          </div>
        ) : (
          <form
            className="path-edit"
            onSubmit={(e) => {
              e.preventDefault();
              go(typed);
            }}
          >
            <input
              autoFocus
              value={typed}
              aria-label="Folder path on the server"
              placeholder="Folder path on the server"
              spellCheck={false}
              onChange={(e) => setTyped(e.target.value)}
              onFocus={(e) => e.target.select()}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setTyped(null);
              }}
            />
            <button className="primary small">Go</button>
          </form>
        )}
        <div className="pathbar file-actions">
          <button className="ghost bordered small" disabled={!list || !here} onClick={() => setAct({ kind: 'create', path: here, name: '' })}>
            New file
          </button>
          <button className="ghost bordered small" disabled={!list || !here} onClick={() => setAct({ kind: 'mkdir', path: here, name: '' })}>
            New folder
          </button>
          <button className="ghost bordered small" disabled={!list || !here || !!uploading} onClick={() => picker.current?.click()} title="Send files from this computer to this folder; you can also drop them on the list">
            Upload
          </button>
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = '';
              if (files.length) void upload(files);
            }}
          />
          {uploading && <span className="muted">{uploading}</span>}
        </div>
        <div className="filter">
          <input
            type="search"
            value={filter}
            placeholder="Filter this folder"
            aria-label="Filter this folder by name"
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setFilter('');
              else if (e.key === 'ArrowDown' || e.key === 'Enter') {
                e.preventDefault();
                entriesEl.current?.querySelector<HTMLElement>('.entry')?.focus();
              }
            }}
          />
        </div>
        {list?.error && (
          <div className="msg error" role="alert">
            Could not open {list.error}
          </div>
        )}
        <div className="cols">
          <button className="col-name" onClick={() => sortBy('name')} title="Sort by name">
            Name{arrow('name')}
          </button>
          <div className="col-size">
            {grip('size', colSize)}
            <button onClick={() => sortBy('size')} title="Sort by size">
              Size{arrow('size')}
            </button>
          </div>
          <div className="col-date">
            {grip('date', colDate)}
            <button onClick={() => sortBy('mtime')} title="Sort by date modified">
              Modified{arrow('mtime')}
            </button>
          </div>
        </div>
        <div className="entries" role="list" ref={entriesEl} onKeyDown={onListKey}>
          {!list && <div className="hint">Loading…</div>}
          {list && shown.length === 0 && (
            <div className="hint">
              {filter.trim()
                ? `Nothing here matches “${filter.trim()}”.`
                : total
                  ? 'Only hidden files here. Turn on “Show hidden files” below to see them.'
                  : 'This folder is empty.'}
            </div>
          )}
          {act && (act.kind === 'create' || act.kind === 'mkdir') && nameForm(act.kind === 'mkdir' ? 'Name of the new folder' : 'Name of the new file')}
          {shown.map((e) =>
            act && act.path === e.path && act.kind === 'rename' ? (
              <div key={e.path} role="listitem">
                {nameForm(`New name for ${e.name}`)}
              </div>
            ) : act && act.path === e.path && act.kind === 'run' ? (
              <form
                key={e.path}
                role="listitem"
                className="entry-act entry-run"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  runAct();
                }}
              >
                <span className="run-say">Run in the “{RUN_TAB}” shell tab:</span>
                <input
                  autoFocus
                  className="mono"
                  value={act.name}
                  aria-label={`Command that runs ${e.name}`}
                  spellCheck={false}
                  autoCapitalize="off"
                  onChange={(ev) => setAct({ ...act, name: ev.target.value })}
                  onFocus={(ev) => ev.target.setSelectionRange(ev.target.value.length, ev.target.value.length)}
                  onKeyDown={(ev) => {
                    ev.stopPropagation();
                    if (ev.key === 'Escape') setAct(null);
                  }}
                />
                <button className="primary small" disabled={!act.name.trim()}>
                  Run
                </button>
                <button type="button" className="ghost small" onClick={() => setAct(null)}>
                  Cancel
                </button>
              </form>
            ) : act && act.path === e.path && act.kind === 'delete' ? (
              <div key={e.path} role="listitem" className="entry-act">
                <span className="grow">
                  Delete “{e.name}”{e.dir ? ' and everything in it' : ''}? This cannot be undone.
                </span>
                <button className="danger small" onClick={runAct}>
                  Delete
                </button>
                <button className="ghost small" autoFocus onClick={() => setAct(null)}>
                  Cancel
                </button>
              </div>
            ) : (
            <div key={e.path} role="listitem" className="entry-row">
            <button
              className={`entry${e.dir ? ' dir' : ''}${st.file?.path === e.path ? ' current' : ''}`}
              onClick={() => (e.dir ? go(e.path) : openFile(e.path))}
              onKeyDown={(ev) => {
                if (e.dir && (ev.key === 'Enter' || ev.key === 'ArrowRight')) refocus.current = true;
                if (e.dir && ev.key === 'ArrowRight') {
                  ev.preventDefault();
                  go(e.path);
                }
              }}
              title={`${e.path}${e.mtime ? `\nModified ${when(e.mtime)}` : ''}`}
            >
              <Icon kind={iconOf(e)} />
              <span className="entry-name">{e.name}</span>
              {e.git && (
                <span className={`st st-${e.git === '?' ? 'new' : e.git}`} title={e.dir ? 'Has uncommitted changes inside' : `${GIT_SAYS[e.git] ?? e.git} since the last commit`}>
                  {e.dir ? '●' : e.git === '?' ? 'N' : e.git}
                </span>
              )}
              <span className="entry-size">{e.dir ? '' : size(e.size)}</span>
              <span className="entry-date">{colDate >= TIME_FROM ? longWhen(e.mtime) : shortWhen(e.mtime)}</span>
            </button>
              <span className="entry-tools">
                {runLine(e, powershell) && (
                  <button title={`Run ${e.name} in a shell tab; you see the command first`} aria-label={`Run ${e.name}`} onClick={() => setAct({ kind: 'run', path: e.path, name: runLine(e, powershell)! })}>
                    ▶ Run
                  </button>
                )}
                <button title={`Rename ${e.name}`} aria-label={`Rename ${e.name}`} onClick={() => setAct({ kind: 'rename', path: e.path, name: e.name })}>
                  Rename
                </button>
                <button title={`Delete ${e.name}`} aria-label={`Delete ${e.name}`} onClick={() => setAct({ kind: 'delete', path: e.path, name: e.name })}>
                  Delete
                </button>
              </span>
            </div>
            ),
          )}
          {list?.truncated && <div className="hint">This folder has more entries than can be shown.</div>}
        </div>
        <div className="files-foot">
          <span>
            {filter.trim() ? `${shown.length} of ${total}` : shown.length} {total === 1 ? 'item' : 'items'}
          </span>
          <span className="grow" />
          <label>
            <input
              type="checkbox"
              checked={showHidden}
              onChange={(e) => {
                setShowHidden(e.target.checked);
                localStorage.setItem(HIDDEN_KEY, e.target.checked ? '1' : '0');
              }}
            />
            Show hidden files{hiddenCount > 0 ? ` (${hiddenCount})` : ''}
          </label>
        </div>
      </div>
      <Splitter
        width={width}
        onChange={setWidth}
        min={220}
        keepRight={260}
        initial={LIST_WIDTH}
        label="Resize the file list"
      />
      <div className="files-preview">
        {st.fileError && (
          <div className="msg error" role="alert">
            Could not open the file: {st.fileError}
          </div>
        )}
        {st.file ? (
          <Preview
            key={st.file.path}
            file={st.file}
            proj={proj}
            tab={tab.id}
            saved={st.saved}
            onClose={() => openFile(null)}
            repo={!!st.list?.repo}
            git={st.list?.entries.find((e) => e.path === st.file!.path)?.git}
          />
        ) : (
          !st.fileError && (
            <div className="hint center-hint">
              Choose a file to preview it.
              <br />
              Arrow keys move through the list, Enter opens, Backspace goes up a folder.
            </div>
          )
        )}
      </div>
    </div>
  );
}
