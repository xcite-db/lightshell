// Editing Markdown in the Files tab's editor: a bar of buttons that make its elements
// (headings, bold, lists, links, tables...), and the keys that go with writing them.

import type { KeyboardEvent, ReactNode } from 'react';

type Area = HTMLTextAreaElement;

/** Replaces a stretch of the text as typing would, so Ctrl+Z takes it back; then selects [selFrom, selTo). */
export function put(el: Area, from: number, to: number, text: string, selFrom: number, selTo = selFrom): void {
  el.focus();
  el.setSelectionRange(from, to);
  // Deprecated, and still the only way to change a text box that its undo history follows.
  const done = text ? document.execCommand('insertText', false, text) : from === to || document.execCommand('delete');
  if (!done) {
    el.setRangeText(text, from, to, 'end');
    // The page is told of the change as it is of typing.
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  el.setSelectionRange(selFrom, selTo);
}

/** The whole lines the selection touches. */
function lines(el: Area): { from: number; to: number; text: string } {
  const v = el.value;
  const from = v.lastIndexOf('\n', el.selectionStart - 1) + 1;
  // A selection that ends at the start of a line does not take that line in.
  const last = el.selectionEnd > el.selectionStart && v[el.selectionEnd - 1] === '\n' ? el.selectionEnd - 1 : el.selectionEnd;
  let to = v.indexOf('\n', last);
  if (to < 0) to = v.length;
  return { from, to, text: v.slice(from, to) };
}

/** Puts a mark on both sides of the selection, or takes it off when it is there. */
function wrap(el: Area, mark: string, sample: string): void {
  const v = el.value;
  const a = el.selectionStart;
  const b = el.selectionEnd;
  const sel = v.slice(a, b);
  const n = mark.length;
  // `*` is also the edge of `**`: italic inside bold is not bold to take off.
  const lone = (at: number, dir: number) => mark !== '*' || v[at + dir] !== '*' || v[at + 2 * dir] === '*';
  if (v.slice(a - n, a) === mark && v.slice(b, b + n) === mark && lone(a - n, -1) && lone(b + n - 1, 1)) {
    return put(el, a - n, b + n, sel, a - n, b - n);
  }
  if (sel.length >= 2 * n + 1 && sel.startsWith(mark) && sel.endsWith(mark) && (mark !== '*' || !sel.startsWith('**') || sel.startsWith('***'))) {
    return put(el, a, b, sel.slice(n, -n), a, b - 2 * n);
  }
  if (!sel) return put(el, a, b, mark + sample + mark, a + n, a + n + sample.length);
  // Marks hug the words: spaces at the ends of the selection stay outside.
  const lead = sel.length - sel.trimStart().length;
  const core = sel.trim();
  if (!core || core.includes('\n\n')) return;
  put(el, a + lead, a + lead + core.length, mark + core + mark, a + lead + n, a + lead + n + core.length);
}

const LIST = /^(\s*)(?:[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/;
const QUOTE = /^(\s*)>\s?/;
const HEADING = /^(\s*)#{1,6}\s+/;

type Block = 'bullet' | 'number' | 'task' | 'quote' | 1 | 2 | 3;

/** Makes the selected lines a list, a quote or a heading; again takes it off. */
function block(el: Area, kind: Block): void {
  const at = lines(el);
  const rows = at.text.split('\n');
  const full = rows.filter((r) => r.trim());
  const is = (r: string): boolean =>
    kind === 'bullet'
      ? /^\s*[-*+]\s+(?!\[[ xX]\]\s)/.test(r)
      : kind === 'number'
        ? /^\s*\d+[.)]\s+/.test(r)
        : kind === 'task'
          ? /^\s*[-*+]\s+\[[ xX]\]\s+/.test(r)
          : kind === 'quote'
            ? QUOTE.test(r)
            : new RegExp(`^\\s*#{${kind}}\\s+`).test(r);
  const off = full.length > 0 && full.every(is);
  let n = 0;
  const out = rows.map((r) => {
    if (!r.trim() && rows.length > 1) return r;
    if (kind === 'quote') return off ? r.replace(QUOTE, '$1') : `> ${r}`;
    // A line is one kind of block: a heading is not also a list item.
    const bare = r.replace(HEADING, '$1').replace(LIST, '$1');
    const indent = /^\s*/.exec(bare)![0];
    const rest = bare.slice(indent.length);
    if (off) return indent + rest;
    if (typeof kind === 'number') return `${'#'.repeat(kind)} ${rest}`;
    return indent + (kind === 'bullet' ? '- ' : kind === 'task' ? '- [ ] ' : `${++n}. `) + rest;
  });
  const text = out.join('\n');
  if (rows.length === 1) {
    // The cursor stays where it was in the words.
    const moved = text.length - at.text.length;
    put(el, at.from, at.to, text, Math.max(at.from, el.selectionStart + moved), Math.max(at.from, el.selectionEnd + moved));
  } else put(el, at.from, at.to, text, at.from, at.from + text.length);
}

/** Text that stands on lines of its own, with an empty line before and after where there is other text. */
function standAlone(el: Area, from: number, to: number, text: string, selFrom: number, selTo: number): void {
  const v = el.value;
  const before = v.slice(0, from);
  const after = v.slice(to);
  const lead = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const tail = !after ? '\n' : after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n';
  put(el, from, to, lead + text + tail, from + lead.length + selFrom, from + lead.length + selTo);
}

function codeBlock(el: Area): void {
  const a = el.selectionStart;
  const b = el.selectionEnd;
  if (a === b) return standAlone(el, a, b, '```\n\n```', 3, 3);
  const at = lines(el);
  // Longer than any run of backticks inside, so the block does not end early.
  const fence = '`'.repeat(Math.max(3, ...[...at.text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  standAlone(el, at.from, at.to, `${fence}\n${at.text}\n${fence}`, fence.length, fence.length);
}

function link(el: Area): void {
  const a = el.selectionStart;
  const sel = el.value.slice(a, el.selectionEnd);
  if (/^(https?:\/\/|\.{0,2}\/)\S+$/.test(sel)) return put(el, a, el.selectionEnd, `[text](${sel})`, a + 1, a + 5);
  const text = sel.replace(/\n/g, ' ') || 'text';
  // The address is what is left to write.
  put(el, a, el.selectionEnd, `[${text}](url)`, a + text.length + 3, a + text.length + 6);
}

function table(el: Area): void {
  const a = el.selectionStart;
  standAlone(el, a, el.selectionEnd, '| Column 1 | Column 2 |\n| --- | --- |\n|  |  |\n|  |  |', 2, 10);
}

function rule(el: Area): void {
  const at = lines(el);
  const end = at.text.trim() ? at.to : at.from;
  const v = el.value;
  const lead = !v.slice(0, end) || v.slice(0, end).endsWith('\n\n') ? '' : v.slice(0, end).endsWith('\n') ? '\n' : '\n\n';
  const text = `${lead}---\n\n`;
  put(el, end, at.text.trim() ? end : at.to, text, end + text.length);
}

/**
 * The keys of writing Markdown: Ctrl+B and Ctrl+I, Enter that goes on with a list or a quote,
 * Tab and Shift+Tab that move list items in and out. True when the key was one of them.
 */
export function mdKey(e: KeyboardEvent<Area>): boolean {
  const el = e.currentTarget;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.shiftKey && !e.altKey && (e.key.toLowerCase() === 'b' || e.key.toLowerCase() === 'i')) {
    e.preventDefault();
    if (e.key.toLowerCase() === 'b') wrap(el, '**', 'bold');
    else wrap(el, '*', 'italic');
    return true;
  }
  if (mod || e.altKey || e.nativeEvent.isComposing) return false;
  if (e.key === 'Enter' && !e.shiftKey && el.selectionStart === el.selectionEnd) {
    const v = el.value;
    const at = el.selectionStart;
    const from = v.lastIndexOf('\n', at - 1) + 1;
    const m = /^(\s*)(?:([-*+])\s+(\[[ xX]\]\s+)?|(\d+)([.)])\s+|(>\s?))/.exec(v.slice(from, at));
    if (!m) return false;
    let to = v.indexOf('\n', at);
    if (to < 0) to = v.length;
    e.preventDefault();
    // Enter on an item with nothing in it ends the list.
    if (!v.slice(from + m[0].length, to).trim()) {
      put(el, from, to, '', from);
      return true;
    }
    const next = m[2] ? `${m[2]} ${m[3] ? '[ ] ' : ''}` : m[4] ? `${+m[4] + 1}${m[5]} ` : '> ';
    const text = `\n${m[1]}${next}`;
    put(el, at, at, text, at + text.length);
    return true;
  }
  if (e.key === 'Tab') {
    const at = lines(el);
    const rows = at.text.split('\n');
    if (!rows.some((r) => LIST.test(r))) return false;
    e.preventDefault();
    const a = el.selectionStart;
    const b = el.selectionEnd;
    const out = rows.map((r) => (!LIST.test(r) ? r : e.shiftKey ? r.replace(/^( {1,2}|\t)/, '') : `  ${r}`));
    const text = out.join('\n');
    if (text === at.text) return true;
    const first = out[0].length - rows[0].length;
    if (a === b) put(el, at.from, at.to, text, Math.max(at.from, a + first));
    else put(el, at.from, at.to, text, at.from, at.from + text.length);
    return true;
  }
  return false;
}

interface Tool {
  label: ReactNode;
  title: string;
  run: (el: Area) => void;
  /** A gap before this one: the start of a group. */
  gap?: boolean;
}

const TOOLS: Tool[] = [
  { label: 'H1', title: 'Heading', run: (el) => block(el, 1) },
  { label: 'H2', title: 'Smaller heading', run: (el) => block(el, 2) },
  { label: 'H3', title: 'Smallest heading', run: (el) => block(el, 3) },
  { label: <b>B</b>, title: 'Bold (Ctrl+B)', run: (el) => wrap(el, '**', 'bold'), gap: true },
  { label: <i>I</i>, title: 'Italic (Ctrl+I)', run: (el) => wrap(el, '*', 'italic') },
  { label: <code>{'<>'}</code>, title: 'Code within a line', run: (el) => wrap(el, '`', 'code') },
  { label: 'Link', title: 'Link: the selected text becomes what is shown', run: link },
  { label: '• List', title: 'List with bullets', run: (el) => block(el, 'bullet'), gap: true },
  { label: '1. List', title: 'Numbered list', run: (el) => block(el, 'number') },
  { label: '☐ Tasks', title: 'List of things to tick off', run: (el) => block(el, 'task') },
  { label: '❝ Quote', title: 'Quotation', run: (el) => block(el, 'quote') },
  { label: 'Code block', title: 'Block of code; write the language after the first ```', run: codeBlock, gap: true },
  { label: 'Table', title: 'Table of two columns; add | for more', run: table },
  { label: '― Rule', title: 'Line across the page', run: rule },
];

/** The bar of buttons over the editor of a Markdown file. */
export function MdToolbar({ area }: { area: () => Area | null }) {
  return (
    <div className="md-tools" role="toolbar" aria-label="Markdown">
      {TOOLS.map((t) => (
        <button
          key={t.title}
          type="button"
          className={`ghost small${t.gap ? ' gap' : ''}`}
          title={t.title}
          // The text box keeps the focus, and with it the selection the button works on.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            const el = area();
            if (el) t.run(el);
          }}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}
