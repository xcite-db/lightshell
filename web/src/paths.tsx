// Turns what appears in terminal output and conversations into links to the
// project's other tabs: file paths open in the Files tab, web addresses in the
// Browser tab, and commands land in a shell tab's command line.
//
// The client only guesses what looks like a path; the server decides whether it
// exists, so a wrong guess costs one "not found" message and nothing else.

import { createContext, memo, useContext, type ReactNode } from 'react';

/** Opens a path in the Files tab; provided by the pane the text is shown in. */
export const PathContext = createContext<((path: string) => void) | null>(null);

export interface TabLinks {
  /** Opens a web address in the Browser tab. */
  url?: (url: string) => void;
  /** Puts a command in a shell tab's command line, without running it. */
  command?: (text: string) => void;
}

/** What links to other tabs do; provided around the pane the text is shown in. */
export const LinksContext = createContext<TabLinks>({});

const URL = /https?:\/\/[^\s<>"'`]+/g;

/** A web address as found in running text, without the punctuation that ends the sentence around it. */
export function trimUrl(found: string): string {
  let url = found.replace(/[.,;:!?'"*_]+$/, '');
  // A closing bracket belongs to the address only when it has its opening one.
  for (const [open, close] of ['()', '[]', '{}']) {
    while (url.endsWith(close) && url.split(close).length > url.split(open).length) url = url.slice(0, -1).replace(/[.,;:!?'"*_]+$/, '');
  }
  return url;
}

export function UrlLink({ url, children, quiet }: { url: string; children: ReactNode; quiet?: boolean }) {
  const open = useContext(LinksContext).url;
  return (
    <a
      className={`url${quiet ? ' quiet' : ''}`}
      href={url}
      target="_blank"
      rel="noreferrer noopener"
      title={open ? 'Open in the Browser tab (Ctrl+click: in a new window)' : undefined}
      onClick={(e) => {
        // With a modifier key the browser does what it always does with a link.
        if (!open || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        // Leave a drag-selection alone.
        if (!window.getSelection()?.toString()) open(url);
      }}
    >
      {children}
    </a>
  );
}

const COMMANDS =
  'npm|npx|pnpm|yarn|bun|deno|node|tsx|tsc|git|gh|python3?|pip3?|uv|pytest|cargo|go|make|cmake|docker|kubectl|cd|ls|cat|curl|wget|sudo|ssh|scp|bash|sh|chmod|mkdir|rm|cp|mv|grep|rg|find|brew|apt|apt-get|dnf|pacman|snap|systemctl|journalctl|tar|unzip|kill|export|source|echo|claude';
const COMMAND = new RegExp(`^(?:${COMMANDS})\\s+\\S`);

/** True when a piece of inline code reads as a command to type, as in `npm run build`. */
export function looksLikeCommand(s: string): boolean {
  return s.length <= 300 && !s.includes('\n') && COMMAND.test(s);
}

/**
 * What to type from a code block: where lines start with a `$ ` prompt, only those lines
 * (the rest is the output shown with them), without the prompt.
 */
export function commandText(block: string): string {
  const lines = block.replace(/\s+$/, '').split('\n');
  const prompted = lines.filter((l) => /^\s*\$ /.test(l));
  return (prompted.length ? prompted.map((l) => l.replace(/^\s*\$ /, '')) : lines).join('\n').trim();
}

export function CommandLink({ text, children }: { text: string; children: ReactNode }) {
  const open = useContext(LinksContext).command;
  if (!open) return <>{children}</>;
  return (
    <span
      className="path"
      role="link"
      tabIndex={0}
      title="Put in a shell tab's command line (it is not run)"
      onClick={() => {
        if (!window.getSelection()?.toString()) open(text);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') open(text);
      }}
    >
      {children}
    </span>
  );
}

const SEG = '[\\w.@+%=~-]+';
const ROOT = '(?:[A-Za-z]:[\\\\/]|~[\\\\/]|\\.{1,2}[\\\\/]|[\\\\/])';
const LINE = '(?::\\d+(?::\\d+)?)?';
// Either something with a path separator in it, or a bare name with a file extension.
const PATH =
  `${ROOT}?(?:${SEG}[\\\\/])+(?:${SEG})?${LINE}` +
  `|${ROOT}${SEG}${LINE}` +
  `|${SEG}\\.[A-Za-z][A-Za-z0-9]{0,7}${LINE}`;
/** Not directly after a character that would make this the middle of a word or a URL. */
const BEFORE = '(?<![\\w.@+%=~\\\\/:-])';
const FIND = new RegExp(`${BEFORE}(?:${PATH})`, 'g');
const WHOLE = new RegExp(`^(?:${PATH})$`);

/** Dates, fractions and the like have separators but no letters. */
const plausible = (s: string) => /[A-Za-z]/.test(s) && s.length <= 400;

/** True when the whole string reads as one path, as in `src/index.ts` or `README.md:12`. */
export function looksLikePath(s: string): boolean {
  return plausible(s) && WHOLE.test(s);
}

export function PathLink({ path, children, quiet }: { path: string; children: ReactNode; quiet?: boolean }) {
  const open = useContext(PathContext);
  if (!open) return <>{children}</>;
  return (
    <span
      className={`path${quiet ? ' quiet' : ''}`}
      role="link"
      // Terminal output can hold thousands of these; only the conversation ones take keyboard focus.
      tabIndex={quiet ? undefined : 0}
      title="Open in Files"
      onClick={(e) => {
        // Leave a drag-selection alone.
        if (window.getSelection()?.toString()) return;
        e.preventDefault();
        open(path);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') open(path);
      }}
    >
      {children}
    </span>
  );
}

/** Adds to `out` the part of `text` from `from` to `to`, with what looks like a path made clickable. */
function paths(text: string, from: number, to: number, out: ReactNode[]): void {
  const part = text.slice(from, to);
  let last = 0;
  for (const m of part.matchAll(FIND)) {
    if (!plausible(m[0])) continue;
    if (m.index > last) out.push(part.slice(last, m.index));
    out.push(
      <PathLink key={from + m.index} path={m[0]} quiet>
        {m[0]}
      </PathLink>,
    );
    last = m.index + m[0].length;
  }
  if (last < part.length) out.push(part.slice(last));
}

/** Plain text in which web addresses, and anything that looks like a path, can be clicked. */
export const PathText = memo(function PathText({ text }: { text: string }) {
  const open = useContext(PathContext);
  if (text.length < 3) return <>{text}</>;
  const out: ReactNode[] = [];
  const rest = (from: number, to: number) => {
    if (to <= from) return;
    if (open) paths(text, from, to, out);
    else out.push(text.slice(from, to));
  };
  let last = 0;
  for (const m of text.matchAll(URL)) {
    const url = trimUrl(m[0]);
    if (url.length < 10) continue;
    rest(last, m.index);
    out.push(
      <UrlLink key={`u${m.index}`} url={url} quiet>
        {url}
      </UrlLink>,
    );
    last = m.index + url.length;
  }
  rest(last, text.length);
  return out.length === 1 && typeof out[0] === 'string' ? <>{text}</> : <>{out}</>;
});
