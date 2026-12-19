// A Changes tab: the files git says have changed in the project, and what changed in each.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GitFile, ProjectView } from '../../server/src/protocol.ts';

type TabView = ProjectView['tabs'][number];
import { Splitter, useStoredWidth } from './Splitter.tsx';
import { conn } from './conn.ts';

interface Summary {
  root?: string;
  branch?: string;
  ahead?: number;
  behind?: number;
  files: GitFile[];
  error?: string;
}

const STATUS: Record<string, string> = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', '?': 'New', U: 'Conflict' };

function DiffView({ text }: { text: string }) {
  const lines = useMemo(() => text.split('\n'), [text]);
  return (
    <pre className="diff">
      {lines.map((l, i) => {
        const cls = l.startsWith('@@')
          ? 'hunk'
          : l.startsWith('+') && !l.startsWith('+++')
            ? 'add'
            : l.startsWith('-') && !l.startsWith('---')
              ? 'del'
              : /^(diff |index |--- |\+\+\+ |new file|deleted file|rename |similarity )/.test(l)
                ? 'meta'
                : '';
        return (
          <span key={i} className={cls}>
            {l || ' '}
            {'\n'}
          </span>
        );
      })}
    </pre>
  );
}

export function ChangesPane({ proj, tab }: { proj: string; tab: TabView }) {
  const [sum, setSum] = useState<Summary | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ path: string; diff: string; clipped: boolean; error?: string } | null>(null);
  const [width, setWidth] = useStoredWidth('lightshell.changesWidth', 300);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;

  const refresh = useCallback(() => {
    conn.send({ type: 'gitStatus', proj, tab: tab.id });
    if (pickedRef.current) conn.send({ type: 'gitDiff', proj, tab: tab.id, path: pickedRef.current });
  }, [proj, tab.id]);

  useEffect(() => {
    const off = conn.tap((m) => {
      if ((m.type !== 'gitStatus' && m.type !== 'gitDiff') || m.proj !== proj || m.tab !== tab.id) return;
      if (m.type === 'gitStatus') {
        setSum({ root: m.root, branch: m.branch, ahead: m.ahead, behind: m.behind, files: m.files, error: m.error });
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

  const pick = (path: string) => {
    setPicked(path);
    setDiff(null);
    conn.send({ type: 'gitDiff', proj, tab: tab.id, path });
  };

  if (!sum) return <div className="center"><div className="hint">Reading changes…</div></div>;
  if (sum.error)
    return (
      <div className="center">
        <div className="hint">
          {sum.error}
          <br />
          <button className="link" onClick={refresh}>
            Try again
          </button>
        </div>
      </div>
    );

  const file = sum.files.find((f) => f.path === picked);
  return (
    <div className="changes">
      <div className="changes-list" style={{ width }}>
        <div className="changes-head">
          <span className="branch" title={sum.root}>
            {sum.branch || 'no branch'}
          </span>
          {sum.ahead ? <span className="badge" title="Commits not pushed yet">↑{sum.ahead}</span> : null}
          {sum.behind ? <span className="badge" title="Commits not pulled yet">↓{sum.behind}</span> : null}
          <button className="ghost" onClick={refresh} title="Read the changes again">
            Refresh
          </button>
        </div>
        {sum.files.length === 0 ? (
          <div className="hint">Nothing has changed since the last commit.</div>
        ) : (
          <ul role="listbox" aria-label="Changed files">
            {sum.files.map((f) => {
              const slash = f.path.lastIndexOf('/');
              return (
                <li key={f.path}>
                  <button
                    role="option"
                    aria-selected={f.path === picked}
                    className={f.path === picked ? 'current' : ''}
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
      </div>
      <Splitter label="Resize the list of changed files" width={width} onChange={setWidth} min={160} keepRight={260} initial={300} />
      <div className="changes-diff">
        {file ? (
          <>
            <div className="changes-head">
              <span className="path">{file.path}</span>
              <span className="muted">{STATUS[file.status] ?? file.status}</span>
              {file.status !== 'D' && (
                <button className="ghost" onClick={() => conn.send({ type: 'fsReveal', proj, path: file.path, base: sum.root, from: tab.id })}>
                  Open in Files
                </button>
              )}
            </div>
            {!diff ? (
              <div className="hint">Loading…</div>
            ) : diff.error ? (
              <div className="hint">{diff.error}</div>
            ) : (
              <>
                <DiffView text={diff.diff || 'No differences in content (for example, only the file mode changed).'} />
                {diff.clipped && <div className="hint">The rest of this difference is too long to show.</div>}
              </>
            )}
          </>
        ) : (
          <div className="center">
            <div className="hint">{sum.files.length ? 'Pick a file to see what changed.' : 'Changes made by you or Claude will be listed here.'}</div>
          </div>
        )}
      </div>
    </div>
  );
}
