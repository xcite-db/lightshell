// An Issues tab: the GitHub issues of the project's repository, read and written through
// the server's `gh`. An issue can be handed to Claude, on a branch or in a worktree of its own.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { GhIssue, GhIssueDetail, GhLabel, GhPull, GitBranch, ProjectView, TabType } from '../../server/src/protocol.ts';
import { ago, Out } from './Changes.tsx';
import { Markdown } from './markdown.tsx';
import { PullsView } from './Pulls.tsx';
import { RunsView } from './Runs.tsx';
import { Splitter, useStoredWidth } from './Splitter.tsx';
import { conn, useConn } from './conn.ts';
import { hub, issueOf, useWant, type IssuesWant, type NewTabOptions, useWriting } from './hub.ts';

export type { NewTabOptions };

type TabView = ProjectView['tabs'][number];

/** A branch name for the work on an issue: issue-12-fix-the-login-page. */
export function issueBranch(i: { number: number; title: string }): string {
  const words = i.title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .slice(0, 5)
    .join('-');
  return `issue-${i.number}${words ? `-${words}` : ''}`;
}

const tabTitle = (i: GhIssue): string => {
  const t = `#${i.number} ${i.title}`;
  return t.length > 26 ? `${t.slice(0, 25).trimEnd()}…` : t;
};

const prompt = (i: GhIssue): string =>
  `Work on GitHub issue #${i.number}, “${i.title}”. Read it and its comments with \`gh issue view ${i.number} --comments\`, then make the change. ` +
  `When you commit, put “Fixes #${i.number}” in the message so the issue closes when the commit reaches the default branch.`;

export function Label({ label }: { label: GhLabel }) {
  return (
    <span className="gh-label" style={label.color ? { borderColor: `#${label.color}`, background: `color-mix(in srgb, #${label.color} 18%, transparent)` } : undefined}>
      {label.name}
    </span>
  );
}

type PaneProps = {
  proj: string;
  tab: TabView;
  onNewTab: (kind: TabType, cwd?: string, options?: NewTabOptions) => void;
};

type Kind = 'issues' | 'pulls' | 'runs';
/** Whether each Issues tab shows issues, pull requests or workflow runs, by proj#tab. */
const kinds = new Map<string, Kind>();

export function IssuesPane(props: PaneProps) {
  const key = `${props.proj}#${props.tab.id}`;
  const [kind, setKindState] = useState<Kind>(() => kinds.get(key) ?? 'issues');
  const setKind = (k: Kind) => {
    kinds.set(key, k);
    setKindState(k);
  };
  /** What another tab asked this one to show; handed to the view that shows it. */
  const [wanted, setWanted] = useState<IssuesWant | null>(null);
  useWant<IssuesWant>(key, (w) => {
    setKind(w.run || w.runs ? 'runs' : w.pull ? 'pulls' : 'issues');
    setWanted(w);
  });
  const c = useConn();
  const news = c.pullNews.get(props.proj);
  const runNews = c.runNews.get(props.proj);
  const ci = c.ciOf(props.proj);
  const taken = useCallback(() => setWanted(null), []);
  const switcher = (
    <div className="seg kind" role="group" aria-label="Issues, pull requests or workflow runs">
      <button aria-pressed={kind === 'issues'} onClick={() => setKind('issues')}>
        Issues
      </button>
      <button aria-pressed={kind === 'pulls'} title={news?.length ? `New since you last looked: ${news.join(', ')}` : undefined} onClick={() => setKind('pulls')}>
        Pull requests{news?.length ? ' •' : ''}
      </button>
      <button
        aria-pressed={kind === 'runs'}
        title={[runNews?.length ? `Finished since you last looked: ${runNews.map((n) => n.text).join(', ')}` : '', ci?.state === 'failing' ? `Failing on this branch: ${ci.runs.map((r) => r.workflow).join(', ')}` : ''].filter(Boolean).join('\n') || 'The runs of the GitHub Actions workflows'}
        onClick={() => setKind('runs')}
      >
        Actions{ci?.state === 'failing' ? <span className="checks failing"> ✗</span> : runNews?.length ? ' •' : ''}
      </button>
    </div>
  );
  const showPull = (n: number) => {
    setKind('pulls');
    setWanted({ pull: n });
  };
  return kind === 'runs' ? (
    <RunsView proj={props.proj} tab={props.tab} switcher={switcher} wanted={wanted} onTaken={taken} />
  ) : kind === 'pulls' ? (
    <PullsView {...props} switcher={switcher} wanted={wanted} onTaken={taken} news={news} />
  ) : (
    <IssuesView {...props} switcher={switcher} wanted={wanted} onTaken={taken} onShowPull={showPull} />
  );
}

function IssuesView({
  proj,
  tab,
  onNewTab,
  switcher,
  wanted,
  onTaken,
  onShowPull,
}: PaneProps & { switcher: ReactNode; wanted: IssuesWant | null; onTaken: () => void; onShowPull: (n: number) => void }) {
  const [open, setOpen] = useState(true);
  const [search, setSearch] = useState('');
  const [list, setList] = useState<GhIssue[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [picked, setPicked] = useState<number | 'new' | null>(null);
  const [issue, setIssue] = useState<GhIssueDetail | null>(null);
  const [issueProblem, setIssueProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [width, setWidth] = useStoredWidth('lightshell.issuesWidth', 340);
  const asked = useRef(0);
  const typed = !!(comment.trim() || (picked === 'new' && (title.trim() || body.trim())));
  useWriting(`${proj}#${tab.id}`, typed);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  /** A screenshot for the new issue is on the clipboard. */
  const [shot, setShot] = useState(false);
  /** Where work on issues goes on: branches named for them, and open pull requests. */
  const [work, setWork] = useState<{ branches: GitBranch[]; pulls: GhPull[] }>({ branches: [], pulls: [] });
  const trees = useConn().worktrees.get(proj)?.list;
  useEffect(() => {
    let gone = false;
    void Promise.all([conn.gitBranches(proj, tab.id), conn.gh(proj, tab.id, { q: 'pulls', open: true })]).then(([b, p]) => {
      if (!gone) setWork({ branches: (b.list ?? []).filter((x) => issueOf(x.name)), pulls: (p.pulls ?? []).filter((x) => issueOf(x.head)) });
    });
    return () => {
      gone = true;
    };
  }, [proj, tab.id, picked]);

  const load = useCallback(
    async (isOpen: boolean, text: string) => {
      const mine = ++asked.current;
      const r = await conn.gh(proj, tab.id, { q: 'issues', open: isOpen, search: text.trim() || undefined });
      if (mine !== asked.current) return;
      setList(r.ok ? (r.issues ?? []) : []);
      setProblem(r.ok ? null : (r.error ?? 'GitHub did not answer.'));
    },
    [proj, tab.id],
  );

  useEffect(() => {
    setList(null);
    void load(open, search);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, load]);

  const show = async (n: number) => {
    setPicked(n);
    setIssue(null);
    setIssueProblem(null);
    setComment('');
    const r = await conn.gh(proj, tab.id, { q: 'issue', number: n });
    if (pickedRef.current !== n) return;
    if (r.ok && r.issue) setIssue(r.issue);
    else setIssueProblem(r.error ?? 'GitHub did not answer.');
  };

  useEffect(() => {
    if (!wanted || wanted.pull) return;
    onTaken();
    if (wanted.issue) void show(wanted.issue);
    else if (wanted.draft) {
      setPicked('new');
      setIssueProblem(null);
      setTitle(wanted.draft.title);
      setBody(wanted.draft.body);
      setShot(!!wanted.draft.shot);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted]);

  /** Runs something that answers with the issue as it is afterwards. */
  const act = async (what: string, ask: Parameters<typeof conn.gh>[2], after?: () => void) => {
    setBusy(what);
    setIssueProblem(null);
    const r = await conn.gh(proj, tab.id, ask);
    setBusy(null);
    if (!r.ok) return setIssueProblem(r.error ?? 'GitHub did not answer.');
    if (r.issue) {
      setIssue(r.issue);
      setPicked(r.issue.number);
    }
    after?.();
    void load(open, search);
  };

  // Work on an issue: a branch here, or a worktree of its own, and a Claude tab that is told about it.
  const [queued, setQueued] = useState(0);
  const wantTree = useRef<GhIssue | null>(null);
  const newTabRef = useRef(onNewTab);
  newTabRef.current = onNewTab;
  useEffect(
    () =>
      conn.tap((m) => {
        const i = wantTree.current;
        if (m.type !== 'worktrees' || m.proj !== proj || !m.op || !i) return;
        wantTree.current = null;
        setBusy(null);
        if (m.op.ok && m.op.added) newTabRef.current('claude', m.op.added, { title: tabTitle(i), draft: prompt(i) });
        else setIssueProblem(m.op.error ?? 'The worktree was not made.');
      }),
    [proj],
  );
  const inWorktree = (i: GhIssue) => {
    wantTree.current = i;
    setBusy('work');
    setIssueProblem(null);
    conn.send({ type: 'worktreeAdd', proj, name: issueBranch(i) });
  };
  const onBranch = async (i: GhIssue) => {
    setBusy('work');
    setIssueProblem(null);
    const r = await conn.gitOp(proj, tab.id, { op: 'branch', name: issueBranch(i) });
    setBusy(null);
    if (!r.ok) return setIssueProblem(r.error ?? 'The branch was not made.');
    onNewTab('claude', tab.cwd, { title: tabTitle(i), draft: prompt(i) });
  };

  return (
    <div className="changes issues">
      <div className="changes-list" style={{ width }}>
        <div className="issues-head">
          {switcher}
          <div className="row">
            <div className="seg" role="group" aria-label="Which issues">
              <button aria-pressed={open} onClick={() => setOpen(true)}>
                Open
              </button>
              <button aria-pressed={!open} onClick={() => setOpen(false)}>
                Closed
              </button>
            </div>
            <button className="ghost small" onClick={() => void load(open, search)} title="Ask GitHub again">
              Refresh
            </button>
            <button
              className="primary small"
              onClick={() => {
                setPicked('new');
                setIssueProblem(null);
              }}
            >
              New issue
            </button>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setList(null);
              void load(open, search);
            }}
          >
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search issues, then Enter" aria-label="Search issues" spellCheck={false} />
          </form>
        </div>
        {problem ? (
          <div className="msg error" role="alert">
            {problem}
          </div>
        ) : !list ? (
          <div className="hint">Asking GitHub…</div>
        ) : !list.length ? (
          <div className="hint">{search.trim() ? 'No issue matches.' : open ? 'No open issues.' : 'No closed issues.'}</div>
        ) : (
          <ul aria-label="Issues">
            {list.map((i) => (
              <li key={i.number} className={i.number === picked ? 'current' : ''}>
                <button aria-current={i.number === picked} onClick={() => void show(i.number)}>
                  <span className="issue-title">
                    <span className="muted">#{i.number}</span> {i.title}
                  </span>
                  <span className="issue-sub">
                    {i.labels.map((l) => (
                      <Label key={l.name} label={l} />
                    ))}
                    <span className="muted">
                      {i.author} · {ago(i.updated)}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <Splitter label="Resize the list of issues" width={width} onChange={setWidth} min={220} keepRight={300} initial={340} />
      <div className="changes-diff issue-view">
        {picked === 'new' ? (
          <form
            className="issue-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (title.trim())
                void act('create', { q: 'issueCreate', title, body }, () => {
                  setTitle('');
                  setBody('');
                  setShot(false);
                });
            }}
          >
            <h2>New issue</h2>
            <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title" aria-label="Title" />
            <textarea rows={10} value={body} onChange={(e) => setBody(e.target.value)} placeholder="What should change, or what goes wrong? Markdown works." aria-label="Description" />
            {shot && (
              <div className="muted">
                The screenshot is on your clipboard. Pictures cannot be attached from here, so after creating the issue open it on GitHub and paste the picture into a comment.
              </div>
            )}
            {issueProblem && (
              <div className="msg error" role="alert">
                {issueProblem}
              </div>
            )}
            <div className="row">
              <button className="primary" disabled={!!busy || !title.trim()}>
                {busy === 'create' ? 'Creating…' : 'Create issue'}
              </button>
              <button type="button" className="ghost" onClick={() => setPicked(null)}>
                Cancel
              </button>
            </div>
          </form>
        ) : picked === null ? (
          <div className="center">
            <div className="hint">Pick an issue to read it, or hand it to Claude.</div>
          </div>
        ) : !issue ? (
          <div className="hint">{issueProblem ?? 'Loading…'}</div>
        ) : (
          <div className="issue-body">
            <h2>
              {issue.title} <span className="muted">#{issue.number}</span>
            </h2>
            <div className="issue-meta">
              <span className={`badge ${issue.open ? 'open' : 'done'}`}>{issue.open ? 'Open' : 'Closed'}</span>
              <span className="muted">
                {issue.author} opened it {ago(issue.created)}
                {issue.assignees.length ? ` · assigned to ${issue.assignees.join(', ')}` : ''}
              </span>
              {issue.labels.map((l) => (
                <Label key={l.name} label={l} />
              ))}
              <Out href={issue.url} className="small">
                On GitHub ↗
              </Out>
            </div>
            <div className="issue-acts">
              <span className="muted">Ask Claude to work on it:</span>
              <button className="primary small" disabled={!!busy} title={`Makes a worktree on the new branch ${issueBranch(issue)} and opens a Claude tab in it, so the work stays apart from what you are doing`} onClick={() => inWorktree(issue)}>
                In a new worktree
              </button>
              <button className="ghost bordered small" disabled={!!busy} title={`Makes the branch ${issueBranch(issue)} in this checkout and opens a Claude tab`} onClick={() => void onBranch(issue)}>
                On a new branch here
              </button>
              <button
                className="ghost bordered small"
                disabled={!!busy || queued === issue.number}
                title="Adds it to the project's work queue, to be done later; see the Tasks tab"
                onClick={() =>
                  void conn.work(proj, { q: 'add', title: issue.title, issue: issue.number, tags: issue.labels.map((l) => l.name), body: `GitHub issue #${issue.number}: ${issue.url}` }).then((r) => (r.ok ? setQueued(issue.number) : setIssueProblem(r.error ?? 'It was not added.')))
                }
              >
                {queued === issue.number ? 'In the queue ✓' : 'Add to the work queue'}
              </button>
              <span className="grow" />
              <button className="ghost bordered small" disabled={!!busy} onClick={() => void act('state', { q: 'issueState', number: issue.number, open: !issue.open })}>
                {busy === 'state' ? '…' : issue.open ? 'Close issue' : 'Reopen issue'}
              </button>
            </div>
            <IssueWork number={issue.number} branches={work.branches} pulls={work.pulls} trees={trees} onShowPull={onShowPull} onChanges={(cwd) => hub.openChanges(cwd)} />
            {issueProblem && (
              <div className="msg error" role="alert">
                {issueProblem}
              </div>
            )}
            <div className="msg assistant comment">{issue.body.trim() ? <Markdown text={issue.body} /> : <span className="muted">No description.</span>}</div>
            {issue.comments.map((c, n) => (
              <div className="comment-wrap" key={n}>
                <div className="muted">
                  {c.author} · {ago(c.created)}
                </div>
                <div className="msg assistant comment">
                  <Markdown text={c.body} />
                </div>
              </div>
            ))}
            <form
              className="issue-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (comment.trim()) void act('comment', { q: 'issueComment', number: issue.number, body: comment }, () => setComment(''));
              }}
            >
              <textarea rows={3} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Add a comment. Markdown works." aria-label="Comment" />
              <div className="row">
                <button className="ghost bordered small" disabled={!!busy || !comment.trim()}>
                  {busy === 'comment' ? 'Sending…' : 'Comment'}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>
    </div>
  );
}

/** Where an issue is being worked on: its branch or worktree, the Claude tabs there, its pull request. */
function IssueWork({
  number,
  branches,
  pulls,
  trees,
  onShowPull,
  onChanges,
}: {
  number: number;
  branches: GitBranch[];
  pulls: GhPull[];
  trees: { path: string; branch?: string; main?: boolean }[] | undefined;
  onShowPull: (n: number) => void;
  onChanges: (cwd: string) => void;
}) {
  const mine = branches.filter((b) => !b.remote && issueOf(b.name) === number);
  const pull = pulls.find((p) => issueOf(p.head) === number);
  if (!mine.length && !pull) return null;
  return (
    <div className="issue-work">
      <span className="muted">Work on it:</span>
      {mine.map((b) => {
        const tree = trees?.find((w) => w.branch === b.name);
        const claudes = tree ? hub.claudeTabs(tree.path) : [];
        return (
          <span key={b.name} className="where">
            {tree ? (
              <button className="link" title={`Open the Changes tab of the checkout ${tree.path}`} onClick={() => onChanges(tree.path)}>
                ⑂ {b.name}
              </button>
            ) : (
              <span title="A branch; switch to it from a Changes tab">⑂ {b.name}</span>
            )}
            {tree && !tree.main && <span className="badge">worktree</span>}
            {b.current && <span className="badge">current</span>}
            {claudes.map((t) => (
              <button key={t.id} className="link" title="Go to this Claude tab" onClick={() => hub.showTab(t.id)}>
                ✳ {t.title}
                {t.busy ? ' (working)' : ''}
              </button>
            ))}
          </span>
        );
      })}
      {pull && (
        <button className="link" title={pull.title} onClick={() => onShowPull(pull.number)}>
          Pull request #{pull.number}
          {pull.checks ? ` · checks ${pull.checks}` : ''}
        </button>
      )}
    </div>
  );
}
