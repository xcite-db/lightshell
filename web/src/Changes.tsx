// A Changes tab: the files git says have changed in the project and what changed in each,
// with the buttons to commit them, push, pull, change branch and merge.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { BackendChange, GhAccount, GhPull, GitAsk, GitBranch, GitCommit, GitFile, ProjectView, RepoStatus, TabType } from '../../server/src/protocol.ts';

type TabView = ProjectView['tabs'][number];
import { Splitter, useStoredWidth } from './Splitter.tsx';
import { BackendChanges } from './Backend.tsx';
import { askBackend } from './backendData.ts';
import { CheckoutRail } from './Checkouts.tsx';
import { conn, useConn, type GitBranchWorkMsg, type GitDone } from './conn.ts';
import { treeOf } from './Worktrees.tsx';
import { hub, issueOf, mayDisturb, useWant, type ChangesWant } from './hub.ts';

type Summary = RepoStatus;

/** "3 min ago", for times that only need to be roughly right. */
export function ago(ts: number): string {
  const s = Math.max(0, Date.now() - ts) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  if (s < 60 * 86400) return `${Math.round(s / 86400)} days ago`;
  return new Date(ts).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Closes a popover on a click outside it or on Escape. */
export function useDismiss(open: boolean, close: () => void) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) close();
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return box;
}

/** A link that opens in the user's own browser, where they are signed in to GitHub. */
export function Out({ href, children, title, className }: { href: string; children: ReactNode; title?: string; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" title={title} className={className}>
      {children}
    </a>
  );
}

const STATUS: Record<string, string> = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', '?': 'New', U: 'Conflict' };

/** A comment on one line of a difference, to send to Claude with the others. */
export interface DiffNote {
  file: string;
  line: number;
  /** Whether `line` counts in the file as it is now, or as it was (a removed line). */
  side: 'new' | 'old';
  code: string;
  text: string;
}

interface DiffRow {
  text: string;
  cls: string;
  /** Lines of a file's content: where they are, so they can be commented on. */
  at?: { file: string; line: number; side: 'new' | 'old' };
}

function diffRows(text: string, file: string | undefined): DiffRow[] {
  let cur = file ?? '';
  let inHunk = false;
  let oldNo = 0;
  let newNo = 0;
  return text.split('\n').map((l) => {
    if (l.startsWith('diff ')) {
      inHunk = false;
      const m = / b\/(.+)$/.exec(l);
      if (m) cur = m[1];
      return { text: l, cls: 'meta' };
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
    if (hunk) {
      inHunk = true;
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      return { text: l, cls: 'hunk' };
    }
    if (!inHunk) {
      if (l.startsWith('+++ b/')) cur = l.slice(6);
      return { text: l, cls: /^(index |--- |\+\+\+ |new file|deleted file|rename |similarity |old mode|new mode|Binary )/.test(l) ? 'meta' : '' };
    }
    if (l.startsWith('+')) return { text: l, cls: 'add', at: { file: cur, line: newNo++, side: 'new' } };
    if (l.startsWith('-')) return { text: l, cls: 'del', at: { file: cur, line: oldNo++, side: 'old' } };
    if (l.startsWith(' ')) {
      oldNo++;
      return { text: l, cls: '', at: { file: cur, line: newNo++, side: 'new' } };
    }
    return { text: l, cls: l.startsWith('\\') ? 'meta' : '' };
  });
}

/**
 * A difference, coloured. With `review`, a click on a line opens a box to comment on it; the
 * comments are the caller's to keep and to send.
 */
export function DiffView({ text, file, review }: { text: string; file?: string; review?: { notes: DiffNote[]; set: (notes: DiffNote[]) => void } }) {
  const rows = useMemo(() => diffRows(text, file), [text, file]);
  const [open, setOpen] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  useEffect(() => {
    setOpen(null);
  }, [text]);
  const add = (row: DiffRow) => {
    if (!review || !row.at || !draft.trim()) return;
    review.set([...review.notes, { ...row.at, code: row.text.slice(1), text: draft.trim() }]);
    setOpen(null);
    setDraft('');
  };
  return (
    <pre className={`diff${review ? ' reviewing' : ''}`}>
      {rows.map((r, i) => {
        const mine = review && r.at ? review.notes.filter((n) => n.file === r.at!.file && n.line === r.at!.line && n.side === r.at!.side) : [];
        return (
          <span key={i} className="diff-row">
            <span
              className={`${r.cls}${r.at && review ? ' can' : ''}`}
              data-no={r.at ? (r.at.side === 'new' ? r.at.line : '') : undefined}
              title={r.at && review ? 'Click to comment on this line' : undefined}
              onClick={
                r.at && review
                  ? () => {
                      // Not when the click ended a selection of text.
                      if (window.getSelection()?.toString()) return;
                      setOpen(open === i ? null : i);
                      setDraft('');
                    }
                  : undefined
              }
            >
              {r.text || ' '}
              {'\n'}
            </span>
            {mine.map((n, k) => (
              <span key={k} className="diff-note">
                <span className="said">{n.text}</span>
                <button className="x" aria-label="Remove this comment" title="Remove this comment" onClick={() => review!.set(review!.notes.filter((x) => x !== n))}>
                  ×
                </button>
              </span>
            ))}
            {open === i && (
              <span className="diff-note writing">
                <textarea
                  autoFocus
                  rows={2}
                  value={draft}
                  placeholder="What should change here? (Ctrl+Enter to add)"
                  aria-label={`Comment on line ${r.at?.line}`}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                      e.preventDefault();
                      add(r);
                    } else if (e.key === 'Escape') {
                      e.stopPropagation();
                      setOpen(null);
                    }
                  }}
                />
                <button className="primary small" disabled={!draft.trim()} onClick={() => add(r)}>
                  Add comment
                </button>
                <button className="ghost small" onClick={() => setOpen(null)}>
                  Cancel
                </button>
              </span>
            )}
          </span>
        );
      })}
    </pre>
  );
}

/** The comments as a message for Claude. */
function reviewText(notes: DiffNote[], branch: string | undefined): string {
  const said = [...notes]
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
    .map((n, i) => `${i + 1}. ${n.file}, ${n.side === 'old' ? 'removed line' : 'line'} ${n.line}\n   > ${n.code.trim().slice(0, 200)}\n   ${n.text.replace(/\n/g, '\n   ')}`);
  return `I read the changes in this checkout${branch ? ` (branch ${branch})` : ''} and have ${notes.length === 1 ? 'a comment' : 'these comments'}:\n\n${said.join('\n\n')}\n\nAddress ${notes.length === 1 ? 'it' : 'each of them'}, and tell me if you disagree with any.`;
}

// ---------- branches ----------

function BranchMenu({
  proj,
  tab,
  sum,
  busy,
  run,
  onWorktree,
}: {
  proj: string;
  tab: string;
  sum: Summary;
  busy: boolean;
  run: (ask: GitAsk) => Promise<GitDone>;
  /** Makes a worktree on a new branch and opens a tab in it. */
  onWorktree: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<GitBranch[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [text, setText] = useState('');
  const box = useDismiss(open, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    setText('');
    setProblem(null);
    void conn.gitBranches(proj, tab).then((r) => {
      setList(r.list);
      setProblem(r.error ?? null);
    });
  }, [open, proj, tab, sum.branch]);

  const want = text.trim();
  const shown = (list ?? []).filter((b) => b.name.toLowerCase().includes(want.toLowerCase()));
  const fresh = !!want && !(list ?? []).some((b) => b.name === want);
  const go = async (ask: GitAsk) => {
    const r = await run(ask);
    if (r.ok) setOpen(false);
  };
  const remove = async (b: GitBranch) => {
    const far = b.merged && b.upstream && !b.gone ? b.upstream.split('/')[0] : '';
    const ok = confirm(
      b.merged
        ? `Delete the branch ${b.name}? All its commits are in ${sum.defaultBranch}, so nothing is lost.${far ? `\nIt is deleted on ${far} too.` : ''}`
        : `${b.name} has commits that are not in ${sum.defaultBranch}. Delete it and lose them?${b.upstream && !b.gone ? `\nThe copy on ${b.upstream.split('/')[0]} is kept.` : ''}`,
    );
    if (!ok) return;
    const r = await run({ op: 'deleteBranch', name: b.name, force: !b.merged, remote: !!far });
    if (r.ok) setList((l) => l?.filter((x) => x !== b) ?? null);
  };
  return (
    <div className="trees" ref={box}>
      <button className="ghost bordered small branch-pick" aria-expanded={open} aria-haspopup="dialog" title={`${sum.root}\nChange or make a branch`} onClick={() => setOpen(!open)}>
        ⑂ {sum.branch || (sum.head ? `at ${sum.head}` : 'no branch')} ▾
      </button>
      {open && (
        <div className="trees-panel left" role="dialog" aria-label="Branches">
          <input autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="Find a branch, or name a new one" spellCheck={false} autoCapitalize="off" aria-label="Find a branch, or name a new one" />
          {fresh && (
            <div className="tree-acts">
              <button className="primary small" disabled={busy} title="Starts at the current commit; changes not committed yet come along" onClick={() => void go({ op: 'branch', name: want })}>
                Create branch “{want}”
              </button>
              <button
                className="ghost bordered small"
                disabled={busy}
                title="A second checkout in its own folder, so this one stays as it is"
                onClick={() => {
                  onWorktree(want);
                  setOpen(false);
                }}
              >
                Create as a worktree
              </button>
            </div>
          )}
          {problem && (
            <div className="msg error" role="alert">
              {problem}
            </div>
          )}
          {!list ? (
            <div className="muted">Reading branches…</div>
          ) : (
            <ul className="branches">
              {shown.map((b) => (
                <li key={`${b.remote ?? ''}/${b.name}`}>
                  {!b.remote && !b.current && !b.worktree && b.name !== sum.defaultBranch && (
                    <button className="link del" disabled={busy} title={b.merged ? `Delete ${b.name}: all its commits are in ${sum.defaultBranch}` : `Delete ${b.name}`} onClick={() => void remove(b)}>
                      Delete
                    </button>
                  )}
                  <button
                    className="row"
                    disabled={busy || b.current || !!b.worktree}
                    title={b.worktree ? `Checked out in the worktree ${b.worktree}` : b.current ? 'The branch you are on' : b.remote ? `Make a local branch from ${b.remote}/${b.name} and switch to it` : `Switch to ${b.name}`}
                    onClick={() => void go({ op: 'switch', name: b.name, remote: b.remote })}
                  >
                    <span className="tree-line">
                      <span className="tree-name">{b.name}</span>
                      {b.current && <span className="badge">current</span>}
                      {b.worktree && <span className="badge">in a worktree</span>}
                      {b.remote && <span className="badge">only on {b.remote}</span>}
                      {b.name === sum.defaultBranch && <span className="badge">default</span>}
                      {b.merged && <span className="badge">merged</span>}
                      {b.ahead ? <span className="muted">↑{b.ahead}</span> : null}
                      {b.behind ? <span className="muted">↓{b.behind}</span> : null}
                      {b.date ? <span className="muted when">{ago(b.date)}</span> : null}
                    </span>
                    {b.subject && <span className="tree-path">{b.subject}</span>}
                  </button>
                </li>
              ))}
              {!shown.length && !fresh && <li className="muted">No branches yet.</li>}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- putting a repository on GitHub ----------

/** Whose the new repository is: the user's own, or an organization they belong to. The last choice is kept. */
export function useOwner(account: GhAccount | null): [string, (o: string) => void] {
  const [owner, setOwner] = useState(() => localStorage.getItem('lightshell.ghOwner') ?? '');
  const known = !!account?.login && (owner === account.login || !!account.orgs?.includes(owner));
  return [
    known ? owner : (account?.login ?? ''),
    (o) => {
      setOwner(o);
      localStorage.setItem('lightshell.ghOwner', o);
    },
  ];
}

/** The name to make the repository under. An owner typed into the name itself wins. */
export const ownedName = (account: GhAccount, owner: string, name: string): string => {
  name = name.trim();
  return name.includes('/') || !owner || owner === account.login ? name : `${owner}/${name}`;
};

export function OwnerPick({ account, owner, setOwner, disabled }: { account: GhAccount; owner: string; setOwner: (o: string) => void; disabled?: boolean }) {
  if (!account.login || !account.orgs?.length) return null;
  return (
    <select className="owner-pick" aria-label="Owner" title="Whose repository this is: yours, or an organization's" value={owner} disabled={disabled} onChange={(e) => setOwner(e.target.value)}>
      <option value={account.login}>{account.login}</option>
      {account.orgs.map((o) => (
        <option key={o} value={o}>
          {o}
        </option>
      ))}
    </select>
  );
}

function PublishBox({ sum, busy, run }: { sum: Summary; busy: boolean; run: (ask: GitAsk) => Promise<GitDone> }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [priv, setPriv] = useState(true);
  const [url, setUrl] = useState('');
  const [account, setAccount] = useState<GhAccount | null>(null);
  const [owner, setOwner] = useOwner(account);
  const box = useDismiss(open, () => setOpen(false));

  useEffect(() => {
    if (!open) return;
    setName((n) => n || (sum.root ?? '').split(/[\\/]/).pop() || '');
    void conn.gh(undefined, undefined, { q: 'account' }).then((r) => setAccount(r.account ?? { installed: false }));
  }, [open]);

  const go = async (ask: GitAsk) => {
    const r = await run(ask);
    if (r.ok) setOpen(false);
  };
  return (
    <div className="trees" ref={box}>
      <button className="primary small" aria-expanded={open} aria-haspopup="dialog" title="This repository is only on this computer" onClick={() => setOpen(!open)}>
        Publish to GitHub…
      </button>
      {open && (
        <div className="trees-panel left" role="dialog" aria-label="Publish to GitHub">
          {!account ? (
            <div className="muted">Asking gh who is signed in…</div>
          ) : !account.installed ? (
            <div className="muted">
              Making a repository on GitHub needs the GitHub command line tool, <code>gh</code>, on the server. Install it from cli.github.com and run <code>gh auth login</code> in a shell tab.
            </div>
          ) : !account.login ? (
            <div className="muted">
              <code>gh</code> is not signed in to GitHub on the server. Run <code>gh auth login</code> in a shell tab, then open this again.
            </div>
          ) : (
            <form
              className="tree-new"
              onSubmit={(e) => {
                e.preventDefault();
                if (name.trim()) void go({ op: 'publish', name: ownedName(account, owner, name), private: priv });
              }}
            >
              <label>
                New repository on GitHub{account.orgs?.length ? '' : `, as ${account.login}`}
                <div className="owned">
                  <OwnerPick account={account} owner={owner} setOwner={setOwner} disabled={name.includes('/')} />
                  <input value={name} onChange={(e) => setName(e.target.value)} placeholder={account.orgs?.length ? 'my-app' : 'my-app, or my-org/my-app'} spellCheck={false} autoCapitalize="off" />
                </div>
              </label>
              <div className="tree-acts choice">
                <label>
                  <input type="radio" name="vis" checked={priv} onChange={() => setPriv(true)} /> Private
                </label>
                <label>
                  <input type="radio" name="vis" checked={!priv} onChange={() => setPriv(false)} /> Public
                </label>
                <button className="primary small" disabled={busy || !name.trim()}>
                  {busy ? 'Publishing…' : sum.unborn ? 'Create' : 'Create and push'}
                </button>
              </div>
              {!priv && <div className="muted">Anyone on the internet will be able to read a public repository.</div>}
            </form>
          )}
          <form
            className="tree-new"
            onSubmit={(e) => {
              e.preventDefault();
              if (url.trim()) void go({ op: 'remote', url: url.trim() });
            }}
          >
            <label>
              Or connect to a repository that exists already
              <span className="dir-row">
                <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="owner/name, or its address" spellCheck={false} autoCapitalize="off" />
                <button className="ghost bordered small" disabled={busy || !url.trim()}>
                  Connect
                </button>
              </span>
            </label>
          </form>
        </div>
      )}
    </div>
  );
}

// ---------- the pane ----------

/** Commit messages being written, by proj#tab. */
const messages = new Map<string, string>();
/** The message Claude last wrote for a tab: its text, the mark of the changes it was for, and what it was written from. */
const drafted = new Map<string, { text: string; sig?: string; from?: { issue?: number; turns: number }; failed?: number }>();
/** Tabs a message is being written for. */
const drafting = new Set<string>();
const AUTO_KEY = 'lightshell.autoMessage';
/** Comments on lines that were not sent to Claude yet, by proj#tab. */
const reviews = new Map<string, DiffNote[]>();
/** What the person wrote in a Changes tab and would lose with it, in words. `tab` is proj#tab. */
export function unsentIn(tab: string): string | undefined {
  // (In every checkout the tab has shown. A message Claude wrote and nobody touched can be written again.)
  const mine = (key: string) => key.startsWith(`${tab}@`);
  if ([...reviews].some(([k, notes]) => mine(k) && notes.length)) return 'comments that were not sent';
  if ([...messages].some(([k, text]) => mine(k) && text.trim() && text !== drafted.get(k)?.text)) return 'a commit message that was not used';
  return undefined;
}

/** Asked about before they are done in a checkout where Claude is in the middle of a turn. */
const DISTURBS: Partial<Record<GitAsk['op'], string>> = {
  switch: 'Switching branch',
  pull: 'Pulling',
  stash: 'Stashing',
  stashPop: 'Unstashing',
  discard: 'Discarding changes',
  mergeToMain: 'Merging',
  mergeFromMain: 'Merging',
  mergeAbort: 'Aborting the merge',
  finish: 'Removing the worktree',
};

const CHECKS = { passing: '✓ checks pass', failing: '✗ checks fail', pending: '… checks running' } as const;

type Note = { ok: boolean; text?: string; error?: string; diverged?: boolean; conflicts?: string[]; op?: string; url?: string; left?: string; unmerged?: boolean };
type OpenTab = (kind: TabType, cwd?: string, options?: { title?: string; draft?: string }) => void;

/** A Changes tab: the checkouts and branches of the repository, and what is in the one picked. */
export function ChangesTab({ project, tab, onNewTab }: { project: ProjectView; tab: TabView; onNewTab: OpenTab }) {
  const c = useConn();
  const proj = project.id;
  const o = c.overview.get(proj);
  /** A branch looked at by itself, against the default branch. */
  const [branch, setBranch] = useState<string | null>(null);
  // (Kept here, as finishing a worktree turns the tab to the main checkout.)
  const [note, setNote] = useState<Note | null>(null);
  useEffect(() => void conn.lookAtCheckouts(proj), [proj]);
  // Something else asked the tab for another checkout: that is what it shows.
  useEffect(() => setBranch(null), [tab.cwd]);
  // (Heard here, as the pane starts anew when the tab is turned to another folder.)
  useEffect(
    () =>
      conn.tap((m) => {
        if (m.type !== 'gitStatus' || m.proj !== proj || m.tab !== tab.id || !m.movedFrom) return;
        setNote({ ok: true, text: `The folder this tab showed no longer exists (${m.movedFrom}). It shows the project’s folder now.` });
      }),
    [proj, tab.id],
  );
  const windows = c.info?.platform === 'win32';
  const at = treeOf(tab.cwd, o?.checkouts, windows) ?? o?.checkouts.find((w) => w.main);
  const holder = branch ? o?.checkouts.find((w) => w.branch === branch) : undefined;
  return (
    <div className="git-tab">
      <CheckoutRail
        project={project}
        at={at?.path}
        branch={branch && !holder ? branch : undefined}
        onCheckout={(w) => {
          setBranch(null);
          // (Sent for the one shown too: a tab whose folder is gone is shown as the main checkout without being there.)
          if (w.path !== at?.path) setNote(null);
          conn.send({ type: 'changesDir', proj, tab: tab.id, path: w.path });
        }}
        onBranch={(b) => setBranch(b.name)}
      />
      {branch ? (
        <BranchPane key={branch} proj={proj} tab={tab.id} name={branch} main={o?.defaultBranch ?? 'the default branch'} checkedOut={!!holder} onBack={() => setBranch(null)} />
      ) : (
        <ChangesPane key={tab.cwd} proj={proj} tab={tab} onNewTab={onNewTab} note={note} setNote={setNote} onBranch={setBranch} />
      )}
    </div>
  );
}

/** What a branch adds to the default branch: its commits, and the files they changed. */
function BranchPane({ proj, tab, name, main, checkedOut, onBack }: { proj: string; tab: string; name: string; main: string; checkedOut: boolean; onBack: () => void }) {
  const c = useConn();
  const [width, setWidth] = useStoredWidth('lightshell.changesWidth', 340);
  const [work, setWork] = useState<GitBranchWorkMsg | null>(null);
  const [view, setView] = useState<'files' | 'commits'>('files');
  const [shown, setShown] = useState<{ path?: string; commit?: GitCommit; body?: string; diff?: string; clipped?: boolean; error?: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const tip = JSON.stringify([...(c.overview.get(proj)?.checkouts ?? []), ...(c.overview.get(proj)?.branches ?? [])].filter((b) => ('name' in b ? b.name : b.branch) === name).map((b) => [b.date, b.own, b.lacks]));
  useEffect(() => {
    let stale = false;
    void conn.gitBranchWork(proj, name).then((r) => {
      if (stale) return;
      setWork(r);
      if (r.ok) setShown((cur) => cur ?? (r.files[0] ? { path: r.files[0].path } : null));
    });
    return () => {
      stale = true;
    };
  }, [proj, name, tip]);
  const path = shown?.path;
  const hash = shown?.commit?.hash;
  const from = work?.from;
  const to = work?.to;
  useEffect(() => {
    if (!from || !to || (!path && !hash)) return;
    let stale = false;
    void conn.gitShow(proj, tab, hash ? { hash } : { from, to, path: path! }).then((r) => {
      if (!stale) setShown((cur) => cur && { path: cur.path, commit: cur.commit, ...(r.ok ? { body: r.body, diff: r.diff, clipped: r.clipped } : { error: r.error ?? 'The difference could not be read.' }) });
    });
    return () => {
      stale = true;
    };
  }, [proj, tab, path, hash, from, to]);
  // A worktree asked for here: the tab goes on in it.
  const wanted = useRef(false);
  useEffect(
    () =>
      conn.tap((m) => {
        if (m.type !== 'worktrees' || m.proj !== proj || !m.op || !wanted.current) return;
        wanted.current = false;
        if (m.op.ok && m.op.added) conn.send({ type: 'changesDir', proj, tab, path: m.op.added });
        else setProblem(m.op.error ?? 'The worktree was not made.');
      }),
    [proj, tab],
  );
  const files = work?.files ?? [];
  const commits = work?.commits ?? [];
  return (
    <div className="git-pane">
      <div className="git-bar">
        <span className="branch-said">
          <b>⑂ {name}</b>{' '}
          <span className="muted">
            {!work ? 'Reading…' : !commits.length ? `Everything on it is in ${main}.` : `What it adds to ${main}, in ${commits.length === 1 ? 'one commit' : `${commits.length} commits`}.`}
          </span>
        </span>
        <span className="grow" />
        {checkedOut ? (
          <button className="ghost bordered small" onClick={onBack}>
            Back to the checkout
          </button>
        ) : (
          <>
            <button
              className="ghost bordered small"
              title="Checks the branch out in a folder of its own, to go on with it; nothing else changes"
              onClick={() => {
                wanted.current = true;
                setProblem(null);
                conn.send({ type: 'worktreeAdd', proj, name });
              }}
            >
              Open as a worktree
            </button>
            <button className="ghost small" onClick={onBack}>
              Close
            </button>
          </>
        )}
      </div>
      {(problem || (work && !work.ok)) && (
        <div className="git-note bad" role="alert">
          {problem ?? work?.error}
        </div>
      )}
      <div className="changes">
        <div className="changes-list" style={{ width }}>
          <div className="seg view-pick" role="group" aria-label="What the list shows">
            <button aria-pressed={view === 'files'} onClick={() => setView('files')}>
              Files{files.length ? ` (${files.length})` : ''}
            </button>
            <button aria-pressed={view === 'commits'} onClick={() => setView('commits')}>
              Commits{commits.length ? ` (${commits.length})` : ''}
            </button>
          </div>
          {!work ? (
            <div className="hint">Reading…</div>
          ) : view === 'files' ? (
            files.length ? (
              <ul aria-label="Files changed on the branch">
                {files.map((f) => {
                  const slash = f.path.lastIndexOf('/');
                  return (
                    <li key={f.path} className={f.path === path ? 'current' : ''}>
                      <button aria-current={f.path === path} onClick={() => setShown({ path: f.path })} title={`${STATUS[f.status] ?? f.status}: ${f.from ? `${f.from} → ` : ''}${f.path}`}>
                        <span className={`st st-${f.status}`}>{f.status}</span>
                        <span className="name">{f.path.slice(slash + 1)}</span>
                        <span className="dir">{f.path.slice(0, Math.max(0, slash))}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="hint">It changes no files that {main} does not have.</div>
            )
          ) : commits.length ? (
            <ul aria-label="Commits" className="commits">
              {commits.map((x) => (
                <li key={x.hash} className={x.hash === hash ? 'current' : ''}>
                  <button aria-current={x.hash === hash} onClick={() => setShown({ commit: x })} title={`${x.short}  ${new Date(x.date).toLocaleString()}`}>
                    <span className="issue-title">{x.subject}</span>
                    <span className="issue-sub">
                      <span className="muted">
                        {x.author} · {ago(x.date)}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="hint">No commits that {main} does not have.</div>
          )}
        </div>
        <Splitter label="Resize the list of changed files" width={width} onChange={setWidth} min={200} keepRight={260} initial={340} />
        <div className="changes-diff">
          {!shown ? (
            <div className="center">
              <div className="hint">{work && !commits.length ? `Nothing here is missing from ${main}.` : 'Pick a file or a commit to see what it changed.'}</div>
            </div>
          ) : (
            <>
              <div className="changes-head">
                <span className="path">{shown.path ?? shown.commit?.short}</span>
                <span className="muted">{shown.commit ? `${shown.commit.author} · ${new Date(shown.commit.date).toLocaleString()}` : `on ${name}, against ${main}`}</span>
              </div>
              {shown.error ? (
                <div className="hint">{shown.error}</div>
              ) : shown.diff === undefined ? (
                <div className="hint">Loading…</div>
              ) : (
                <>
                  {shown.commit && <pre className="commit-message">{shown.body}</pre>}
                  <DiffView text={shown.diff || 'No differences in content.'} file={shown.path} />
                  {shown.clipped && <div className="hint">The rest of this difference is too long to show.</div>}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** What of the backend is among the uncommitted files. */
function UncommittedBackend({ proj, dir, mark }: { proj: string; dir: string; mark: string }) {
  const [changes, setChanges] = useState<BackendChange[]>([]);
  useEffect(() => {
    if (!mark) return setChanges([]);
    let off = false;
    void askBackend(proj, dir, { q: 'changed' }).then((r) => !off && setChanges(r.changes ?? []));
    return () => {
      off = true;
    };
  }, [proj, dir, mark]);
  return <BackendChanges changes={changes} dir={dir} />;
}

function ChangesPane({
  proj,
  tab,
  onNewTab,
  note,
  setNote,
  onBranch,
}: {
  proj: string;
  tab: TabView;
  onNewTab: OpenTab;
  note: Note | null;
  setNote: (n: Note | null) => void;
  /** Shows what a branch adds to the default branch. */
  onBranch: (name: string) => void;
}) {
  const [sum, setSum] = useState<Summary | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ path: string; diff: string; clipped: boolean; error?: string } | null>(null);
  const [width, setWidth] = useStoredWidth('lightshell.changesWidth', 340);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  // (What is written for one checkout is not for the next one the tab shows.)
  const key = `${proj}#${tab.id}@${tab.cwd}`;
  const [message, setMessageState] = useState(() => messages.get(key) ?? '');
  /** Files left out of the next commit. */
  const [off, setOff] = useState<Set<string>>(new Set());
  /** The operation under way. */
  const [busy, setBusy] = useState<GitAsk['op'] | 'pullCreate' | null>(null);
  /** The left column lists the uncommitted changes, or the commits made so far. */
  const [view, setView] = useState<'changes' | 'history' | 'turn'>('changes');
  /** What a Claude turn changed, when its "Review" was clicked: the files, and the one being read. */
  const [turn, setTurn] = useState<{ from: string; to: string; what?: string; files?: GitFile[]; error?: string } | null>(null);
  const [turnFile, setTurnFile] = useState<{ path: string; diff?: string; clipped?: boolean; error?: string } | null>(null);
  /** The history shows only the commits that changed this file. */
  const [histPath, setHistPath] = useState<string | null>(null);
  const [notes, setNotesState] = useState<DiffNote[]>(() => reviews.get(key) ?? []);
  const c = useConn();
  const worktrees = c.worktrees.get(proj)?.list;
  const [writing, setWriting] = useState(() => drafting.has(key));
  /** Whether Claude drafts the message by itself when the tab is opened. */
  const [auto, setAutoState] = useState(() => localStorage.getItem(AUTO_KEY) !== '0');
  const messageRef = useRef(message);
  messageRef.current = message;
  const [commits, setCommits] = useState<{ list: GitCommit[]; more: boolean; loading: boolean; error?: string } | null>(null);
  const [shown, setShown] = useState<{ commit: GitCommit; body?: string; diff?: string; clipped?: boolean; error?: string } | null>(null);
  /** Changes with every operation, so the history is read again. */
  const [epoch, setEpoch] = useState(0);
  /** The branch's pull request; undefined until GitHub has answered. */
  const [pull, setPull] = useState<GhPull | null | undefined>(undefined);
  const [pullAsk, setPullAsk] = useState(0);

  const setMessage = (v: string) => {
    setMessageState(v);
    messages.set(key, v);
  };
  const setNotes = (v: DiffNote[]) => {
    setNotesState(v);
    reviews.set(key, v);
  };
  const review = { notes, set: setNotes };

  const showTurnFile = async (t: { from: string; to: string }, path: string) => {
    setTurnFile({ path });
    const r = await conn.gitShow(proj, tab.id, { ...t, path });
    setTurnFile((cur) => (cur?.path !== path ? cur : r.ok ? { path, diff: r.diff, clipped: r.clipped } : { path, error: r.error ?? 'The difference could not be read.' }));
  };
  useWant<ChangesWant>(key, (w) => {
    if (w.turn) {
      const t = w.turn;
      setTurn(t);
      setTurnFile(null);
      setView('turn');
      void conn.gitRange(proj, tab.id, t.from, t.to).then((r) => {
        setTurn((cur) => (cur?.to !== t.to || cur.from !== t.from ? cur : r.ok ? { ...t, files: r.files } : { ...t, files: [], error: r.error }));
        if (r.ok && r.files[0]) void showTurnFile(t, r.files[0].path);
      });
    } else if (w.history) {
      setHistPath(w.history);
      setShown(null);
      setView('history');
    }
  });

  /**
   * Has Claude write the message. Asked for by the person (`asked`) it replaces what is in the box;
   * otherwise it lands only in a box left as it was, and not at all while the changes are the ones
   * the last message was written for.
   */
  const draftMessage = async (paths: string[] | undefined, asked: boolean) => {
    if (drafting.has(key)) return undefined;
    const was = messageRef.current;
    drafting.add(key);
    setWriting(true);
    const r = await conn.gitMessage(proj, tab.id, paths, asked ? undefined : drafted.get(key)?.sig);
    drafting.delete(key);
    setWriting(false);
    if (!r.ok) drafted.set(key, { ...(drafted.get(key) ?? { text: '' }), failed: Date.now() });
    else if (r.text && (asked || (messages.get(key) ?? '') === was)) {
      drafted.set(key, { text: r.text, sig: r.sig, from: r.from });
      // The tab may have been left meanwhile: the message waits there for the next visit.
      setMessage(r.text);
    }
    return r;
  };
  const hasFiles = !!sum?.files.length;
  const merging = !!sum?.merging;
  /** Claude is in the middle of a turn in this checkout. */
  const working = !!hub.workingClaude(tab.cwd);
  useEffect(() => {
    if (!auto || !hasFiles || merging || working) return;
    const d = drafted.get(key);
    const cur = messageRef.current;
    // Not while Claude is still changing files here: the message would be out of date at once.
    // The person's own words stay; a draft nobody touched may be replaced by a newer one.
    if (cur.trim() && cur !== d?.text) return;
    if (d?.failed && Date.now() - d.failed < 5 * 60_000) return;
    void draftMessage(undefined, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, auto, hasFiles, merging, working]);
  const setAuto = (on: boolean) => {
    setAutoState(on);
    localStorage.setItem(AUTO_KEY, on ? '1' : '0');
  };

  const sumRef = useRef(sum);
  sumRef.current = sum;

  const loadCommits = useCallback(
    async (skip: number) => {
      setCommits((c) => ({ list: skip ? (c?.list ?? []) : (c?.list ?? []), more: c?.more ?? false, loading: true }));
      const r = await conn.gitLog(proj, tab.id, skip, histPath ?? undefined);
      setCommits((c) => ({ list: skip ? [...(c?.list ?? []), ...r.commits] : r.commits, more: r.more, loading: false, error: r.ok ? undefined : r.error }));
    },
    [proj, tab.id, histPath],
  );
  const head = sum?.branch;
  const ahead = sum?.ahead;
  useEffect(() => {
    if (view === 'history') void loadCommits(0);
  }, [view, head, ahead, epoch, loadCommits]);

  const showCommit = async (commit: GitCommit) => {
    setShown({ commit });
    const r = await conn.gitShow(proj, tab.id, { hash: commit.hash });
    setShown((cur) => (cur?.commit.hash !== commit.hash ? cur : r.ok ? { commit, body: r.body, diff: r.diff, clipped: r.clipped } : { commit, error: r.error ?? 'The commit could not be read.' }));
  };

  const refresh = useCallback(() => {
    conn.send({ type: 'gitStatus', proj, tab: tab.id });
    if (pickedRef.current) conn.send({ type: 'gitDiff', proj, tab: tab.id, path: pickedRef.current });
  }, [proj, tab.id]);

  useEffect(() => {
    const off = conn.tap((m) => {
      if ((m.type !== 'gitStatus' && m.type !== 'gitDiff') || m.proj !== proj || m.tab !== tab.id) return;
      if (m.type === 'gitStatus') {
        const { type: _t, proj: _p, tab: _b, movedFrom: _m, ...rest } = m;
        setSum(rest);
        // Follow the list: drop a file that is no longer changed, pick the first when none is picked.
        const cur = pickedRef.current;
        if (!m.files.some((f) => f.path === cur)) {
          const first = m.files[0]?.path ?? null;
          setPicked(first);
          setDiff(null);
          if (first) conn.send({ type: 'gitDiff', proj, tab: tab.id, path: first });
        }
      } else if (m.path === pickedRef.current) setDiff({ path: m.path, diff: m.diff, clipped: m.clipped, error: m.error });
    });
    refresh();
    // Stay current while the tab is in view: files change under it as commands and Claude run.
    const timer = window.setInterval(() => {
      if (!document.hidden && conn.status === 'online') refresh();
    }, 4000);
    const onFocus = () => refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      off();
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [proj, tab.id, refresh]);

  // The branch's pull request, asked for again when the branch changes or something was pushed.
  const github = sum?.github;
  const branch = sum?.branch;
  const onDefault = !!sum && sum.branch === sum.defaultBranch;
  useEffect(() => {
    setPull(undefined);
    if (!github || !branch || onDefault) return;
    let stale = false;
    void conn.gh(proj, tab.id, { q: 'pull' }).then((r) => {
      if (!stale) setPull(r.ok ? (r.pull ?? null) : undefined);
    });
    return () => {
      stale = true;
    };
  }, [proj, tab.id, github, branch, onDefault, pullAsk]);

  const pick = (path: string) => {
    setPicked(path);
    setDiff(null);
    conn.send({ type: 'gitDiff', proj, tab: tab.id, path });
  };

  const run = async (ask: GitAsk): Promise<GitDone> => {
    const doing = DISTURBS[ask.op];
    if (doing && !mayDisturb(sumRef.current?.root ?? tab.cwd, doing)) return { type: 'gitDone', proj, tab: tab.id, id: 0, op: ask.op, ok: false };
    setBusy(ask.op);
    setNote(null);
    const was = sumRef.current?.branch;
    const r = await conn.gitOp(proj, tab.id, ask);
    setBusy(null);
    setEpoch((n) => n + 1);
    // After a merge that left this checkout on the default branch, the merged branch can go.
    setNote({ ok: r.ok, text: r.text, error: r.error, diverged: r.diverged, conflicts: r.conflicts, op: ask.op, url: r.url, unmerged: r.unmerged, left: r.ok && ask.op === 'mergeToMain' && /You are on/.test(r.text ?? '') ? was : undefined });
    if (r.ok && (ask.op === 'push' || (ask.op === 'commit' && ask.push))) setPullAsk((n) => n + 1);
    if (pickedRef.current) conn.send({ type: 'gitDiff', proj, tab: tab.id, path: pickedRef.current });
    return r;
  };

  // A worktree asked for from the branch menu: when it is there, the tab goes on in it.
  const wantTree = useRef(false);
  useEffect(
    () =>
      conn.tap((m) => {
        if (m.type !== 'worktrees' || m.proj !== proj || !m.op || !wantTree.current) return;
        wantTree.current = false;
        setBusy(null);
        if (m.op.ok && m.op.added) conn.send({ type: 'changesDir', proj, tab: tab.id, path: m.op.added });
        else setNote({ ok: false, error: m.op.error ?? 'The worktree was not made.' });
      }),
    [proj, tab.id],
  );
  const makeWorktree = (name: string) => {
    wantTree.current = true;
    setBusy('branch');
    setNote(null);
    conn.send({ type: 'worktreeAdd', proj, name });
  };

  if (!sum) return <div className="center"><div className="hint">Reading changes…</div></div>;
  if (sum.error)
    return (
      <div className="center">
        <div className="hint">
          {sum.error}
          <br />
          {sum.noRepo ? (
            <>
              git keeps the history of a project, and is what GitHub shares.
              <br />
              <button className="primary small" disabled={!!busy} onClick={() => void run({ op: 'init' })}>
                Start a git repository here
              </button>
            </>
          ) : (
            <button className="link" onClick={refresh}>
              Try again
            </button>
          )}
          {note?.error && (
            <div className="msg error" role="alert">
              {note.error}
            </div>
          )}
        </div>
      </div>
    );

  const file = sum.files.find((f) => f.path === picked);
  const chosen = sum.files.filter((f) => !off.has(f.path));
  const main = sum.defaultBranch;
  const side = !!sum.branch && !!main && sum.branch !== main && !sum.unborn;
  const tracked = !!sum.upstream && !sum.gone;
  const canPush = !!sum.remote && !!sum.branch && !sum.unborn && (!tracked || !!sum.ahead);
  const commit = (push: boolean) => {
    if (!message.trim() || !chosen.length || busy) return;
    void run({ op: 'commit', message, paths: chosen.length === sum.files.length ? undefined : chosen.map((f) => f.path), push }).then((r) => {
      if (r.ok) {
        setMessage('');
        setOff(new Set());
      }
    });
  };
  const writeMessage = async () => {
    const r = await draftMessage(chosen.length === sum.files.length ? undefined : chosen.map((f) => f.path), true);
    if (r && !r.ok) setNote({ ok: false, error: r.error ?? 'Claude did not write a message.' });
  };
  const draft = drafted.get(key);
  const askClaudeToResolve = () => {
    const files = sum.files.filter((f) => f.status === 'U').map((f) => f.path);
    onNewTab('claude', tab.cwd, {
      title: 'Resolve conflicts',
      draft:
        `A merge is in progress in this checkout (branch ${sum.branch}) and stopped at conflicts${files.length ? ` in: ${files.join(', ')}` : ''}. ` +
        'Look at both sides of each conflict, resolve them so that the intent of both changes is kept, and remove the conflict markers. ' +
        'Run the tests if the project has any. Do not commit: tell me what you decided for each file, and I will commit from the Changes tab.',
    });
  };
  const issue = issueOf(sum.branch);
  /** Commits of this branch that are not in the default branch. */
  const own = (side && c.overview.get(proj)?.checkouts.find((w) => w.branch === sum.branch)?.own) || 0;
  /** This checkout, when it is a worktree and not the main one. */
  const worktree = worktrees?.find((w) => !w.main && w.path === sum.root);
  const finish = (force: boolean) => {
    const merged = pull?.state === 'merged';
    const ask = force && !merged
      ? `${sum.branch} has commits that are not in ${main}. Remove the worktree and delete the branch anyway? The commits are lost.`
      : `Finish the work on ${sum.branch}?\nThis removes the worktree, closes the tabs opened in it, deletes the branch here${sum.remote ? ` and on ${sum.remote}` : ''}, and pulls ${main}.`;
    if (confirm(ask)) void run({ op: 'finish', force: force || merged });
  };
  const sendReview = () => {
    hub.askClaude(reviewText(notes, sum.branch), { cwd: sum.root, title: 'Review' });
    setNotes([]);
  };
  const discard = (path: string, isNew: boolean) => {
    if (confirm(isNew ? `Delete the new file ${path}? This cannot be undone.` : `Throw away the changes to ${path}? This cannot be undone.`)) void run({ op: 'discard', paths: [path] });
  };
  const openPull = async () => {
    setBusy('pullCreate');
    setNote(null);
    const r = await conn.gh(proj, tab.id, { q: 'pullCreate' });
    setBusy(null);
    setNote(r.ok ? { ok: true, text: 'Opened a pull request.', url: r.url } : { ok: false, error: r.error });
    if (r.ok) setPull(r.pull ?? null);
    refresh();
  };

  return (
    <div className="git-pane">
      <div className="git-bar">
        <BranchMenu proj={proj} tab={tab.id} sum={sum} busy={!!busy} run={run} onWorktree={makeWorktree} />
        {sum.ahead ? <span className="badge" title={`${sum.ahead} ${sum.ahead === 1 ? 'commit is' : 'commits are'} not pushed yet`}>↑{sum.ahead}</span> : null}
        {sum.behind ? <span className="badge warn" title={`${sum.behind} ${sum.behind === 1 ? 'commit' : 'commits'} on ${sum.upstream} not pulled yet`}>↓{sum.behind}</span> : null}
        {!sum.remote ? (
          <PublishBox sum={sum} busy={!!busy} run={run} />
        ) : (
          <>
            <button
              className="ghost bordered small"
              disabled={!!busy}
              onClick={() => void run({ op: 'fetch' })}
              title={`Ask ${sum.remote} what is new, without changing anything here.${sum.fetchError ? `\nThe last check failed: ${sum.fetchError}` : sum.fetched ? `\nLast checked ${ago(sum.fetched)}.` : ''}`}
            >
              {busy === 'fetch' ? 'Checking…' : 'Fetch'}
              {sum.fetchError ? ' ⚠' : ''}
            </button>
            <button
              className={`${sum.behind ? 'primary' : 'ghost bordered'} small`}
              disabled={!!busy || !tracked}
              onClick={() => void run({ op: 'pull' })}
              title={tracked ? `Bring the new commits of ${sum.upstream} here` : 'This branch is not on the remote yet, so there is nothing to pull'}
            >
              {busy === 'pull' ? 'Pulling…' : `Pull${sum.behind ? ` ↓${sum.behind}` : ''}`}
            </button>
            <button
              className={`${canPush ? 'primary' : 'ghost bordered'} small`}
              disabled={!!busy || !canPush}
              onClick={() => void run({ op: 'push' })}
              title={!sum.branch ? 'No branch is checked out' : sum.unborn ? 'There is no commit yet' : tracked ? (sum.ahead ? `Send your ${sum.ahead === 1 ? 'commit' : `${sum.ahead} commits`} to ${sum.upstream}` : 'Everything is pushed') : `Put this branch on ${sum.remote}`}
            >
              {busy === 'push' ? 'Pushing…' : tracked ? `Push${sum.ahead ? ` ↑${sum.ahead}` : ''}` : 'Publish branch'}
            </button>
          </>
        )}
        {!sum.unborn && !sum.merging && (sum.files.length > 0 || !!sum.stashes) && <span className="sep" aria-hidden="true" />}
        {!sum.unborn && !sum.merging && sum.files.length > 0 && (
          <button className="ghost small" disabled={!!busy} title="Put all uncommitted changes aside, new files too, and leave the checkout clean. Unstash brings them back." onClick={() => void run({ op: 'stash' })}>
            {busy === 'stash' ? 'Stashing…' : 'Stash'}
          </button>
        )}
        {!!sum.stashes && !sum.merging && (
          <button className="ghost bordered small" disabled={!!busy} title={`Bring back the changes that were put aside last${sum.stashes > 1 ? ` (${sum.stashes} sets are waiting)` : ''}`} onClick={() => void run({ op: 'stashPop' })}>
            {busy === 'stashPop' ? 'Unstashing…' : `Unstash${sum.stashes > 1 ? ` (${sum.stashes})` : ''}`}
          </button>
        )}
        {side && (
          <>
            <span className="sep" aria-hidden="true" />
            <button
              className="ghost bordered small"
              disabled={!!busy || !!sum.merging}
              title={`Add this branch's commits to ${main}, on this computer. Push ${main} afterwards to share it.`}
              onClick={() => {
                if (confirm(`Merge ${sum.branch} into ${main}?`)) void run({ op: 'mergeToMain' });
              }}
            >
              {busy === 'mergeToMain' ? 'Merging…' : `Merge into ${main}`}
            </button>
            <button className="ghost small" disabled={!!busy || !!sum.merging} title={`Bring the commits of ${main} into this branch`} onClick={() => void run({ op: 'mergeFromMain' })}>
              {busy === 'mergeFromMain' ? 'Merging…' : `Update from ${main}`}
            </button>
          </>
        )}
        {sum.github && side && pull !== undefined && (
          <>
            <span className="sep" aria-hidden="true" />
            {pull && pull.state !== 'closed' ? (
              <Out href={pull.url} className={`pull ${pull.state}`} title={`${pull.title}\nOpens on GitHub`}>
                {pull.state === 'merged' ? 'Merged' : pull.draft ? 'Draft' : 'Pull request'} #{pull.number}
                {pull.checks && pull.state === 'open' ? <span className={`checks ${pull.checks}`}> {CHECKS[pull.checks]}</span> : null} ↗
              </Out>
            ) : (
              <button className="ghost bordered small" disabled={!!busy} title={`Push this branch and ask on GitHub to merge it into ${main}`} onClick={() => void openPull()}>
                {busy === 'pullCreate' ? 'Opening…' : 'Open pull request'}
              </button>
            )}
          </>
        )}
        {worktree && side && (
          <>
            <span className="sep" aria-hidden="true" />
            <button
              className={`${pull?.state === 'merged' ? 'primary' : 'ghost bordered'} small`}
              disabled={!!busy || !!sum.merging || sum.files.length > 0}
              title={
                sum.files.length
                  ? 'Commit or discard the changes here first'
                  : `When this work is in ${main}: removes the worktree, closes the tabs opened in it, deletes the branch here${sum.remote ? ` and on ${sum.remote}` : ''}, and pulls ${main}`
              }
              onClick={() => finish(false)}
            >
              {busy === 'finish' ? 'Finishing…' : 'Finish…'}
            </button>
          </>
        )}
        {issue > 0 && sum.github && (
          <button className="ghost small issue-chip" title={`This branch was made for issue #${issue}. Open it in the Issues tab.`} onClick={() => hub.openIssues({ issue })}>
            ◉ #{issue}
          </button>
        )}
        <span className="grow" />
        {sum.github ? (
          <Out href={`https://github.com/${sum.github}`} className="repo" title="Open the repository on GitHub">
            {sum.github} ↗
          </Out>
        ) : sum.remoteUrl ? (
          <span className="repo" title={sum.remoteUrl}>
            {sum.remoteUrl}
          </span>
        ) : null}
      </div>
      {sum.merging && (
        <div className="git-note warn">
          <span>
            A merge is waiting here. Settle the files marked <b>U</b> (you can ask Claude to), then commit to finish it.
          </span>
          <button className="primary small" disabled={!!busy} title="Opens a Claude tab in this checkout with the request written out, for you to read and send" onClick={askClaudeToResolve}>
            Ask Claude to resolve
          </button>
          <button className="ghost bordered small" disabled={!!busy} onClick={() => confirm('Abort the merge and put the files back as they were before it?') && void run({ op: 'mergeAbort' })}>
            Abort merge
          </button>
        </div>
      )}
      {sum.gone && <div className="git-note">The branch {sum.upstream} was deleted on the remote. Push to put it back, or switch to another branch.</div>}
      {note && (note.text || note.error) && (
        <div className={`git-note${note.ok && !note.error ? ' ok' : ' bad'}`} role={note.error ? 'alert' : 'status'}>
          <span>
            {note.text}
            {note.text && note.error ? ' ' : ''}
            {note.error}
            {note.url && (
              <>
                {' '}
                <Out href={note.url}>{note.url.replace(/^https?:\/\//, '')} ↗</Out>
              </>
            )}
          </span>
          {note.diverged && (
            <>
              <button className="primary small" disabled={!!busy} title="Joins the two with a merge commit; conflicts are settled here" onClick={() => void run({ op: 'pull', how: 'merge' })}>
                Pull and merge
              </button>
              <button className="ghost bordered small" disabled={!!busy} title="Puts your commits after the remote's; nothing changes if they conflict" onClick={() => void run({ op: 'pull', how: 'rebase' })}>
                Pull and rebase
              </button>
            </>
          )}
          {note.op === 'mergeToMain' && note.conflicts && (
            <button className="primary small" disabled={!!busy} onClick={() => void run({ op: 'mergeFromMain' })}>
              Merge {main} into {sum.branch}
            </button>
          )}
          {note.op === 'finish' && note.unmerged && (
            <button className="danger small" disabled={!!busy} onClick={() => finish(true)}>
              Finish anyway
            </button>
          )}
          {note.op === 'mergeToMain' && note.ok && worktree && !note.left && (
            <button className="ghost bordered small" disabled={!!busy || sum.files.length > 0} title="Removes this worktree, closes the tabs opened in it and deletes the branch" onClick={() => finish(false)}>
              Finish this worktree…
            </button>
          )}
          {note.left && (
            <button
              className="ghost bordered small"
              disabled={!!busy}
              title={`Its commits are in ${main} now`}
              onClick={() => confirm(`Delete the branch ${note.left}? Its commits are in ${main} now.`) && void run({ op: 'deleteBranch', name: note.left!, remote: false })}
            >
              Delete branch {note.left}
            </button>
          )}
          <button className="x" aria-label="Dismiss" onClick={() => setNote(null)}>
            ×
          </button>
        </div>
      )}
      <div className="changes">
        <div className="changes-list" style={{ width }}>
          <div className="seg view-pick" role="group" aria-label="What the list shows">
            <button aria-pressed={view === 'changes'} onClick={() => setView('changes')}>
              Changes{sum.files.length ? ` (${sum.files.length})` : ''}
            </button>
            <button aria-pressed={view === 'history'} onClick={() => setView('history')}>
              History
            </button>
            {own > 0 && (
              <button aria-pressed={false} onClick={() => onBranch(sum.branch!)} title={`All that ${sum.branch} adds to ${main}: ${own === 1 ? '1 commit' : `${own} commits`} and the files changed in ${own === 1 ? 'it' : 'them'}`}>
                Not in {main} ({own})
              </button>
            )}
            {turn && (
              <button aria-pressed={view === 'turn'} onClick={() => setView('turn')} title={turn.what ? `What changed for ${turn.what}` : 'What Claude changed in the turn you asked to review'}>
                {turn.what ? 'The work' : "Claude's turn"}
              </button>
            )}
          </div>
          {view === 'turn' && turn ? (
            <>
              <div className="list-note">
                <span>{turn.what ? `What changed for ${turn.what}` : 'What Claude changed in that turn'}{turn.files ? `: ${turn.files.length} ${turn.files.length === 1 ? 'file' : 'files'}` : ''}. Click a line to comment on it.</span>
                <button
                  className="link"
                  onClick={() => {
                    setTurn(null);
                    setView('changes');
                  }}
                >
                  Back to all changes
                </button>
              </div>
              {turn.error ? (
                <div className="hint">{turn.error}</div>
              ) : !turn.files ? (
                <div className="hint">Reading…</div>
              ) : (
                <ul aria-label="Files changed in the turn">
                  {turn.files.map((f) => {
                    const slash = f.path.lastIndexOf('/');
                    return (
                      <li key={f.path} className={f.path === turnFile?.path ? 'current' : ''}>
                        <button aria-current={f.path === turnFile?.path} onClick={() => void showTurnFile(turn, f.path)} title={`${STATUS[f.status] ?? f.status}: ${f.from ? `${f.from} → ` : ''}${f.path}`}>
                          <span className={`st st-${f.status}`}>{f.status}</span>
                          <span className="name">{f.path.slice(slash + 1)}</span>
                          <span className="dir">{f.path.slice(0, Math.max(0, slash))}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          ) : view === 'history' ? (
            <>
            {histPath && (
              <div className="list-note">
                <span title={histPath}>Commits that changed {histPath.split(/[\\/]/).pop()}</span>
                <button className="link" onClick={() => setHistPath(null)}>
                  Show all commits
                </button>
              </div>
            )}
            {!commits ? (
              <div className="hint">Reading the history…</div>
            ) : commits.error ? (
              <div className="hint">{commits.error}</div>
            ) : !commits.list.length ? (
              <div className="hint">{commits.loading ? 'Reading the history…' : 'No commits yet.'}</div>
            ) : (
              <ul aria-label="Commits" className="commits">
                {commits.list.map((c) => (
                  <li key={c.hash} className={shown?.commit.hash === c.hash ? 'current' : ''}>
                    <button aria-current={shown?.commit.hash === c.hash} onClick={() => void showCommit(c)} title={`${c.short}  ${new Date(c.date).toLocaleString()}`}>
                      <span className="issue-title">
                        {c.unpushed && (
                          <span className="unpushed" title="Not pushed yet">
                            ↑{' '}
                          </span>
                        )}
                        {c.subject}
                      </span>
                      <span className="issue-sub">
                        {c.refs?.map((r) => (
                          <span className="gh-label" key={r}>
                            {r}
                          </span>
                        ))}
                        <span className="muted">
                          {c.author} · {ago(c.date)}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
                {commits.more && (
                  <li>
                    <button className="link" disabled={commits.loading} onClick={() => void loadCommits(commits.list.length)}>
                      {commits.loading ? 'Loading…' : 'Load older commits'}
                    </button>
                  </li>
                )}
              </ul>
            )}
            </>
          ) : (
          <>
          <UncommittedBackend proj={proj} dir={tab.cwd} mark={sum.files.map((f) => f.status + f.path).filter((f) => f.includes('xcitedb/')).join('|')} />
          <div className="commit-box">
            <textarea
              rows={Math.min(8, Math.max(2, message.split('\n').length))}
              value={message}
              aria-busy={writing}
              className={writing && !message.trim() ? 'awaiting' : undefined}
              placeholder={sum.files.length ? (writing ? 'Claude is writing a message…' : sum.merging ? 'Message for the merge commit' : 'What did you change? (commit message)') : 'Nothing to commit'}
              aria-label="Commit message"
              disabled={!sum.files.length}
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  commit(false);
                }
              }}
            />
            {writing && (
              <div className="drafted writing" role="status">
                <span className="spinner" /> Writing a commit message from the changes… It appears here in a few seconds; what you type yourself is kept.
              </div>
            )}
            {!writing && draft?.text && draft.text === message && (
              <div className="drafted">
                Written by Claude from the changes
                {draft.from?.issue ? `, issue #${draft.from.issue}` : ''}
                {draft.from?.turns ? ` and ${draft.from.turns === 1 ? 'a Claude turn' : `${draft.from.turns} Claude turns`}` : ''}. Edit it as you like.
              </div>
            )}
            <div className="row">
              <label className="all" title="Which files go into the commit">
                <input
                  type="checkbox"
                  disabled={!sum.files.length}
                  checked={!!sum.files.length && chosen.length === sum.files.length}
                  ref={(el) => {
                    if (el) el.indeterminate = chosen.length > 0 && chosen.length < sum.files.length;
                  }}
                  onChange={(e) => setOff(e.target.checked ? new Set() : new Set(sum.files.map((f) => f.path)))}
                />
                {chosen.length === sum.files.length ? `${sum.files.length} ${sum.files.length === 1 ? 'file' : 'files'}` : `${chosen.length} of ${sum.files.length}`}
              </label>
              {issue > 0 && sum.files.length > 0 && !new RegExp(`#${issue}\\b`).test(message) && (
                <button className="ghost small" title={`Adds “Fixes #${issue}” to the message, so the issue closes when this commit reaches ${main}`} onClick={() => setMessage(`${message.trimEnd()}${message.trim() ? '\n\n' : ''}Fixes #${issue}`)}>
                  + Fixes #{issue}
                </button>
              )}
              <button className="ghost small" disabled={writing || !chosen.length} onClick={() => void writeMessage()} title="Claude reads the ticked changes, the issue the branch is for and what it was asked in Claude tabs, and writes a message here, for you to edit. It commits nothing.">
                {writing ? 'Writing…' : '✳ Write message'}
              </button>
              <label className="auto" title="Claude writes the message by itself when this tab is opened with changes and an empty message box, from the changes, the issue the branch is for and what Claude was asked. Each message is a small request to Claude.">
                <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
                auto
              </label>
              <button className="primary small" disabled={!!busy || !message.trim() || !chosen.length} onClick={() => commit(false)} title="Record the ticked files as a commit (Ctrl+Enter)">
                {busy === 'commit' ? 'Committing…' : 'Commit'}
              </button>
              {sum.remote && (
                <button className="ghost bordered small" disabled={!!busy || !message.trim() || !chosen.length} onClick={() => commit(true)} title={`Commit, then push to ${sum.remote}`}>
                  Commit and push
                </button>
              )}
            </div>
          </div>
          {sum.files.length === 0 ? (
            <div className="hint">Nothing has changed since the last commit.</div>
          ) : (
            <ul aria-label="Changed files">
              {sum.files.map((f) => {
                const slash = f.path.lastIndexOf('/');
                return (
                  <li key={f.path} className={f.path === picked ? 'current' : ''}>
                    <input
                      type="checkbox"
                      aria-label={`Include ${f.path} in the commit`}
                      checked={!off.has(f.path)}
                      disabled={!!sum.merging}
                      onChange={(e) => {
                        const next = new Set(off);
                        if (e.target.checked) next.delete(f.path);
                        else next.add(f.path);
                        setOff(next);
                      }}
                    />
                    <button
                      aria-current={f.path === picked}
                      onClick={() => pick(f.path)}
                      title={`${STATUS[f.status] ?? f.status}: ${f.from ? `${f.from} → ` : ''}${f.path}`}
                    >
                      <span className={`st st-${f.status === '?' ? 'new' : f.status}`}>{f.status === '?' ? 'N' : f.status}</span>
                      <span className="name">{f.path.slice(slash + 1)}</span>
                      <span className="dir">{f.path.slice(0, Math.max(0, slash))}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          </>
          )}
        </div>
        <Splitter label="Resize the list of changed files" width={width} onChange={setWidth} min={200} keepRight={260} initial={340} />
        <div className="changes-diff">
          {notes.length > 0 && (
            <div className="review-bar" role="status">
              <span>
                {notes.length === 1 ? '1 comment' : `${notes.length} comments`} for Claude
                <span className="muted"> · {[...new Set(notes.map((n) => n.file.split('/').pop()))].join(', ')}</span>
              </span>
              <span className="grow" />
              <button className="primary small" title="Writes the comments into the message box of the Claude tab working in this checkout, for you to read and send" onClick={sendReview}>
                Send to Claude
              </button>
              <button className="ghost small" onClick={() => confirm('Throw away the comments?') && setNotes([])}>
                Clear
              </button>
            </div>
          )}
          {view === 'turn' && turn ? (
            !turnFile ? (
              <div className="center">
                <div className="hint">{turn.files && !turn.files.length ? (turn.error ?? 'Nothing differs.') : 'Pick a file to see what the turn changed in it.'}</div>
              </div>
            ) : (
              <>
                <div className="changes-head">
                  <span className="path">{turnFile.path}</span>
                  <span className="muted">{turn?.what ? `for ${turn.what}` : "in Claude's turn"}</span>
                  <span className="grow" />
                  <button className="ghost" onClick={() => conn.send({ type: 'fsReveal', proj, path: turnFile.path, base: sum.root, from: tab.id })}>
                    Open in Files
                  </button>
                </div>
                {turnFile.error ? (
                  <div className="hint">{turnFile.error}</div>
                ) : turnFile.diff === undefined ? (
                  <div className="hint">Loading…</div>
                ) : (
                  <>
                    <DiffView text={turnFile.diff || 'No differences in content.'} file={turnFile.path} review={review} />
                    {turnFile.clipped && <div className="hint">The rest of this difference is too long to show.</div>}
                  </>
                )}
              </>
            )
          ) : view === 'history' ? (
            !shown ? (
              <div className="center">
                <div className="hint">Pick a commit to see what it changed.</div>
              </div>
            ) : (
              <>
                <div className="changes-head">
                  <span className="path">{shown.commit.short}</span>
                  <span className="muted">
                    {shown.commit.author} · {new Date(shown.commit.date).toLocaleString()}
                    {shown.commit.unpushed ? ' · not pushed yet' : ''}
                  </span>
                </div>
                {shown.error ? (
                  <div className="hint">{shown.error}</div>
                ) : shown.diff === undefined ? (
                  <div className="hint">Loading…</div>
                ) : (
                  <>
                    <pre className="commit-message">{shown.body}</pre>
                    <DiffView text={shown.diff || 'This commit changed no files.'} review={review} />
                    {shown.clipped && <div className="hint">The rest of this difference is too long to show.</div>}
                  </>
                )}
              </>
            )
          ) : file ? (
            <>
              <div className="changes-head">
                <span className="path">{file.path}</span>
                <span className="muted">{STATUS[file.status] ?? file.status}</span>
                <span className="grow" />
                {file.status !== 'D' && (
                  <button className="ghost" onClick={() => conn.send({ type: 'fsReveal', proj, path: file.path, base: sum.root, from: tab.id })}>
                    Open in Files
                  </button>
                )}
                <button className="ghost danger-text" disabled={!!busy} title={file.status === '?' ? 'Delete this new file' : 'Throw away the changes to this file and go back to the last commit'} onClick={() => discard(file.path, file.status === '?')}>
                  {file.status === '?' ? 'Delete' : 'Discard'}
                </button>
              </div>
              {!diff ? (
                <div className="hint">Loading…</div>
              ) : diff.error ? (
                <div className="hint">{diff.error}</div>
              ) : (
                <>
                  <DiffView text={diff.diff || 'No differences in content (for example, only the file mode changed).'} file={file.path} review={review} />
                  {diff.clipped && <div className="hint">The rest of this difference is too long to show.</div>}
                </>
              )}
            </>
          ) : (
            <div className="center">
              <div className="hint">
                {sum.files.length
                  ? 'Pick a file to see what changed.'
                  : sum.unborn
                    ? 'This repository has no commit yet. Files you add will be listed here, ready for the first one.'
                    : sum.ahead
                      ? `Everything is committed. ${sum.ahead === 1 ? 'One commit is' : `${sum.ahead} commits are`} waiting to be pushed.`
                      : 'Changes made by you or Claude will be listed here.'}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
