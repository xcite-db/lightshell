// Turns file paths that appear in terminal output and conversations into links
// that open the file in the project's Files tab.
//
// The client only guesses what looks like a path; the server decides whether it
// exists, so a wrong guess costs one "not found" message and nothing else.

import { createContext, memo, useContext, type ReactNode } from 'react';

/** Opens a path in the Files tab; provided by the pane the text is shown in. */
export const PathContext = createContext<((path: string) => void) | null>(null);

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

/** Plain text in which anything that looks like a path can be clicked. */
export const PathText = memo(function PathText({ text }: { text: string }) {
  const open = useContext(PathContext);
  if (!open || text.length < 3) return <>{text}</>;
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(FIND)) {
    if (!plausible(m[0])) continue;
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(
      <PathLink key={m.index} path={m[0]} quiet>
        {m[0]}
      </PathLink>,
    );
    last = m.index + m[0].length;
  }
  if (!out.length) return <>{text}</>;
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
});
