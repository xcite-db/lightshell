// The worktrees of a project's repository: other checkouts of it, each on its own branch,
// so separate pieces of work (yours, or a Claude tab's) do not get in each other's way.

import { useEffect, useRef, useState } from 'react';
import type { ProjectView, TabType, Worktree } from '../../server/src/protocol.ts';
import { conn, useConn } from './conn.ts';

type TabView = ProjectView['tabs'][number];

/** Windows paths differ in case and slashes without naming different folders. */
function norm(path: string, windows: boolean): string {
  const p = path.replace(/[\\/]+$/, '');
  return windows ? p.replace(/\//g, '\\').toLowerCase() : p;
}

/** The worktree a folder is in, other than the main checkout. */
export function treeOf(path: string | undefined, list: Worktree[] | undefined, windows: boolean): Worktree | undefined {
  if (!path || !list) return undefined;
  const p = norm(path, windows);
  let best: Worktree | undefined;
  for (const w of list) {
    const root = norm(w.path, windows);
    if ((p === root || p.startsWith(root + (windows ? '\\' : '/'))) && (!best || w.path.length > best.path.length)) best = w;
  }
  return best && !best.main ? best : undefined;
}

export const treeName = (w: Worktree): string => w.branch || w.path.split(/[\\/]/).pop() || w.path;

const KINDS: { kind: TabType; label: string }[] = [
  { kind: 'shell', label: 'Shell' },
  { kind: 'claude', label: 'Claude' },
  { kind: 'files', label: 'Files' },
  { kind: 'changes', label: 'Changes' },
];

export function Worktrees({
  project,
  windows,
  short,
  onNewTab,
}: {
  project: ProjectView;
  windows: boolean;
  /** Shortens a path for display. */
  short: (path: string) => string;
  onNewTab: (kind: TabType, cwd: string) => void;
}) {
  const c = useConn();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  /** The worktree whose removal was refused because it has uncommitted changes. */
  const [dirty, setDirty] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const asked = useRef<{ remove?: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const state = c.worktreesOf(project.id);
  const seen = useRef(state?.op?.n);

  useEffect(() => {
    if (!open) return;
    conn.send({ type: 'worktrees', proj: project.id });
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open, project.id]);

  // The answer to the add or remove that was asked for here.
  const op = state?.op;
  useEffect(() => {
    if (!op || op.n === seen.current) return;
    seen.current = op.n;
    const mine = asked.current;
    asked.current = null;
    if (!mine) return;
    setBusy(false);
    if (op.ok) {
      setProblem(null);
      setDirty(null);
      if (!mine.remove) setName('');
    } else if (op.dirty && mine.remove) {
      setDirty(mine.remove);
      setProblem(null);
    } else setProblem(op.error ?? 'That did not work.');
  }, [op]);

  const add = () => {
    if (!name.trim() || busy) return;
    asked.current = {};
    setBusy(true);
    setProblem(null);
    conn.send({ type: 'worktreeAdd', proj: project.id, name });
  };
  const remove = (w: Worktree, force = false) => {
    const inIt = project.tabs.filter((t) => treeOf(t.tree ?? t.cwd, state?.list, windows)?.path === w.path).length;
    const text = force
      ? `Remove the worktree “${treeName(w)}” and throw away its uncommitted changes? This cannot be undone.`
      : `Remove the worktree “${treeName(w)}”? Its folder is deleted; the branch and its commits are kept.` +
        (inIt ? `\n${inIt === 1 ? 'The tab' : `The ${inIt} tabs`} open in it will go back to the project folder.` : '');
    if (!confirm(text)) return;
    asked.current = { remove: w.path };
    setBusy(true);
    setProblem(null);
    conn.send({ type: 'worktreeRemove', proj: project.id, path: w.path, force });
  };

  const others = state?.list.filter((w) => !w.main).length ?? 0;
  return (
    <div className="trees" ref={box}>
      <button
        className="ghost new-tab"
        aria-expanded={open}
        aria-haspopup="dialog"
        title="Worktrees: other checkouts of this repository, each on its own branch"
        onClick={() => setOpen(!open)}
      >
        ⑂<span className="wt-word"> Worktrees</span>
        {others ? ` (${others})` : ''}
      </button>
      {open && (
        <div className="trees-panel" role="dialog" aria-label="Worktrees">
          {!state ? (
            <div className="muted">Reading worktrees…</div>
          ) : state.error ? (
            <div className="muted">{state.error}</div>
          ) : (
            <>
              <ul>
                {state.list.map((w) => (
                  <li key={w.path}>
                    <div className="tree-line">
                      <span className="tree-name">{treeName(w)}</span>
                      {w.main && <span className="badge">main checkout</span>}
                      {w.missing && <span className="badge warn">folder is gone</span>}
                      {w.locked && <span className="badge">locked</span>}
                      {!w.branch && w.head && <span className="muted">at {w.head}</span>}
                    </div>
                    <div className="tree-path" title={w.path}>
                      {short(w.path)}
                    </div>
                    <div className="tree-acts">
                      {!w.missing &&
                        KINDS.map((k) => (
                          <button
                            key={k.kind}
                            className="ghost bordered small"
                            title={`New ${k.label} tab in this worktree`}
                            onClick={() => {
                              onNewTab(k.kind, w.path);
                              setOpen(false);
                            }}
                          >
                            + {k.label}
                          </button>
                        ))}
                      {!w.main && (
                        <button className="link" disabled={busy} onClick={() => remove(w)}>
                          Remove
                        </button>
                      )}
                    </div>
                    {dirty === w.path && (
                      <div className="msg error" role="alert">
                        It has changes that are not committed.{' '}
                        <button className="link" disabled={busy} onClick={() => remove(w, true)}>
                          Remove it anyway
                        </button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              <form
                className="tree-new"
                onSubmit={(e) => {
                  e.preventDefault();
                  add();
                }}
              >
                <label>
                  New worktree
                  <span className="dir-row">
                    <input value={name} onChange={(e) => setName(e.target.value)} placeholder="branch name" spellCheck={false} autoCapitalize="off" />
                    <button className="primary small" disabled={busy || !name.trim()}>
                      Create
                    </button>
                  </span>
                </label>
                <div className="muted">A new branch starts at the current commit. An existing branch is checked out as it is.</div>
              </form>
              {problem && (
                <div className="msg error" role="alert">
                  {problem}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
