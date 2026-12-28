// Changing one value in the text of a JSON or YAML file, and leaving the rest as its author wrote
// it: the order, the spacing, and in YAML the comments. The app's forms use this too.

import { isMap, parseDocument, stringify, type Node, type Pair, type YAMLMap } from 'yaml';

type Plain = string | number | boolean | null | Plain[] | { [k: string]: Plain };
const keyOf = (p: Pair): string => String((p.key as { value?: unknown })?.value ?? p.key);
const range = (n: unknown): [number, number] => {
  const r = (n as Node | null)?.range;
  return r ? [r[0], r[1]] : [0, 0];
};

/** A value as JSON, on one line when it was, or when it is short. */
function put(value: unknown, was: string, pad: string, step: string): string {
  const flat = Array.isArray(value) && value.every((v) => typeof v !== 'object' || v === null) ? `[${value.map((v) => JSON.stringify(v)).join(', ')}]` : typeof value === 'object' && value !== null ? '' : JSON.stringify(value);
  if (flat && !was.includes('\n') && (flat.length < 90 || !Array.isArray(value))) return flat;
  return JSON.stringify(value, null, step).replaceAll('\n', `\n${pad}`);
}
const padAt = (text: string, at: number): string => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', at - 1) + 1))![0];

/** The text with the value at `path` set; undefined takes it out. */
export function setValue(text: string, path: string[], value: unknown, yaml = false): string {
  if (yaml) {
    const doc = parseDocument(text.trim() ? text : '{}');
    if (doc.errors.length) throw new Error(doc.errors[0].message);
    const old = doc.getIn(path, true) as Node | undefined;
    // A plain value is changed where it stands; anything else has the file written again, with its comments.
    if (old?.range && value !== undefined && (typeof value !== 'object' || value === null) && 'value' in old && !String((old as { type?: string }).type).startsWith('BLOCK')) {
      const [a, b] = range(old);
      if (b > a) return text.slice(0, a) + stringify(value, { lineWidth: 0 }).trimEnd() + text.slice(b);
    }
    if (value === undefined) doc.deleteIn(path);
    else doc.setIn(path, value);
    if (isMap(doc.contents) && !text.trim()) doc.contents.flow = false;
    return doc.toString({ lineWidth: 0 });
  }
  if (!text.trim()) text = '{}\n';
  JSON.parse(text);
  const step = /\n([ \t]+)"/.exec(text)?.[1] ?? '  ';
  const doc = parseDocument(text, { version: '1.2', schema: 'json' });
  let map = doc.contents as unknown as YAMLMap;
  for (let i = 0; i < path.length; i++) {
    if (!isMap(map)) throw new Error('This part of the file holds something else.');
    const pairs = map.items as Pair[];
    const n = pairs.findIndex((p) => keyOf(p) === path[i]);
    const pair = pairs[n];
    if (pair && i < path.length - 1 && isMap(pair.value)) {
      map = pair.value;
      continue;
    }
    if (!pair && value === undefined) return text;
    let v = value;
    for (const k of path.slice(i + 1).reverse()) v = { [k]: v };
    if (!pair) {
      const [from, to] = range(map);
      if (!pairs.length) {
        const pad = padAt(text, from);
        return `${text.slice(0, from)}{\n${pad}${step}${JSON.stringify(path[i])}: ${put(v, '', pad + step, step)}\n${pad}}${text.slice(to)}`;
      }
      const last = pairs.at(-1)!;
      const at = range(last.value)[1];
      const start = range(last.key)[0];
      const own = /^\s*$/.test(text.slice(text.lastIndexOf('\n', start - 1) + 1, start));
      const pad = padAt(text, start);
      return `${text.slice(0, at)},${own ? `\n${pad}` : ' '}${JSON.stringify(path[i])}: ${put(v, '', pad, step)}${text.slice(at)}`;
    }
    const [a, b] = range(pair.value);
    if (value !== undefined) return text.slice(0, a) + put(v, text.slice(a, b), padAt(text, range(pair.key)[0]), step) + text.slice(b);
    // Out with it, and with the comma that parted it from its neighbour.
    if (n + 1 < pairs.length) return text.slice(0, range(pair.key)[0]) + text.slice(range(pairs[n + 1].key)[0]);
    if (n > 0) return text.slice(0, range(pairs[n - 1].value)[1]) + text.slice(b);
    const [from, to] = range(map);
    return `${text.slice(0, from)}{}${text.slice(to)}`;
  }
  return text;
}

/** What the text of a JSON or YAML file holds. */
export const readValue = (text: string, yaml = false): Plain => {
  if (!yaml) return JSON.parse(text) as Plain;
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(doc.errors[0].message);
  return doc.toJS() as Plain;
};
