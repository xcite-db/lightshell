// A small Markdown renderer for assistant replies. It builds React elements
// directly, so nothing from the text is ever interpreted as HTML.

import { Fragment, useContext, type ReactNode } from 'react';
import { commandText, CommandLink, LinksContext, looksLikeCommand, looksLikePath, PathLink, trimUrl, UrlLink } from './paths.tsx';

const SAFE_URL = /^(https?:|mailto:)/i;

// Order matters: code first so its content is not styled further.
const INLINE = /(`+)([\s\S]+?)\1|\*\*([^*\n][\s\S]*?)\*\*|__([^_\n][\s\S]*?)__|\*([^*\s][^*\n]*?)\*|\b_([^_\s][^_\n]*?)_\b|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>"'`]+)/g;

/** Languages a code block is labelled with when it holds commands to type. */
const SHELL = /^(sh|bash|shell|zsh|fish|console|shellsession|terminal|cmd|bat|powershell|ps1|pwsh)$/i;

/** A fenced code block; one that holds commands can be sent to a shell tab's command line. */
function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const open = useContext(LinksContext).command;
  // An unlabelled block is as often output as a command; offer it only when it is short.
  const command = open && text.trim() && (SHELL.test(lang) || (!lang && text.split('\n').length <= 5)) ? commandText(text) : '';
  return (
    <div className="code-wrap">
      {open && command && (
        <button className="ghost small to-shell" title="Put this in a shell tab's command line. It is not run until you press Enter there." onClick={() => open(command)}>
          Open in shell
        </button>
      )}
      <pre className="code" data-lang={lang || undefined}>
        <code>{text}</code>
      </pre>
    </div>
  );
}

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = n++;
    if (m[2] !== undefined) {
      const code = <code key={key}>{m[2]}</code>;
      const said = m[2].trim();
      out.push(
        looksLikePath(said) ? (
          <PathLink key={key} path={said}>
            {code}
          </PathLink>
        ) : looksLikeCommand(said) ? (
          <CommandLink key={key} text={said}>
            {code}
          </CommandLink>
        ) : (
          code
        ),
      );
    }
    else if (m[9] !== undefined) {
      const url = trimUrl(m[9]);
      out.push(
        <UrlLink key={key} url={url}>
          {url}
        </UrlLink>,
      );
      // What was trimmed off is the sentence's punctuation.
      if (url.length < m[9].length) out.push(m[9].slice(url.length));
    }
    else if (m[3] !== undefined || m[4] !== undefined) out.push(<strong key={key}>{inline(m[3] ?? m[4])}</strong>);
    else if (m[5] !== undefined || m[6] !== undefined) out.push(<em key={key}>{inline(m[5] ?? m[6])}</em>);
    else if (/^https?:/i.test(m[8])) {
      out.push(
        <UrlLink key={key} url={m[8]}>
          {inline(m[7])}
        </UrlLink>,
      );
    } else if (SAFE_URL.test(m[8])) {
      out.push(
        <a key={key} href={m[8]} target="_blank" rel="noreferrer noopener">
          {inline(m[7])}
        </a>,
      );
    } else if (!/^[a-z][a-z0-9+.-]*:/i.test(m[8]) || /^[A-Za-z]:[\\/]/.test(m[8])) {
      // A link to a file rather than to a web address.
      out.push(
        <PathLink key={key} path={decodeURI(m[8]).replace(/#.*$/, '')}>
          {inline(m[7])}
        </PathLink>,
      );
    } else out.push(m[0]);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const cells = (row: string) =>
  row
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

const isBlockStart = (line: string) =>
  /^(```|~~~|#{1,6}\s|>\s?|\s*([-*+]|\d+[.)])\s+|(\*{3,}|-{3,}|_{3,})\s*$)/.test(line);

interface ListItem {
  depth: number;
  ordered: boolean;
  text: string;
}

/** Builds nested lists from flat items[from, to), using each item's depth. */
function nest(items: ListItem[], from: number, to: number): ReactNode {
  if (from >= to) return null;
  const depth = Math.min(...items.slice(from, to).map((it) => it.depth));
  const List = items[from].ordered ? 'ol' : 'ul';
  const rows: ReactNode[] = [];
  let i = from;
  while (i < to) {
    // An item owns the deeper items that follow it.
    let end = i + 1;
    while (end < to && items[end].depth > depth) end++;
    // A thing to tick off: `- [ ]`, or `- [x]` when it is done.
    const task = /^\[([ xX])\]\s+/.exec(items[i].text);
    rows.push(
      <li key={i} className={task ? 'task' : undefined}>
        {task && <input type="checkbox" checked={task[1] !== ' '} readOnly tabIndex={-1} aria-label={task[1] !== ' ' ? 'Done' : 'Not done'} />}
        {inline(task ? items[i].text.slice(task[0].length) : items[i].text)}
        {nest(items, i + 1, end)}
      </li>,
    );
    i = end;
  }
  return <List>{rows}</List>;
}

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = /^(```|~~~)\s*([\w+#.-]*)/.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith(fence[1])) body.push(lines[i++]);
      i++; // closing fence, or the end of a reply still being written
      out.push(<CodeBlock key={key++} lang={fence[2]} text={body.join('\n')} />);
      continue;
    }

    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    if (heading) {
      const Tag = `h${Math.min(heading[1].length + 2, 6)}` as 'h3';
      out.push(<Tag key={key++}>{inline(heading[2])}</Tag>);
      i++;
      continue;
    }

    if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(line)) {
      out.push(<hr key={key++} />);
      i++;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) body.push(lines[i++].replace(/^>\s?/, ''));
      out.push(
        <blockquote key={key++}>
          <Markdown text={body.join('\n')} />
        </blockquote>,
      );
      continue;
    }

    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (m) {
          items.push({ depth: Math.floor(m[1].replace(/\t/g, '  ').length / 2), ordered: /\d/.test(m[2]), text: m[3] });
          i++;
        } else if (lines[i].trim() && /^\s+/.test(lines[i]) && items.length) {
          items[items.length - 1].text += ' ' + lines[i].trim(); // wrapped item text
          i++;
        } else break;
      }
      out.push(<Fragment key={key++}>{nest(items, 0, items.length)}</Fragment>);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]));
      out.push(
        <div className="table-wrap" key={key++}>
          <table>
            <thead>
              <tr>
                {head.map((c, n) => (
                  <th key={n}>{inline(c)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, n) => (
                <tr key={n}>
                  {r.map((c, k) => (
                    <td key={k}>{inline(c)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !(para.length && isBlockStart(lines[i]))) para.push(lines[i++]);
    out.push(
      <p key={key++}>
        {para.map((l, n) => (
          <Fragment key={n}>
            {n > 0 && '\n'}
            {inline(l)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <>{out}</>;
}
