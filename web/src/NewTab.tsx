// The one button that opens a new tab: a menu of the kinds there are, in place of a button for each.

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { TabType } from '../../server/src/protocol.ts';

export const TAB_KINDS: { kind: TabType; label: string; glyph: string; about: string }[] = [
  { kind: 'shell', label: 'Shell', glyph: '$', about: 'Run commands' },
  { kind: 'claude', label: 'Claude', glyph: '✳', about: 'Ask Claude to work on the project' },
  { kind: 'files', label: 'Files', glyph: '▤', about: 'Look through folders and edit files' },
  { kind: 'browser', label: 'Browser', glyph: '◎', about: 'Open a web page, or an app running here' },
  { kind: 'changes', label: 'Changes', glyph: '±', about: 'What changed in git: commit, push, pull, branches' },
  { kind: 'issues', label: 'Issues', glyph: '◉', about: "The repository's issues on GitHub" },
];

export const tabGlyph = (kind: TabType): string => TAB_KINDS.find((k) => k.kind === kind)?.glyph ?? '$';

export function NewTabMenu({ onNewTab }: { onNewTab: (kind: TabType) => void }) {
  const [open, setOpen] = useState(false);
  /** The menu hangs to the left of the button when it would not fit in the window to the right. */
  const [left, setLeft] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', away);
    // A click in a browser tab's page never reaches this document.
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('mousedown', away);
      window.removeEventListener('blur', close);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !menu.current || !box.current) return;
    setLeft(box.current.getBoundingClientRect().left + menu.current.offsetWidth > window.innerWidth - 8);
    items()[0]?.focus();
  }, [open]);

  const items = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role=menuitem]') ?? [])];
  const close = () => setOpen(false);
  const pick = (kind: TabType) => {
    setOpen(false);
    onNewTab(kind);
  };

  const key = (e: KeyboardEvent) => {
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    const go = (i: number) => {
      e.preventDefault();
      all[(i + all.length) % all.length]?.focus();
    };
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(all.length - 1);
    else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      button.current?.focus();
    } else if (e.key === 'Tab') setOpen(false);
    else if (!e.ctrlKey && !e.metaKey && !e.altKey && /^[1-9]$/.test(e.key) && TAB_KINDS[+e.key - 1]) {
      e.preventDefault();
      pick(TAB_KINDS[+e.key - 1].kind);
    }
  };

  return (
    <div className="new-menu" ref={box} onKeyDown={open ? key : undefined}>
      <button
        ref={button}
        className={`ghost new-plus${open ? ' on' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="New tab"
        title="New tab"
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (!open && e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        +
      </button>
      {open && (
        <div className={`new-list${left ? ' left' : ''}`} role="menu" aria-label="New tab" ref={menu}>
          {TAB_KINDS.map((k, i) => (
            <button key={k.kind} type="button" role="menuitem" className="new-item" onClick={() => pick(k.kind)}>
              <span className="new-glyph" aria-hidden="true">
                {k.glyph}
              </span>
              <span className="new-text">
                <span className="new-label">{k.label}</span>
                <span className="new-about">{k.about}</span>
              </span>
              <kbd aria-hidden="true">{i + 1}</kbd>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
