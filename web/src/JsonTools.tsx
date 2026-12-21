// JSON files in the Files tab: a tree that folds and unfolds, for looking and, beside the
// editor, for changing values, names and entries without minding the brackets and commas.

import { useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * A parsed value. Numbers keep the text they were written with, and objects their entries in
 * order (also two of one name), so writing the tree out changes nothing that was not edited.
 */
export type J = (
  | { t: 'o'; e: [string, J][]; /** Where each name is in the text. */ ks?: Span[] }
  | { t: 'a'; e: J[] }
  | { t: 's'; v: string }
  | { t: 'n'; raw: string }
  | { t: 'b'; v: boolean }
  | { t: 'z' }
) & { /** Where the value is in the text it was read from. */ at?: Span };
type Span = [from: number, to: number];

export type Parsed = { ok: true; node: J } | { ok: false; error: string; at: number };

class Bad extends Error {
  constructor(
    message: string,
    public at: number,
  ) {
    super(message);
  }
}

const MAX_DEPTH = 500;

export function parseJson(text: string): Parsed {
  let i = 0;
  const space = () => {
    while (i < text.length && (text[i] === ' ' || text[i] === '\n' || text[i] === '\t' || text[i] === '\r')) i++;
  };
  const string = (): string => {
    const from = i++;
    for (;;) {
      if (i >= text.length) throw new Bad('this text has no closing "', from);
      const c = text[i];
      if (c === '"') break;
      if (c === '\n') throw new Bad('a line ends inside this text; write \\n for a new line', from);
      i += c === '\\' ? 2 : 1;
    }
    i++;
    try {
      return JSON.parse(text.slice(from, i)) as string;
    } catch {
      throw new Bad('this text has a \\ that does not begin a known escape, or a character that needs one', from);
    }
  };
  const value = (depth: number): J => {
    space();
    const from = i;
    const node = bare(depth);
    node.at = [from, i];
    return node;
  };
  const bare = (depth: number): J => {
    if (depth > MAX_DEPTH) throw new Bad('this is nested too deep to read', i);
    space();
    const c = text[i];
    if (c === undefined) throw new Bad('a value is missing at the end', i);
    if (c === '{') {
      i++;
      const e: [string, J][] = [];
      const ks: Span[] = [];
      space();
      if (text[i] === '}') return i++, { t: 'o', e, ks };
      for (;;) {
        space();
        if (text[i] !== '"') throw new Bad(text[i] === '}' ? 'there is a comma before this } with nothing after it' : 'a name in "quotes" is expected here', i);
        const named = i;
        const key = string();
        ks.push([named, i]);
        space();
        if (text[i] !== ':') throw new Bad('a : is expected after the name', i);
        i++;
        e.push([key, value(depth + 1)]);
        space();
        if (text[i] === ',') i++;
        else if (text[i] === '}') return i++, { t: 'o', e, ks };
        else throw new Bad(i >= text.length ? 'a } is missing at the end' : 'a , or } is expected here', i);
      }
    }
    if (c === '[') {
      i++;
      const e: J[] = [];
      space();
      if (text[i] === ']') return i++, { t: 'a', e };
      for (;;) {
        space();
        if (text[i] === ']') throw new Bad('there is a comma before this ] with nothing after it', i);
        e.push(value(depth + 1));
        space();
        if (text[i] === ',') i++;
        else if (text[i] === ']') return i++, { t: 'a', e };
        else throw new Bad(i >= text.length ? 'a ] is missing at the end' : 'a , or ] is expected here', i);
      }
    }
    if (c === '"') return { t: 's', v: string() };
    const word = /^(?:true|false|null)(?![\w$])/.exec(text.slice(i, i + 6));
    if (word) {
      i += word[0].length;
      return word[0] === 'null' ? { t: 'z' } : { t: 'b', v: word[0] === 'true' };
    }
    const num = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i, i + 400));
    if (num && !/[\w.$]/.test(text[i + num[0].length] ?? '')) {
      i += num[0].length;
      return { t: 'n', raw: num[0] };
    }
    throw new Bad(c === "'" ? 'text goes in "double quotes"' : c === '/' ? 'JSON has no comments' : 'a value is expected here', i);
  };
  try {
    const node = value(0);
    space();
    if (i < text.length) throw new Bad('the value ended before this', i);
    return { ok: true, node };
  } catch (err) {
    if (err instanceof Bad) return { ok: false, error: err.message, at: Math.min(err.at, text.length) };
    throw err;
  }
}

/** Writes a tree out; with no indent, on one line. */
export function writeJson(node: J, indent: string, at = ''): string {
  if (node.t === 's') return JSON.stringify(node.v);
  if (node.t === 'n') return node.raw;
  if (node.t === 'b') return String(node.v);
  if (node.t === 'z') return 'null';
  const [open, close] = node.t === 'o' ? '{}' : '[]';
  if (!node.e.length) return open + close;
  const inner = at + indent;
  const parts = node.t === 'o' ? node.e.map(([k, v]) => `${JSON.stringify(k)}:${indent ? ' ' : ''}${writeJson(v, indent, inner)}`) : node.e.map((v) => writeJson(v, indent, inner));
  return indent ? `${open}\n${inner}${parts.join(`,\n${inner}`)}\n${at}${close}` : open + parts.join(',') + close;
}

/** What a file is indented with: that of its first indented line, or two spaces. */
export function indentOf(text: string): string {
  return /\n([ \t]+)\S/.exec(text)?.[1] ?? '  ';
}

/** Line and column of a place in the text, counted from one. */
export function lineCol(text: string, at: number): { line: number; col: number } {
  const before = text.slice(0, at);
  const line = before.split('\n').length;
  return { line, col: at - before.lastIndexOf('\n') };
}

// ---------- changing a tree ----------

type Path = number[];

const kids = (n: J): J[] => (n.t === 'o' ? n.e.map((x) => x[1]) : n.t === 'a' ? n.e : []);

/** A change asked for in the tree. `rename` and `remove` name an entry by its path, `add` the object or list that gets one more. */
export type Edit = { op: 'set'; path: Path; node: J } | { op: 'rename'; path: Path; name: string } | { op: 'remove'; path: Path } | { op: 'add'; path: Path; name: string };

const nodeAt = (root: J, path: Path): J => path.reduce((n, i) => kids(n)[i], root);

/** The spaces a line begins with. */
function lineIndent(text: string, at: number): string {
  const from = text.lastIndexOf('\n', at - 1) + 1;
  return /^[ \t]*/.exec(text.slice(from, at))![0];
}

/**
 * The change as one replacement in the text the tree was read from: only that place is written,
 * so the rest of the file keeps its spacing and its order, and a diff shows what was edited.
 */
export function editText(text: string, root: J, edit: Edit, indent: string): { from: number; to: number; insert: string } {
  const node = nodeAt(root, edit.path);
  const [from, to] = node.at!;
  if (edit.op === 'set') return { from, to, insert: writeJson(edit.node, indent, lineIndent(text, from)) };
  if (edit.op === 'add') {
    const list = kids(node);
    const entry = (node.t === 'o' ? `${JSON.stringify(edit.name)}: ` : '') + '""';
    if (!list.length) {
      const at = lineIndent(text, from);
      const [open, close] = node.t === 'o' ? '{}' : '[]';
      return { from, to, insert: indent ? `${open}\n${at}${indent}${entry}\n${at}${close}` : open + entry + close };
    }
    // As the entries before it are set: each on a line of its own, or all on one.
    const first = node.t === 'o' ? node.ks![0][0] : list[0].at![0];
    const lines = text.slice(from, first).includes('\n');
    const end = list[list.length - 1].at![1];
    return { from: end, to: end, insert: lines ? `,\n${lineIndent(text, first)}${entry}` : `, ${entry}` };
  }
  const i = edit.path[edit.path.length - 1];
  const parent = nodeAt(root, edit.path.slice(0, -1));
  if (edit.op === 'rename') {
    const [a, b] = (parent as Extract<J, { t: 'o' }>).ks![i];
    return { from: a, to: b, insert: JSON.stringify(edit.name) };
  }
  const list = kids(parent);
  const start = (k: number) => (parent.t === 'o' ? parent.ks![k][0] : list[k].at![0]);
  // With its comma: the one after it, or for the last entry the one before.
  if (i + 1 < list.length) return { from: start(i), to: start(i + 1), insert: '' };
  if (i > 0) return { from: list[i - 1].at![1], to, insert: '' };
  return { from: parent.at![0] + 1, to: parent.at![1] - 1, insert: '' };
}

/** What was typed for a value: JSON when it is JSON (a number, true, null, "text", [..], {..}), else the text itself. */
function typed(text: string): J {
  const p = parseJson(text);
  return p.ok ? p.node : { t: 's', v: text };
}

/** How a value is put in the box to be changed: text without its quotes, unless it would then read as something else. */
function shown(n: J): string {
  if (n.t !== 's') return writeJson(n, '');
  return !n.v || /^\s|\s$|[\n\t\\"]/.test(n.v) || parseJson(n.v).ok ? JSON.stringify(n.v) : n.v;
}

// ---------- the tree ----------

/** Entries of one object or array drawn at first; the rest come on asking. */
const PAGE = 200;

function Box({ start, label, onDone }: { start: string; label: string; onDone: (text: string | null) => void }) {
  const [text, setText] = useState(start);
  const done = useRef(false);
  const finish = (t: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(t);
  };
  return (
    <input
      className="json-box"
      autoFocus
      value={text}
      aria-label={label}
      spellCheck={false}
      size={Math.max(4, Math.min(60, text.length + 1))}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => finish(text)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(text);
        else if (e.key === 'Escape') finish(null);
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    />
  );
}

/**
 * The tree of a JSON value. Objects and arrays fold with a click on their line.
 * With `onChange` values and names can be changed, and entries added and removed.
 */
export function JsonTree({ root, onChange }: { root: J; onChange?: (edit: Edit) => void }) {
  /** Lines folded or unfolded by hand; the others follow `depth`. */
  const [turned, setTurned] = useState<Map<string, boolean>>(new Map());
  /** How deep the tree is open where nothing was turned by hand. */
  const [depth, setDepth] = useState(2);
  const [more, setMore] = useState<Map<string, number>>(new Map());
  const [edit, setEdit] = useState<{ at: string; name?: boolean } | null>(null);

  const isOpen = (id: string, level: number, n: J) => turned.get(id) ?? (level < depth && kids(n).length <= PAGE);
  const turn = (id: string, to: boolean) => setTurned((m) => new Map(m).set(id, to));
  const all = (to: number) => {
    setTurned(new Map());
    setDepth(to);
  };

  const rows: ReactNode[] = [];
  const draw = (n: J, path: Path, level: number, name: ReactNode, removable: boolean) => {
    const id = path.join('/');
    const nest = n.t === 'o' || n.t === 'a';
    const count = kids(n).length;
    const open = nest && count > 0 && isOpen(id, level, n);
    const editing = edit?.at === id && !edit.name;
    rows.push(
      <div className={`json-row${nest && count ? ' folds' : ''}`} key={id} style={{ paddingLeft: 4 + level * 16 }} role="treeitem" aria-level={level + 1} aria-expanded={nest && count ? open : undefined}>
        {nest && count ? (
          <button className="json-fold" aria-label={open ? 'Fold' : 'Unfold'} onClick={() => turn(id, !open)}>
            {open ? '▾' : '▸'}
          </button>
        ) : (
          <span className="json-fold" />
        )}
        {name}
        {editing ? (
          <Box
            start={shown(n)}
            label="Value"
            onDone={(text) => {
              setEdit(null);
              if (text !== null && text !== shown(n)) onChange?.({ op: 'set', path, node: typed(text) });
            }}
          />
        ) : nest ? (
          <span className="json-sum" onClick={count ? () => turn(id, !open) : undefined}>
            {n.t === 'o' ? (open ? '{' : count ? '{…}' : '{}') : open ? '[' : count ? '[…]' : '[]'}
            {!open && count > 0 && <span className="json-count">{n.t === 'o' ? (count === 1 ? '1 name' : `${count} names`) : count === 1 ? '1 item' : `${count} items`}</span>}
          </span>
        ) : (
          <span
            className={`json-val ${n.t}${onChange ? ' can' : ''}`}
            title={onChange ? 'Click to change' : undefined}
            onClick={onChange ? () => setEdit({ at: id }) : undefined}
          >
            {writeJson(n, '')}
          </span>
        )}
        {onChange && !editing && (
          <span className="json-acts">
            {nest && (
              <>
                <button
                  title={n.t === 'o' ? 'Add a name to this object' : 'Add an item to this list'}
                  onClick={() => {
                    let fresh = 'name';
                    if (n.t === 'o') for (let k = 2; n.e.some((x) => x[0] === fresh); k++) fresh = `name${k}`;
                    onChange?.({ op: 'add', path, name: fresh });
                    turn(id, true);
                    setMore((m) => new Map(m).set(id, count + 1));
                    setEdit({ at: [...path, count].join('/'), name: n.t === 'o' });
                  }}
                >
                  + Add
                </button>
                <button title="Write this value anew, as JSON" onClick={() => setEdit({ at: id })}>
                  Edit
                </button>
              </>
            )}
            {removable && (
              <button title="Remove this entry" aria-label="Remove this entry" onClick={() => onChange?.({ op: 'remove', path })}>
                ×
              </button>
            )}
          </span>
        )}
      </div>,
    );
    if (!open) return;
    const upTo = Math.max(PAGE, more.get(id) ?? 0);
    const list = kids(n);
    for (let i = 0; i < Math.min(list.length, upTo); i++) {
      const at = [...path, i];
      const key = at.join('/');
      let label: ReactNode;
      if (n.t === 'a') label = <span className="json-index">{i}</span>;
      else if (edit?.at === key && edit.name) {
        label = (
          <Box
            start={n.e[i][0]}
            label="Name"
            onDone={(text) => {
              // A name just added goes on to its value.
              const was = list[i];
              const fresh = was.t === 's' && !was.v;
              setEdit(text !== null && fresh ? { at: key } : null);
              if (text !== null && text !== n.e[i][0]) onChange?.({ op: 'rename', path: at, name: text });
            }}
          />
        );
      } else {
        const text = n.e[i][0];
        label = (
          <span className={`json-key${onChange ? ' can' : ''}`} title={onChange ? 'Click to rename' : undefined} onClick={onChange ? () => setEdit({ at: key, name: true }) : undefined}>
            {/^[A-Za-z_$][\w$-]*$/.test(text) ? text : JSON.stringify(text)}
          </span>
        );
      }
      draw(
        list[i],
        at,
        level + 1,
        <>
          {label}
          <span className="json-colon">:</span>
        </>,
        true,
      );
    }
    if (list.length > upTo) {
      rows.push(
        <div className="json-row" key={`${id}/more`} style={{ paddingLeft: 4 + (level + 1) * 16 }}>
          <span className="json-fold" />
          <button className="link" onClick={() => setMore((m) => new Map(m).set(id, upTo + PAGE * 5))}>
            Show more of the {(list.length - upTo).toLocaleString()} that follow
          </button>
        </div>,
      );
    }
    rows.push(
      <div className="json-row json-close" key={`${id}/end`} style={{ paddingLeft: 4 + level * 16 }}>
        <span className="json-fold" />
        {n.t === 'o' ? '}' : ']'}
      </div>,
    );
  };
  draw(root, [], 0, null, false);

  const nested = kids(root).some((k) => kids(k).length > 0);
  return (
    <div className="json-tree">
      {nested && (
        <div className="json-bar">
          <button className="ghost bordered small" onClick={() => all(Infinity)}>
            Unfold all
          </button>
          <button className="ghost bordered small" onClick={() => all(1)}>
            Fold all
          </button>
        </div>
      )}
      <div role="tree" aria-label="JSON">
        {rows}
      </div>
    </div>
  );
}

// ---------- beside the editor ----------

/** The tree of the text being edited: it follows the typing, and what is changed in it is written into the text. */
export function JsonSide({ text, onSplice, onGoto }: { text: string; onSplice: (from: number, to: number, insert: string) => void; onGoto: (at: number) => void }) {
  // Reading a large file at every key would make typing drag.
  const [slow, setSlow] = useState(text);
  useEffect(() => {
    if (text.length < 100_000) return setSlow(text);
    const t = setTimeout(() => setSlow(text), 300);
    return () => clearTimeout(t);
  }, [text]);
  const now = text.length < 100_000 ? text : slow;
  const parsed = useRef<{ text: string; p: Parsed } | null>(null);
  if (parsed.current?.text !== now) parsed.current = { text: now, p: parseJson(now) };
  const p = parsed.current.p;
  /** The last tree that could be read, shown under the fault until the text is whole again. */
  const good = useRef<J | null>(null);
  if (p.ok) good.current = p.node;
  const write = (indent: string) => (node: J) => onSplice(0, text.length, writeJson(node, indent) + (text.endsWith('\n') ? '\n' : ''));
  const where = p.ok ? null : lineCol(now, p.at);

  return (
    <div className="editor-preview json-side" aria-label="Tree">
      <div className="json-tools">
        {p.ok ? (
          <>
            <span className="json-ok">Valid JSON</span>
            <span className="grow" />
            <button className="ghost bordered small" title="Write it out again, one entry to a line" onClick={() => write(indentOf(text))(p.node)}>
              Format
            </button>
            <button className="ghost bordered small" title="Write it on one line, without spaces" onClick={() => write('')(p.node)}>
              Minify
            </button>
          </>
        ) : !now.trim() ? (
          <span className="muted">Nothing here yet. JSON starts with a value: {'{ }'} or [ ].</span>
        ) : (
          <span className="json-bad" role="alert">
            Not valid JSON: {p.error}{' '}
            <button className="link" onClick={() => onGoto(p.at)}>
              line {where!.line}, column {where!.col}
            </button>
          </span>
        )}
      </div>
      {p.ok ? (
        <JsonTree
          root={p.node}
          // The tree may be a moment behind the text of a large file: then its places are not the text's.
          onChange={(edit) => {
            if (now !== text) return;
            const { from, to, insert } = editText(text, p.node, edit, indentOf(text));
            onSplice(from, to, insert);
          }}
        />
      ) : (
        good.current && (
          <div className="json-stale" title="As it was before the fault">
            <JsonTree root={good.current} />
          </div>
        )
      )}
    </div>
  );
}
