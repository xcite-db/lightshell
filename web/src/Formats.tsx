// What the Files tab knows about kinds of file beyond plain text: source code in colour,
// tables for CSV, and the folding tree for YAML, TOML and JSON Lines.
//
// The libraries that read these (highlight.js, yaml, smol-toml) are large, and most sessions
// never open such a file: each is fetched the first time it is needed.

import { useEffect, useMemo, useState } from 'react';
import { JsonTree, parseJson, type J } from './JsonTools.tsx';

// ---------- which file is what ----------

export type Shape = 'json' | 'yaml' | 'toml' | 'jsonl' | 'csv';

const ext = (name: string): string => /\.([^.\\/]+)$/.exec(name)?.[1].toLowerCase() ?? '';

/** The structure a text file's name promises, shown as a tree or a table. */
export function shapeOf(name: string): Shape | undefined {
  const e = ext(name);
  return e === 'json' ? 'json' : e === 'yaml' || e === 'yml' ? 'yaml' : e === 'toml' ? 'toml' : e === 'jsonl' || e === 'ndjson' ? 'jsonl' : e === 'csv' || e === 'tsv' ? 'csv' : undefined;
}

export const SHAPE_NAME: Record<Shape, string> = { json: 'JSON', yaml: 'YAML', toml: 'TOML', jsonl: 'JSON Lines', csv: 'CSV' };

const LANG: Record<string, string> = {};
for (const [lang, exts] of Object.entries({
  typescript: 'ts tsx mts cts',
  javascript: 'js jsx mjs cjs',
  json: 'json jsonl ndjson webmanifest map',
  python: 'py pyi pyw',
  rust: 'rs',
  go: 'go',
  c: 'c h',
  cpp: 'cpp cc cxx hpp hh hxx',
  csharp: 'cs',
  java: 'java',
  kotlin: 'kt kts',
  ruby: 'rb',
  php: 'php',
  bash: 'sh bash zsh',
  yaml: 'yml yaml',
  ini: 'toml ini cfg conf env properties',
  xml: 'xml svg html htm xhtml vue',
  css: 'css',
  scss: 'scss',
  less: 'less',
  sql: 'sql',
  lua: 'lua',
  swift: 'swift',
  markdown: 'md markdown',
  diff: 'diff patch',
  makefile: 'mk',
  r: 'r',
  perl: 'pl pm',
  graphql: 'graphql gql',
})) {
  for (const e of exts.split(' ')) LANG[e] = lang;
}

/** The language a file is coloured as, for those that are known. */
export function langOf(name: string): string | undefined {
  const base = name.split(/[\\/]/).pop() ?? name;
  if (/^(GNU)?[Mm]akefile$/.test(base)) return 'makefile';
  if (/^\.(env(\..*)?|npmrc|editorconfig|gitconfig)$/.test(base)) return 'ini';
  if (/^\.(bashrc|bash_profile|profile|zshrc)$/.test(base)) return 'bash';
  return LANG[ext(base)];
}

// ---------- source code in colour ----------

/** Longer text is shown plain: colouring it would hold the page up. */
const COLOUR_MAX_CHARS = 400_000;

let hljs: Promise<{ highlight: (code: string, o: { language: string; ignoreIllegals: boolean }) => { value: string } }> | undefined;

/** A file's text, in colour when its language is known. */
export function Code({ text, name, wrap }: { text: string; name: string; wrap: boolean }) {
  const lang = text.length <= COLOUR_MAX_CHARS ? langOf(name) : undefined;
  const [done, setDone] = useState<{ text: string; html: string } | null>(null);
  useEffect(() => {
    if (!lang) return;
    let gone = false;
    hljs ??= import('highlight.js/lib/common').then((m) => m.default);
    hljs
      // Its output is the text with every & and < written out, between spans of its own.
      .then((h) => !gone && setDone({ text, html: h.highlight(text, { language: lang, ignoreIllegals: true }).value }))
      // Plain text is still the file.
      .catch(() => undefined);
    return () => {
      gone = true;
    };
  }, [text, lang]);
  const cls = `source${wrap ? ' wrap' : ''}`;
  if (lang && done?.text === text) return <pre className={`${cls} hl`} dangerouslySetInnerHTML={{ __html: done.html }} />;
  return <pre className={cls}>{text}</pre>;
}

// ---------- trees: YAML, TOML, JSON Lines ----------

type Tree = { ok: true; node: J } | { ok: false; error: string };

/** A value as a library read it, as the tree draws values. */
function toNode(v: unknown, depth = 0): J {
  if (depth > 400) return { t: 's', v: '…' };
  if (v === null || v === undefined) return { t: 'z' };
  if (typeof v === 'string') return { t: 's', v };
  if (typeof v === 'boolean') return { t: 'b', v };
  if (typeof v === 'number' || typeof v === 'bigint') return { t: 'n', raw: String(v) };
  // A date, in TOML a time too: as it would be written.
  if (v instanceof Date) return { t: 's', v: Number.isNaN(v.getTime()) ? String(v) : v.toISOString() };
  if (Array.isArray(v)) return { t: 'a', e: v.map((x) => toNode(x, depth + 1)) };
  if (v instanceof Map) return { t: 'o', e: [...v].map(([k, x]) => [typeof k === 'string' ? k : JSON.stringify(k), toNode(x, depth + 1)]) };
  if (v instanceof Set) return { t: 'a', e: [...v].map((x) => toNode(x, depth + 1)) };
  if (typeof v === 'object') return { t: 'o', e: Object.entries(v).map(([k, x]) => [k, toNode(x, depth + 1)]) };
  return { t: 's', v: String(v) };
}

const firstLine = (err: unknown): string => String((err as Error)?.message ?? err).split('\n')[0];

export async function readTree(shape: Shape, text: string): Promise<Tree> {
  if (shape === 'json') {
    const p = parseJson(text);
    return p.ok ? p : { ok: false, error: p.error };
  }
  if (shape === 'jsonl') {
    const items: J[] = [];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      const p = parseJson(lines[i]);
      if (!p.ok) return { ok: false, error: `line ${i + 1}: ${p.error}` };
      items.push(p.node);
    }
    return { ok: true, node: { t: 'a', e: items } };
  }
  try {
    if (shape === 'toml') return { ok: true, node: toNode((await import('smol-toml')).parse(text, { integersAsBigInt: 'asNeeded' })) };
    const docs = (await import('yaml')).parseAllDocuments(text);
    for (const d of docs) if (d.errors.length) return { ok: false, error: firstLine(d.errors[0]) };
    const values = docs.map((d) => d.toJS() as unknown);
    // A file is nearly always one document; several are shown as a list of them.
    return { ok: true, node: toNode(values.length === 1 ? values[0] : values) };
  } catch (err) {
    return { ok: false, error: firstLine(err) };
  }
}

/** The tree of a text; undefined while it is being read. `wait` holds off while typing. */
function useTree(shape: Shape, text: string, wait = 0): Tree | undefined {
  const [state, setState] = useState<{ text: string; tree: Tree }>();
  useEffect(() => {
    let gone = false;
    const t = setTimeout(() => void readTree(shape, text).then((tree) => !gone && setState({ text, tree })), wait);
    return () => {
      gone = true;
      clearTimeout(t);
    };
  }, [shape, text, wait]);
  return wait ? state?.tree : state?.text === text ? state.tree : undefined;
}

// ---------- tables: CSV ----------

/** Rows of fields, with "quoted" fields that may hold the separator, new lines, and "" for a quote. */
export function parseCsv(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    let field = '';
    if (text[i] === '"') {
      i++;
      for (;;) {
        const q = text.indexOf('"', i);
        if (q < 0) {
          field += text.slice(i);
          i = n;
          break;
        }
        field += text.slice(i, q);
        i = q + 1;
        if (text[i] !== '"') break;
        field += '"';
        i++;
      }
    }
    // What follows a closing quote up to the separator belongs to the field, as spreadsheets take it.
    let end = i;
    while (end < n && text[end] !== sep && text[end] !== '\n' && text[end] !== '\r') end++;
    field += text.slice(i, end);
    row.push(field);
    i = end;
    if (text[i] === sep) {
      i++;
      // A separator at the very end leaves one more, empty, field.
      if (i >= n) row.push('');
      continue;
    }
    if (text[i] === '\r') i++;
    if (text[i] === '\n') i++;
    rows.push(row);
    row = [];
  }
  if (row.length) rows.push(row);
  return rows;
}

/** What separates the fields: a tab in .tsv files, else whichever of , ; and tab the first line has most of. */
function separatorOf(name: string, text: string): string {
  if (ext(name) === 'tsv') return '\t';
  const first = text.slice(0, 20_000).split('\n')[0].replace(/"[^"]*"/g, '');
  let best = ',';
  for (const c of [';', '\t', '|']) if (first.split(c).length > first.split(best).length) best = c;
  return best;
}

const NUMBER = /^\s*[-+]?(\d[\d,]*\.?\d*|\.\d+)([eE][-+]?\d+)?\s*%?\s*$/;
const numberOf = (s: string): number => Number(s.replace(/[,%\s]/g, ''));

/** Rows drawn at first; the rest come on asking. */
const ROWS = 500;

/** A CSV file as a table. The first row names the columns; a click on a name sorts by it. */
export function CsvTable({ text, name }: { text: string; name: string }) {
  const rows = useMemo(() => parseCsv(text, separatorOf(name, text)), [text, name]);
  const [sort, setSort] = useState<{ col: number; down: boolean } | null>(null);
  const [upTo, setUpTo] = useState(ROWS);
  const head = rows[0] ?? [];
  const width = useMemo(() => rows.reduce((w, r) => Math.max(w, r.length), 0), [rows]);
  const body = useMemo(() => {
    // Each row with the line it has in the file, which sorting does not change.
    const all = rows.slice(1).map((r, i) => ({ r, n: i + 2 }));
    if (!sort) return all;
    const { col, down } = sort;
    const filled = all.filter((x) => (x.r[col] ?? '').trim());
    const numbers = filled.length > 0 && filled.every((x) => NUMBER.test(x.r[col]));
    const order = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    filled.sort((a, b) => (numbers ? numberOf(a.r[col]) - numberOf(b.r[col]) : order.compare(a.r[col], b.r[col])) * (down ? -1 : 1) || a.n - b.n);
    // Rows with nothing in the column go last, either way.
    return [...filled, ...all.filter((x) => !(x.r[col] ?? '').trim())];
  }, [rows, sort]);
  const numeric = useMemo(() => {
    const out: boolean[] = [];
    for (let c = 0; c < width; c++) {
      const filled = rows.slice(1, 201).filter((r) => (r[c] ?? '').trim());
      out.push(filled.length > 0 && filled.every((r) => NUMBER.test(r[c])));
    }
    return out;
  }, [rows, width]);

  if (!rows.length) return <div className="hint center-hint">This file has no rows.</div>;
  const cols = Array.from({ length: width }, (_, c) => c);
  return (
    <div className="csv">
      <div className="csv-note">
        {(rows.length - 1).toLocaleString()} {rows.length === 2 ? 'row' : 'rows'} · {width} {width === 1 ? 'column' : 'columns'}
        {sort && (
          <button className="link" onClick={() => setSort(null)}>
            Order of the file
          </button>
        )}
      </div>
      <div className="csv-scroll">
        <table>
          <thead>
            <tr>
              <th className="csv-n" aria-label="Line" />
              {cols.map((c) => (
                <th key={c} aria-sort={sort?.col === c ? (sort.down ? 'descending' : 'ascending') : undefined} className={numeric[c] ? 'num' : undefined}>
                  <button title="Sort by this column" onClick={() => setSort(sort?.col !== c ? { col: c, down: false } : sort.down ? null : { col: c, down: true })}>
                    {head[c] || <span className="muted">column {c + 1}</span>}
                    <span className="csv-dir">{sort?.col === c ? (sort.down ? '▼' : '▲') : ''}</span>
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.slice(0, upTo).map(({ r, n }) => (
              <tr key={n}>
                <td className="csv-n">{n}</td>
                {cols.map((c) => (
                  <td key={c} className={numeric[c] ? 'num' : undefined}>
                    {r[c] ?? ''}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {body.length > upTo && (
        <button className="link" onClick={() => setUpTo(upTo + ROWS * 4)}>
          Show more of the {(body.length - upTo).toLocaleString()} rows that follow
        </button>
      )}
    </div>
  );
}

// ---------- in the viewer and beside the editor ----------

/**
 * A YAML, TOML or JSON Lines file as a tree, a CSV file as a table.
 * A file that cannot be read as what its name says is shown as its text, with what is wrong.
 */
export function Shaped({ shape, text, name, wrap }: { shape: Exclude<Shape, 'json'>; text: string; name: string; wrap: boolean }) {
  if (shape === 'csv') return <CsvTable text={text} name={name} />;
  return <TreeOrText shape={shape} text={text} name={name} wrap={wrap} />;
}

function TreeOrText({ shape, text, name, wrap }: { shape: Shape; text: string; name: string; wrap: boolean }) {
  const tree = useTree(shape, text);
  if (!tree) return <div className="hint">Reading…</div>;
  if (tree.ok) return <JsonTree root={tree.node} />;
  return (
    <>
      <div className="shape-bad">
        Shown as text, because it is not valid {SHAPE_NAME[shape]}: {tree.error}
      </div>
      <Code text={text} name={name} wrap={wrap} />
    </>
  );
}

/** Beside the editor: what the text being written comes to, and whether it can be read at all. */
export function ShapedSide({ shape, text, name }: { shape: Exclude<Shape, 'json'>; text: string; name: string }) {
  if (shape !== 'csv') return <TreeSide shape={shape} text={text} />;
  return (
    <div className="editor-preview" aria-label="Table">
      <CsvTable text={text} name={name} />
    </div>
  );
}

function TreeSide({ shape, text }: { shape: Shape; text: string }) {
  const tree = useTree(shape, text, 250);
  return (
    <div className="editor-preview json-side" aria-label="Tree">
      <div className="json-tools">
        {!tree ? (
          <span className="muted">Reading…</span>
        ) : tree.ok ? (
          <span className="json-ok">Valid {SHAPE_NAME[shape]}</span>
        ) : (
          <span className="json-bad" role="alert">
            Not valid {SHAPE_NAME[shape]}: {tree.error}
          </span>
        )}
      </div>
      {tree?.ok && <JsonTree root={tree.node} />}
    </div>
  );
}
