// The pull requests of the project's repository, in an Issues tab: read one with its reviews
// and comments, see what it changes, comment, merge it, or hand the review to Claude.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { GhPull, GhPullDetail, ProjectView, TabType } from '../../server/src/protocol.ts';
import { ago, DiffView, Out } from './Changes.tsx';
import { Label } from './Issues.tsx';
import { hub, mayDisturb, type IssuesWant, type NewTabOptions, useWriting } from './hub.ts';
import { Markdown } from './markdown.tsx';
import { Splitter, useStoredWidth } from './Splitter.tsx';
import { conn, useConn } from './conn.ts';

type TabView = ProjectView['tabs'][number];

const CHECKS = { passing: '✓ checks pass', failing: '✗ checks fail', pending: '… checks running' } as const;
const REVIEW: Record<string, string> = { approved: 'approved', changes_requested: 'asked for changes', commented: 'reviewed', dismissed: 'review dismissed', pending: 'review pending' };
const DECISION: Record<string, string> = { approved: 'Approved', changes_requested: 'Changes requested', review_required: 'Review required' };
const HOW = { merge: 'Merge commit', squash: 'Squash into one commit', rebase: 'Rebase' } as const;

function State({ pull }: { pull: GhPull }) {
  const cls = pull.state === 'merged' ? 'merged' : pull.state === 'closed' ? 'done' : pull.draft ? 'draft' : 'open';
  return <span className={`badge pull-state ${cls}`}>{pull.state === 'merged' ? 'Merged' : pull.state === 'closed' ? 'Closed' : pull.draft ? 'Draft' : 'Open'}</span>;
}

type Entry = { at: number; node: ReactNode };

export function PullsView({
  proj,
  tab,
  switcher,
  wanted,
  onTaken,
  news,
}: {
  proj: string;
  tab: TabView;
  onNewTab: (kind: TabType, cwd?: string, options?: NewTabOptions) => void;
  switcher: ReactNode;
  wanted: IssuesWant | null;
  onTaken: () => void;
  /** What changed on the user's pull requests since they last looked. */
  news?: string[];
}) {
  const [open, setOpen] = useState(true);
  const [list, setList] = useState<GhPull[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [pull, setPull] = useState<GhPullDetail | null>(null);
  const [pullProblem, setPullProblem] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  useWriting(`${proj}#${tab.id}`, !!comment.trim());
  const [how, setHow] = useState<keyof typeof HOW>('merge');
  const [diff, setDiff] = useState<{ text: string; clipped: boolean } | 'loading' | null>(null);
  const [width, setWidth] = useStoredWidth('lightshell.issuesWidth', 340);
  const asked = useRef(0);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const [log, setLog] = useState<{ text?: string; error?: string } | 'loading' | null>(null);
  const trees = useConn().worktrees.get(proj)?.list;
  /** Where the pull request's branch is checked out, when it is in a worktree; else this tab's folder. */
  const placeOf = (p: GhPullDetail) => trees?.find((w) => w.branch === p.head)?.path ?? tab.cwd;

  const load = useCallback(
    async (isOpen: boolean) => {
      const mine = ++asked.current;
      const r = await conn.gh(proj, tab.id, { q: 'pulls', open: isOpen });
      if (mine !== asked.current) return;
      setList(r.ok ? (r.pulls ?? []) : []);
      setProblem(r.ok ? null : (r.error ?? 'GitHub did not answer.'));
    },
    [proj, tab.id],
  );

  useEffect(() => {
    setList(null);
    void load(open);
  }, [open, load]);

  const show = async (n: number) => {
    setPicked(n);
    setPull(null);
    setPullProblem(null);
    setSaid(null);
    setComment('');
    setDiff(null);
    setLog(null);
    const r = await conn.gh(proj, tab.id, { q: 'pullView', number: n });
    if (pickedRef.current !== n) return;
    if (r.ok && r.pullDetail) setPull(r.pullDetail);
    else setPullProblem(r.error ?? 'GitHub did not answer.');
  };

  useEffect(() => {
    if (!wanted?.pull) return;
    onTaken();
    void show(wanted.pull);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted]);

  const toggleLog = async (n: number) => {
    if (log) return setLog(null);
    setLog('loading');
    const r = await conn.gh(proj, tab.id, { q: 'pullLog', number: n });
    if (pickedRef.current !== n) return;
    setLog(r.ok ? { text: r.log ?? '' } : { error: r.error ?? 'GitHub did not answer.' });
  };
  const askClaudeToFix = (p: GhPullDetail) => {
    const failing = (p.checkRuns ?? []).filter((c) => c.state === 'failing');
    const runs = [...new Set(failing.map((c) => c.run).filter(Boolean))];
    const seen = log && log !== 'loading' && log.text ? log.text.slice(-6000) : '';
    const here = trees?.some((w) => w.branch === p.head);
    const tick = '`';
    hub.askClaude(
      `The checks of pull request #${p.number}, “${p.title}” (branch ${p.head}), are failing: ${failing.map((c) => c.name).join(', ')}. ` +
        `See what failed with ${tick}gh pr checks ${p.number}${tick}${runs.length ? ` and ${runs.map((r) => `${tick}gh run view ${r} --log-failed${tick}`).join(', ')}` : ''}. ` +
        (here ? '' : `If this checkout is not on ${p.head}, check it out with ${tick}gh pr checkout ${p.number}${tick} first. `) +
        'Find the cause, fix it, and run the same check here if that is possible. Do not push: I will look first.' +
        (seen ? `\n\nThe end of the failing log:\n\n${tick}${tick}${tick}\n${seen}\n${tick}${tick}${tick}` : ''),
      { cwd: placeOf(p), title: `Checks of #${p.number}` },
    );
  };

  /** Runs something that answers with the pull request as it is afterwards. */
  const act = async (what: string, ask: Parameters<typeof conn.gh>[2], done?: string) => {
    setBusy(what);
    setPullProblem(null);
    setSaid(null);
    const r = await conn.gh(proj, tab.id, ask);
    setBusy(null);
    if (!r.ok) return setPullProblem(r.error ?? 'GitHub did not answer.');
    if (r.pullDetail) setPull(r.pullDetail);
    if (done) setSaid(done);
    void load(open);
    return true;
  };

  const toggleDiff = async (n: number) => {
    if (diff) return setDiff(null);
    setDiff('loading');
    const r = await conn.gh(proj, tab.id, { q: 'pullDiff', number: n });
    if (pickedRef.current !== n) return;
    if (r.ok) setDiff({ text: r.diff ?? '', clipped: !!r.clipped });
    else {
      setDiff(null);
      setPullProblem(r.error ?? 'GitHub did not answer.');
    }
  };

  // Everything said about the pull request, in the order it was said.
  const talk = useMemo(() => {
    if (!pull) return [];
    const all: Entry[] = [];
    pull.comments.forEach((c, n) =>
      all.push({
        at: c.created,
        node: (
          <div className="comment-wrap" key={`c${n}`}>
            <div className="muted">
              {c.author} · {ago(c.created)}
            </div>
            <div className="msg assistant comment">
              <Markdown text={c.body} />
            </div>
          </div>
        ),
      }),
    );
    pull.reviews.forEach((v, n) =>
      all.push({
        at: v.created,
        node: (
          <div className="comment-wrap" key={`r${n}`}>
            <div className="muted">
              {v.author} <b className={`review-state ${v.state}`}>{REVIEW[v.state] ?? v.state}</b> · {ago(v.created)}
            </div>
            {v.body.trim() && (
              <div className="msg assistant comment">
                <Markdown text={v.body} />
              </div>
            )}
          </div>
        ),
      }),
    );
    pull.lineComments.forEach((c, n) =>
      all.push({
        at: c.created,
        node: (
          <div className="comment-wrap" key={`l${n}`}>
            <div className="muted">
              {c.author} on a line · {ago(c.created)}
            </div>
            <div className="msg assistant comment line-comment">
              <div className="where">
                {c.path}
                {c.line ? `:${c.line}` : ''}
              </div>
              {c.hunk && <pre>{c.hunk}</pre>}
              <Markdown text={c.body} />
            </div>
          </div>
        ),
      }),
    );
    return all.sort((a, b) => a.at - b.at);
  }, [pull]);

  const askClaude = (p: GhPullDetail) =>
    hub.askClaude(
        `Pull request #${p.number}, “${p.title}” (branch ${p.head}), has review comments. ` +
        `Read them with \`gh pr view ${p.number} --comments\` and \`gh api repos/{owner}/{repo}/pulls/${p.number}/comments\`. ` +
        `If this checkout is not on ${p.head}, check it out with \`gh pr checkout ${p.number}\` first. ` +
        'Then address each comment, and tell me what you changed and which comments you did not act on and why. Do not push: I will look first.',
      { cwd: placeOf(p), title: `Review of #${p.number}` },
    );

  return (
    <div className="changes issues">
      <div className="changes-list" style={{ width }}>
        <div className="issues-head">
          {switcher}
          <div className="row">
            <div className="seg" role="group" aria-label="Which pull requests">
              <button aria-pressed={open} onClick={() => setOpen(true)}>
                Open
              </button>
              <button aria-pressed={!open} onClick={() => setOpen(false)}>
                Closed
              </button>
            </div>
            <button className="ghost small" onClick={() => void load(open)} title="Ask GitHub again">
              Refresh
            </button>
          </div>
        </div>
        {problem ? (
          <div className="msg error" role="alert">
            {problem}
          </div>
        ) : !list ? (
          <div className="hint">Asking GitHub…</div>
        ) : !list.length ? (
          <div className="hint">{open ? 'No open pull requests. Open one for a branch from its Changes tab.' : 'No closed pull requests.'}</div>
        ) : (
            <>
            {!!news?.length && open && (
              <div className="list-note">
                <span>New: {news.join(', ')}</span>
                <button className="link" onClick={() => {
                  conn.pullNews.delete(proj);
                  void load(open);
                }}>
                  Seen
                </button>
              </div>
            )}
            <ul aria-label="Pull requests" className="pulls">
            {list.map((p) => (
              <li key={p.number} className={p.number === picked ? 'current' : ''}>
                <button aria-current={p.number === picked} onClick={() => void show(p.number)}>
                  <span className="issue-title">
                    <span className="muted">#{p.number}</span> {p.title}
                  </span>
                  <span className="issue-sub">
                    {(p.draft || p.state !== 'open') && <State pull={p} />}
                    {p.checks && p.state === 'open' && <span className={`checks ${p.checks}`}>{CHECKS[p.checks]}</span>}
                    {p.labels?.map((l) => <Label key={l.name} label={l} />)}
                    <span className="muted">
                      {p.author} · {p.head}
                      {p.updated ? ` · ${ago(p.updated)}` : ''}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
            </>
        )}
      </div>
      <Splitter label="Resize the list of pull requests" width={width} onChange={setWidth} min={220} keepRight={300} initial={340} />
      <div className="changes-diff issue-view">
        {picked === null ? (
          <div className="center">
            <div className="hint">Pick a pull request to read it, see its reviews, or merge it.</div>
          </div>
        ) : !pull ? (
          <div className="hint">{pullProblem ?? 'Loading…'}</div>
        ) : (
          <div className="issue-body">
            <h2>
              {pull.title} <span className="muted">#{pull.number}</span>
            </h2>
            <div className="issue-meta">
              <State pull={pull} />
              <span className="muted">
                {pull.author} wants to merge <code>{pull.head}</code> into <code>{pull.base}</code> · opened {ago(pull.created)}
                {pull.files ? ` · ${pull.files} ${pull.files === 1 ? 'file' : 'files'}, +${pull.additions ?? 0} −${pull.deletions ?? 0}` : ''}
              </span>
              {pull.labels?.map((l) => <Label key={l.name} label={l} />)}
              <Out href={pull.url} className="small">
                On GitHub ↗
              </Out>
            </div>
            <div className="issue-meta">
              {pull.checks && <span className={`checks ${pull.checks}`}>{CHECKS[pull.checks]}</span>}
              {pull.decision && <span className={`review-state ${pull.decision}`}>{DECISION[pull.decision] ?? pull.decision}</span>}
              {pull.state === 'open' && pull.mergeable === 'no' && <span className="checks failing">Conflicts with {pull.base}: update the branch first</span>}
              {pull.state === 'open' && pull.mergeable === 'yes' && <span className="muted">No conflicts with {pull.base}</span>}
            </div>
            <div className="issue-acts">
              {pull.state === 'open' && (
                <>
                  <select value={how} onChange={(e) => setHow(e.target.value as keyof typeof HOW)} aria-label="How to merge">
                    {(Object.keys(HOW) as (keyof typeof HOW)[]).map((k) => (
                      <option key={k} value={k}>
                        {HOW[k]}
                      </option>
                    ))}
                  </select>
                  <button
                    className="primary small"
                    disabled={!!busy || pull.mergeable === 'no' || pull.draft}
                    title={pull.draft ? 'A draft is not merged; mark it ready on GitHub first' : `Merges it into ${pull.base} on GitHub. Pull ${pull.base} afterwards to have it here.`}
                    onClick={() => {
                      const warn = pull.checks === 'failing' ? '\nIts checks are failing.' : pull.checks === 'pending' ? '\nIts checks are still running.' : pull.decision === 'changes_requested' ? '\nA reviewer asked for changes.' : '';
                      if (confirm(`Merge pull request #${pull.number} into ${pull.base} on GitHub?${warn}`)) void act('merge', { q: 'pullMerge', number: pull.number, how }, `Merged into ${pull.base} on GitHub. Pull ${pull.base} to have it here.`);
                    }}
                  >
                    {busy === 'merge' ? 'Merging…' : 'Merge pull request'}
                  </button>
                  <button
                    className="ghost bordered small"
                    disabled={!!busy}
                    title={`Switches this checkout to ${pull.head}`}
                    onClick={() => mayDisturb(tab.cwd, 'Checking out another branch') && void act('checkout', { q: 'pullCheckout', number: pull.number }, `This checkout is on ${pull.head} now.`)}
                  >
                    {busy === 'checkout' ? 'Checking out…' : 'Check out here'}
                  </button>
                  {(pull.reviews.length > 0 || pull.lineComments.length > 0) && (
                    <button className="ghost bordered small" disabled={!!busy} title="Opens a Claude tab with the request written out, for you to read and send" onClick={() => askClaude(pull)}>
                      Ask Claude to address the review
                    </button>
                  )}
                </>
              )}
              <span className="grow" />
              <button className="ghost bordered small" aria-expanded={!!diff} onClick={() => void toggleDiff(pull.number)}>
                {diff === 'loading' ? 'Loading…' : diff ? 'Hide changes' : 'Show changes'}
              </button>
            </div>
            {!!pull.checkRuns?.length && (
              <div className="check-runs">
                {pull.checkRuns.map((c, n) => (
                  <span key={n} className={`checks ${c.state}`}>
                    {c.state === 'passing' ? '✓' : c.state === 'failing' ? '✗' : '…'} {c.url ? <Out href={c.url}>{c.name} ↗</Out> : c.name}
                  </span>
                ))}
                {pull.checks === 'failing' && (
                  <>
                    <button className="ghost bordered small" aria-expanded={!!log} onClick={() => void toggleLog(pull.number)}>
                      {log === 'loading' ? 'Reading the log…' : log ? 'Hide the failing log' : 'Show the failing log'}
                    </button>
                    <button className="ghost bordered small" title="Writes the request into a Claude tab, for you to read and send" onClick={() => askClaudeToFix(pull)}>
                      ✳ Ask Claude to fix the checks
                    </button>
                  </>
                )}
              </div>
            )}
            {log && log !== 'loading' && (log.error ? <div className="msg error">{log.error}</div> : <pre className="check-log">{log.text || 'The log is empty.'}</pre>)}
            {said && (
              <div className="git-note ok" role="status">
                {said}
              </div>
            )}
            {pullProblem && (
              <div className="msg error" role="alert">
                {pullProblem}
              </div>
            )}
            {diff && diff !== 'loading' && (
              <>
                <DiffView text={diff.text || 'No changes.'} />
                {diff.clipped && <div className="hint">The rest of the changes is too long to show.</div>}
              </>
            )}
            <div className="msg assistant comment">{pull.body.trim() ? <Markdown text={pull.body} /> : <span className="muted">No description.</span>}</div>
            {talk.map((e) => e.node)}
            <form
              className="issue-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (comment.trim()) void act('comment', { q: 'pullComment', number: pull.number, body: comment }).then((ok) => ok && setComment(''));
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
