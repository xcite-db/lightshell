// The quick switcher (Ctrl+K): type a few letters to get to a tab, a file, a branch or an issue.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { CpView, GhIssue, GitBranch, ProjectView, TabType } from '../../server/src/protocol.ts';
import { askBackend, KIND_WORD, useBackend } from './backendData.ts';
import { conn, useConn } from './conn.ts';
import { hub, mayDisturb } from './hub.ts';
import { tabGlyph } from './NewTab.tsx';

interface Item {
  kind: string;
  label: string;
  /** Said after the label, muted. */
  sub?: string;
  /** What the typed text is matched against, besides the label. */
  also?: string;
  run: () => void;
}

const ICON = (kind: TabType) => tabGlyph(kind);
const MAX = 50;

/** Every word typed must be somewhere in the item; earlier and tighter matches come first. */
function score(item: Item, words: string[]): number {
  const label = item.label.toLowerCase();
  const all = `${label} ${(item.also ?? '').toLowerCase()} ${item.kind.toLowerCase()}`;
  let s = 0;
  for (const w of words) {
    const at = label.indexOf(w);
    if (at >= 0) s += at === 0 || /[\s/._-]/.test(label[at - 1]) ? 0 : 1;
    else if (all.includes(w)) s += 3;
    else return -1;
  }
  return s + label.length / 1000;
}

export function Palette({
  projects,
  project,
  newTabs,
  onPickTab,
  onXcite,
  onClose,
}: {
  projects: ProjectView[];
  project: ProjectView | undefined;
  newTabs: { kind: TabType; label: string; agent?: string }[];
  onPickTab: (proj: string, tab: string) => void;
  /** Opens the box that connects a project to XCiteDB. */
  onXcite: (proj: string) => void;
  onClose: () => void;
}) {
  const update = useConn().update;
  const [text, setText] = useState('');
  const [at, setAt] = useState(0);
  const [files, setFiles] = useState<{ root: string; files: string[] } | null>(null);
  const [branches, setBranches] = useState<GitBranch[]>([]);
  const [issues, setIssues] = useState<GhIssue[]>([]);
  const list = useRef<HTMLUListElement>(null);
  const proj = project?.id;
  const backend = useBackend(proj, project?.root);
  const [view, setView] = useState<CpView | null>(null);
  useEffect(() => {
    if (!proj || !backend?.connected) return;
    let gone = false;
    void askBackend(proj, undefined, { q: 'compare' }).then((r) => !gone && r.view && setView(r.view));
    return () => {
      gone = true;
    };
  }, [proj, backend?.connected]);

  useEffect(() => {
    if (!proj) return;
    let gone = false;
    void conn.gitFiles(proj).then((r) => !gone && r.ok && r.root && setFiles({ root: r.root, files: r.files }));
    void conn.gitBranches(proj, undefined).then((r) => !gone && setBranches(r.list ?? []));
    if (conn.repo.get(proj)?.github) void conn.gh(proj, undefined, { q: 'issues', open: true }).then((r) => !gone && r.ok && setIssues(r.issues ?? []));
    return () => {
      gone = true;
    };
  }, [proj]);

  const items = useMemo(() => {
    const out: Item[] = [];
    for (const p of projects) {
      // The project on screen first.
      if (p.id !== proj) continue;
      for (const t of p.tabs) out.push({ kind: 'Tab', label: `${ICON(t.type)} ${t.title}`, sub: t.cwd === p.root ? undefined : t.cwd.split(/[\\/]/).pop(), also: t.type, run: () => onPickTab(p.id, t.id) });
    }
    for (const p of projects) {
      if (p.id === proj) continue;
      for (const t of p.tabs) out.push({ kind: 'Tab', label: `${ICON(t.type)} ${t.title}`, sub: p.name, also: `${p.name} ${t.type}`, run: () => onPickTab(p.id, t.id) });
    }
    if (proj) {
      for (const k of newTabs) out.push({ kind: 'New tab', label: `New ${k.label} tab`, run: () => hub.newTab(k.kind, undefined, { agent: k.agent }) });
      for (const i of issues) out.push({ kind: 'Issue', label: `#${i.number} ${i.title}`, sub: i.author, run: () => hub.openIssues({ issue: i.number }) });
      for (const b of branches) {
        if (b.current || b.worktree) continue;
        out.push({
          kind: 'Branch',
          label: b.name,
          sub: b.remote ? `only on ${b.remote}` : 'switch to it',
          run: () => {
            if (!mayDisturb(project?.root, 'Switching branch')) return;
            void conn.gitOp(proj, undefined, { op: 'switch', name: b.name, remote: b.remote }).then((r) => {
              if (!r.ok) conn.fail(r.error ?? `Could not switch to ${b.name}.`);
            });
          },
        });
      }
      for (const f of files?.files ?? []) {
        const slash = f.lastIndexOf('/');
        out.push({ kind: 'File', label: f.slice(slash + 1), sub: f.slice(0, Math.max(0, slash)), also: f, run: () => conn.send({ type: 'fsReveal', proj, path: f, base: files!.root }) });
      }
    }
    if (proj && backend?.connected) {
      const dir = project?.root;
      out.push({ kind: 'Backend', label: 'What is deployed', sub: 'the files, the sandbox and live', also: 'backend deploy status control plane', run: () => hub.openBackend({}, dir) });
      out.push({ kind: 'Backend', label: 'What went wrong', sub: 'failed functions and refused requests', also: 'backend errors debug logs traces', run: () => hub.openBackend({ id: 'wrong' }, dir) });
      out.push({ kind: 'Backend', label: 'Tests of the backend', sub: 'calls kept with what should come of them', also: 'run tests mock', run: () => hub.openBackend({ id: 'tests' }, dir) });
      for (const i of view?.items ?? []) if (i.file || i.live || i.sandbox || i.area === 'setting') out.push({ kind: KIND_WORD[i.area], label: i.name, sub: i.says, also: `backend ${i.says ?? ''}`, run: () => hub.openBackend({ id: i.id }, dir) });
      if (view) out.push({ kind: 'Backend', label: 'Secrets', sub: 'which are set, and setting them', also: 'api key password', run: () => hub.openBackend({ id: 'secrets' }, dir) });
      if (!backend.own) for (const p of backend.box?.people ?? []) out.push({ kind: 'Person', label: `See the app as ${p.name}`, sub: p.email, also: 'view as test user', run: () => hub.showAs(p.name) });
    }
    if (proj) out.push({ kind: 'Project', label: 'Publish…', sub: backend?.published?.url ?? 'put this app on the web', also: 'deploy vercel live', run: () => hub.publish() });
    if (proj && !backend?.connected) out.push({ kind: 'Project', label: 'Connect to XCiteDB…', sub: project?.name, also: 'database backend', run: () => onXcite(proj) });
    const can = !!update && update.available > 0 && !update.blocked && !update.error;
    out.push({ kind: 'Server', label: can ? 'Update lightshell and restart…' : update?.stale ? 'Build lightshell and restart…' : 'Restart lightshell…', sub: 'opens the server box', also: 'restart update upgrade build server version', run: () => conn.showUpdate(true) });
    return out;
  }, [projects, proj, files, branches, issues, update, backend, view]);

  const shown = useMemo(() => {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    // With nothing typed, files would drown the rest.
    if (!words.length) return items.filter((i) => i.kind !== 'File' && i.kind !== 'Branch').slice(0, MAX);
    return items
      .map((item) => ({ item, s: score(item, words) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => a.s - b.s)
      .slice(0, MAX)
      .map((x) => x.item);
  }, [items, text]);

  useEffect(() => setAt(0), [text]);
  useEffect(() => {
    // Newer browsers answer scrolling with a promise, which an effect must not return.
    void list.current?.children[at]?.scrollIntoView({ block: 'nearest' });
  }, [at]);

  const pick = (i: Item | undefined) => {
    if (!i) return;
    onClose();
    i.run();
  };
  return (
    <div className="palette-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-label="Go to a tab, file, branch or issue">
        <input
          autoFocus
          value={text}
          placeholder="Go to a tab, file, branch or issue"
          aria-label="Go to a tab, file, branch or issue"
          spellCheck={false}
          autoCapitalize="off"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            else if (e.key === 'ArrowDown') {
              e.preventDefault();
              setAt((n) => Math.min(shown.length - 1, n + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setAt((n) => Math.max(0, n - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              pick(shown[at]);
            }
          }}
        />
        <ul ref={list} role="listbox">
          {shown.map((i, n) => (
            <li key={n} role="option" aria-selected={n === at} className={n === at ? 'current' : ''} onMouseMove={() => n !== at && setAt(n)} onClick={() => pick(i)}>
              <span className="what">{i.kind}</span>
              <span className="label">{i.label}</span>
              {i.sub && <span className="sub">{i.sub}</span>}
            </li>
          ))}
          {!shown.length && <li className="muted">Nothing matches.</li>}
        </ul>
      </div>
    </div>
  );
}
