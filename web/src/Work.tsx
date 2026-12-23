// A Work tab: what is being done in the project, what comes next, and the plans it belongs to.
//
// Everything shown is read from files in the project's folder (.lightshell/work/ for the items,
// .lightshell/plans/ for the plans), through the server, so it can be kept in git and read by any
// agent. Three views of the same things:
//
//   Now    how the work under way is doing, what waits for you, what comes next, the tests
//   Queue  every item, grouped by status, tag or plan
//   Plans  the lines of work, each a document with its items
//
// A plan is the lasting memory of a line of work; a session is the passing one. A session can be
// started on a plan or an item at any time and is told where things stand from the files.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ProjectView, TabType, WorkScan, WorkActivity, WorkFilter, WorkItem, WorkPriority, WorkPlan, WorkProgress, WorkStatus, WorkTest } from '../../server/src/protocol.ts';
import { ago } from './Changes.tsx';
import { Markdown } from './markdown.tsx';
import { Splitter, useStoredWidth } from './Splitter.tsx';
import { conn, useConn, type WorkAnswer } from './conn.ts';
import { hub, useWant, type NewTabOptions, type WorkWant } from './hub.ts';

type TabView = ProjectView['tabs'][number];
type Ask = Parameters<typeof conn.work>[1];
type Act = (what: string, ask: Ask) => Promise<WorkAnswer>;
type OnNewTab = (kind: TabType, cwd?: string, options?: NewTabOptions) => void;

const STATUSES: { id: WorkStatus; label: string; hint: string }[] = [
  { id: 'doing', label: 'Doing', hint: 'Someone is working on it' },
  { id: 'review', label: 'To review', hint: 'Work on it stopped and left something to look at' },
  { id: 'todo', label: 'To do', hint: 'Waiting in the queue' },
  { id: 'done', label: 'Done', hint: 'Finished' },
];
const statusLabel = (s: WorkStatus) => STATUSES.find((x) => x.id === s)?.label ?? s;

/** A branch name for the work on an item: work-12-fix-the-login-page. */
function workBranch(w: WorkItem): string {
  const words = w.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `work-${w.id}${words ? `-${words}` : ''}`;
}

/** A title typed with #tags in it, taken apart: "Fix login #auth #ui". */
function typed(text: string): { title: string; tags: string[]; priority?: WorkPriority } {
  const tags: string[] = [];
  let priority: WorkPriority | undefined;
  const title = text
    .replace(/(^|\s)!(high|low)\b/gi, (_m, sp: string, p: string) => {
      priority = p.toLowerCase() as WorkPriority;
      return sp;
    })
    .replace(/(^|\s)#([\w-]+)/g, (_m, sp: string, tag: string) => {
      tags.push(tag.toLowerCase());
      return sp;
    })
    .replace(/\s+/g, ' ')
    .trim();
  return { title, tags, priority };
}

/** Whether an item is one of those a filter means; as the server reads it. */
const fits = (w: WorkItem, f: WorkFilter): boolean => (!f.tag || w.tags.includes(f.tag)) && (!f.plan || w.plan === f.plan) && (!f.priority || (w.priority ?? 'normal') === f.priority);

function Priority({ w }: { w: WorkItem }) {
  if (!w.priority || w.priority === 'normal') return null;
  return <span className={`badge work-prio-${w.priority}`}>{w.priority === 'high' ? '↑ high' : '↓ low'}</span>;
}

/** What git shows of the work, in a few words; and whether that disagrees with the status. */
function evidenceOf(w: WorkItem): { text: string; odd?: string } | undefined {
  const e = w.evidence;
  if (!e) return undefined;
  if (e.gone) return { text: `the branch ${w.branch} is gone`, odd: w.status === 'doing' ? 'It is marked as being done, but its branch is no longer there.' : undefined };
  const text = !e.commits ? 'no commits yet' : `${e.commits} commit${e.commits === 1 ? '' : 's'}${e.merged ? ', in the default branch' : ', not merged yet'}`;
  if (w.status === 'done' && !e.commits) return { text, odd: 'It is marked done, but nothing was committed for it.' };
  if (w.status === 'done' && !e.merged) return { text, odd: 'It is marked done, but its commits are not in the default branch yet.' };
  if (w.status === 'doing' && e.merged) return { text, odd: 'Its commits are already in the default branch.' };
  return { text };
}

const lastLine = (w: WorkItem): string => (w.log.length ? w.log[w.log.length - 1].replace(/^[\d-]+ [\d:]+ — /, '') : '');

function Bar({ done, total, label }: { done: number; total: number; label?: string }) {
  if (!total) return null;
  return (
    <span className="work-bar" title={label ?? `${done} of ${total}`}>
      <span className="track" aria-hidden="true">
        <span style={{ width: `${Math.round((done / total) * 100)}%` }} />
      </span>
      <span className="muted">
        {done}/{total}
      </span>
    </span>
  );
}

/** Where the work on an item stands, as whoever does it wrote it down. */
function Progress({ p, full }: { p: WorkProgress | undefined; full?: boolean }) {
  if (!p) return <span className="muted">No progress written down yet.</span>;
  const done = p.steps.filter((s) => s.done).length;
  const now = p.steps.find((s) => !s.done);
  return (
    <div className="work-progress">
      {p.steps.length > 0 && (
        <div className="row">
          <Bar done={done} total={p.steps.length} label={`${done} of ${p.steps.length} steps done`} />
          {!full && <span className="now">{now ? `Now: ${now.text}` : 'Every step is done.'}</span>}
        </div>
      )}
      {p.standing && <div className="standing">{p.standing}</div>}
      {full && p.steps.length > 0 && (
        <ol className="work-steps">
          {p.steps.map((s, i) => (
            <li key={i} className={s.done ? 'done' : s === now ? 'now' : ''}>
              <span aria-hidden="true">{s.done ? '✓' : s === now ? '▸' : '○'}</span> {s.text}
            </li>
          ))}
        </ol>
      )}
      {p.problems.map((x, i) => (
        <div key={i} className="work-problem">
          <span aria-hidden="true">⚠</span> {x}
        </div>
      ))}
    </div>
  );
}

const span = (since: number): string => ago(since).replace(' ago', '');

/** What tells whether work is moving or stuck: how long on the step, how long with a problem, what is run again and again. */
function Pace({ w, a }: { w?: WorkItem; a: WorkActivity | undefined }) {
  const live = a && !a.over;
  const facts: { text: string; warn?: boolean }[] = [];
  const step = w?.progress?.steps.find((x) => !x.done);
  if (w?.stepSince && step) facts.push({ text: `on this step for ${span(w.stepSince)}`, warn: Date.now() - w.stepSince > 20 * 60_000 });
  if (w?.troubleSince) facts.push({ text: `a problem open for ${span(w.troubleSince)}`, warn: Date.now() - w.troubleSince > 10 * 60_000 });
  if (live && a.again) facts.push({ text: `ran “${a.again.what.slice(0, 60)}” ${a.again.times} times${a.again.failed ? `, ${a.again.failed} failed` : ''}`, warn: a.again.times >= 5 });
  if (live && Date.now() - a.since > 5 * 60_000) {
    if (a.wroteAt) Date.now() - a.wroteAt > 5 * 60_000 && facts.push({ text: `no file changed for ${span(a.wroteAt)}`, warn: Date.now() - a.wroteAt > 15 * 60_000 });
    else facts.push({ text: 'no file changed in this turn' });
  }
  if (w?.progress && live && Date.now() - w.updated > 60_000) facts.push({ text: `progress recorded ${ago(w.updated)}` });
  if (!facts.length) return null;
  return (
    <div className="work-pace">
      {facts.map((f, i) => (
        <span key={i} className={f.warn ? 'badge warn' : 'badge'}>
          {f.text}
        </span>
      ))}
    </div>
  );
}

/** Has a working agent say now where its item stands. */
function AskNow({ tab, asked, busy, act }: { tab: TabView; asked?: boolean; busy: string | null; act: Act }) {
  if (asked) return <span className="muted">asked; it answers at its next step…</span>;
  return (
    <button className="ghost bordered small" disabled={!!busy} title="Has it record now what it is doing, the steps, and what is holding it up. It reads this at its next step and carries on; it costs one round of the model." onClick={() => void act('ask', { q: 'ask', tab: tab.id })}>
      Ask how it is going
    </button>
  );
}

/** What the agent is seen doing, whatever it says: its tool calls of the turn, summed up. */
function Seen({ a, brief, going }: { a: WorkActivity | undefined; brief?: boolean; going?: boolean }) {
  if (!a) return going ? <div className="work-seen muted">This turn: just started.</div> : null;
  if (a.reporting && !a.tools) return <div className="work-seen">Being asked where the work stands…</div>;
  // A turn has begun and what is known is of the turn before it.
  const stale = !!going && !!a.over && !a.reporting;
  const parts = [
    `${a.tools} tool call${a.tools === 1 ? '' : 's'}`,
    a.files.length ? `${a.files.length} file${a.files.length === 1 ? '' : 's'} changed` : '',
    a.failed ? `${a.failed} failed` : '',
    a.over ? `ended ${ago(a.at)}` : `going since ${ago(a.since).replace(' ago', '')}`,
  ].filter(Boolean);
  const recent = a.recent ?? [];
  return (
    <div className="work-seen-box">
      {!brief && a.asked && (
        <div className="work-said">
          <span className="muted">{a.over ? 'Was asked: ' : 'Asked: '}</span>
          {a.asked}
          {a.then && (
            <>
              <span className="muted"> · then: </span>
              {a.then}
            </>
          )}
        </div>
      )}
      {!brief && a.said && (
        <div className="work-said">
          <span className="muted">{a.over ? 'It ended saying: ' : 'It last said: '}</span>
          {a.said}
        </div>
      )}
      {stale ? (
        <div className="work-seen muted">A new turn has just started; the above is of the turn before.</div>
      ) : (
        <div className="work-seen" title={a.files.length ? `Changed:\n${a.files.join('\n')}` : undefined}>
          <span className="muted">{a.reporting ? 'Being asked where the work stands · ' : a.over ? 'Last turn: ' : 'This turn: '}</span>
          {parts.join(' · ')}
          {!brief && a.last && recent.length < 2 && (
            <>
              <span className="muted"> · {a.over ? 'last' : 'now'}: </span>
              <code>{a.last}</code>
            </>
          )}
        </div>
      )}
      {!brief && !stale && (recent.length > 1 || a.files.length > 0) && (
        <details className="work-calls" open={!a.over}>
          <summary className="muted">{a.over ? 'Its last calls' : 'What it is at'}</summary>
          <ol>
            {recent.map((l, i) => (
              <li key={i} className={i === recent.length - 1 && !a.over ? 'now' : ''}>
                <code>{l}</code>
              </li>
            ))}
          </ol>
          {a.files.length > 0 && (
            <div className="muted">
              Changed: {a.files.slice(0, 8).map((f) => f.split('/').pop()).join(', ')}
              {a.files.length > 8 ? ` and ${a.files.length - 8} more` : ''}
            </div>
          )}
        </details>
      )}
    </div>
  );
}

/** How the tests of one checkout stand, in a few words. */
function testWords(t: WorkTest): { text: string; kind: 'ok' | 'bad' | 'none' | 'going' } {
  if (t.running) return { text: `running, started ${ago(t.running)}`, kind: 'going' };
  if (!t.last) return { text: 'not run yet', kind: 'none' };
  const when = `${ago(t.last.at)}${t.last.head ? ` at ${t.last.head}` : ''}${t.last.dirty ? ' with uncommitted changes' : ''}`;
  return { text: `${t.last.ok ? 'passed' : 'failed'} ${when}${t.last.stale ? '; the checkout has changed since' : ''}`, kind: t.last.ok ? 'ok' : 'bad' };
}

type View = 'now' | 'queue' | 'plans';
interface Shown {
  view: View;
  item: number | null;
  plan: string | null;
}
/** What each Work tab was showing, so it is there again when the tab is come back to. */
const lastShown = new Map<string, Shown>();

/** Reads the project's work again when the server says it changed, and now and then for files edited by hand. */
function useWork(proj: string): WorkAnswer | undefined {
  const c = useConn();
  const version = c.workVersion.get(proj) ?? 0;
  useEffect(() => {
    void conn.loadWork(proj);
  }, [proj, version]);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden && conn.status === 'online') void conn.loadWork(proj);
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [proj]);
  return c.workData.get(proj);
}

export function WorkPane({ proj, tab, tabs, onNewTab }: { proj: string; tab: TabView; tabs: TabView[]; onNewTab: OnNewTab }) {
  const key = `${proj}#${tab.id}`;
  const data = useWork(proj);
  const [width, setWidth] = useStoredWidth('lightshell.workWidth', 360);
  const [shown, show] = useState<Shown>(() => lastShown.get(key) ?? { view: 'now', item: null, plan: null });
  const set = (next: Partial<Shown>) =>
    show((cur) => {
      const all = { ...cur, ...next };
      lastShown.set(key, all);
      return all;
    });
  const open = (w: WorkWant) => set(w.item !== undefined ? { view: 'queue', item: w.item } : { view: 'plans', plan: w.plan ?? null });
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [group, setGroup] = useState<'status' | 'tag' | 'plan'>(() => {
    const g = localStorage.getItem('lightshell.workGroup');
    return g === 'tag' || g === 'plan' ? g : 'status';
  });
  const [tag, setTag] = useState('');
  const [prio, setPrio] = useState<WorkPriority | ''>('');
  /** A group of the list the sending is narrowed to, on top of what is shown. */
  const [scope, setScope] = useState<WorkFilter>({});
  const [showDone, setShowDone] = useState(false);
  const [adding, setAdding] = useState('');

  useWant<WorkWant>(key, open);

  const act: Act = async (what, ask) => {
    setBusy(what);
    const r = await conn.work(proj, ask);
    setBusy(null);
    setProblem(r.ok ? null : (r.error ?? 'That did not work.'));
    if (r.ok) void conn.loadWork(proj);
    return r;
  };

  const all = data?.items ?? [];
  const plans = data?.plans ?? [];
  const planOf = (id: string | undefined) => plans.find((p) => p.id === id);
  const tags = useMemo(() => [...new Set(all.flatMap((w) => w.tags))].sort(), [all]);
  const item = all.find((w) => w.id === shown.item);
  const plan = planOf(shown.plan ?? undefined);

  const add = async () => {
    const { title, tags: its, priority } = typed(adding);
    if (!title) return;
    const r = await act('add', { q: 'add', title, tags: its.length ? its : tag ? [tag] : undefined, priority: priority ?? (prio || undefined) });
    if (!r.ok || !r.item) return;
    setAdding('');
    set({ item: r.item.id });
  };

  /** Moves an item one place within its status, by trading places in the queue with its neighbour. */
  const move = async (w: WorkItem, by: -1 | 1) => {
    const same = all.filter((x) => x.status === w.status && (x.priority ?? 'normal') === (w.priority ?? 'normal'));
    const other = same[same.findIndex((x) => x.id === w.id) + by];
    if (!other) return;
    // Two with the same place (files written by hand) are told apart first.
    const [a, b] = w.rank === other.rank ? [w.rank + by, w.rank] : [other.rank, w.rank];
    await conn.work(proj, { q: 'update', item: other.id, rank: b });
    await act('move', { q: 'update', item: w.id, rank: a });
  };

  const switcher = (
    <div className="seg kind" role="group" aria-label="What to show">
      {(['now', 'queue', 'plans'] as View[]).map((v) => (
        <button key={v} aria-pressed={shown.view === v} onClick={() => set({ view: v })}>
          {v === 'now' ? 'Now' : v === 'queue' ? `Queue ${all.filter((w) => w.status !== 'done').length || ''}` : `Plans ${plans.length || ''}`}
        </button>
      ))}
    </div>
  );
  const trouble = problem && (
    <div className="msg error" role="alert">
      {problem}
    </div>
  );

  if (shown.view === 'now') {
    return (
      <div className="work work-now">
        <div className="work-now-head">
          {switcher}
          <span className="grow" />
          {data?.folder && (
            <span className="muted">
              Read from the files in <code>{data.folder}</code>
            </span>
          )}
        </div>
        {trouble}
        {data?.run && (
          <div className="work-now-run">
            <RunStrip data={data} tabs={tabs} busy={busy} act={act} open={open} />
          </div>
        )}
        {!data ? <div className="hint">Reading the work…</div> : <Now proj={proj} data={data} tab={tab} tabs={tabs} busy={busy} act={act} open={open} onNewTab={onNewTab} />}
      </div>
    );
  }

  const shownItems = all.filter((w) => fits(w, { tag: tag || undefined, priority: prio || undefined }) && (showDone || w.status !== 'done'));
  const groups: { name: string; hint?: string; items: WorkItem[]; only?: WorkFilter }[] = (
    group === 'status'
      ? STATUSES.map((s) => ({ name: s.label, hint: s.hint, items: shownItems.filter((w) => w.status === s.id) }))
      : group === 'tag'
        ? [...tags.filter((t) => !tag || t === tag).map((t) => ({ name: `#${t}`, items: shownItems.filter((w) => w.tags.includes(t)), only: { tag: t } })), { name: 'No tag', items: shownItems.filter((w) => !w.tags.length) }]
        : [...plans.map((p) => ({ name: p.title, items: shownItems.filter((w) => w.plan === p.id), only: { plan: p.id } })), { name: 'No plan', items: shownItems.filter((w) => !planOf(w.plan)) }]
  ).filter((g) => g.items.length);
  // What Send next and Run all mean: what the list is narrowed to, and the group picked in it.
  const filter: WorkFilter = { tag: scope.tag ?? (tag || undefined), plan: scope.plan, priority: prio || undefined };
  const hasPrio = all.some((w) => w.priority && w.status !== 'done');
  const done = all.filter((w) => w.status === 'done').length;

  const row = (w: WorkItem, where: string) => {
    const ev = evidenceOf(w);
    const steps = w.progress?.steps ?? [];
    return (
      <li key={`${where}-${w.file}`} className={w.id === shown.item ? 'current' : ''}>
        <button aria-current={w.id === shown.item} onClick={() => set({ item: w.id })}>
          <span className="issue-title">
            <span className="muted">{w.id}</span> {w.title}
          </span>
          <span className="issue-sub">
            {w.status === 'doing' && tabs.find((t) => t.id === w.tab)?.busy && <span className="spinner" title="An agent is working on it now" />}
            <Priority w={w} />
            {group !== 'status' && <span className={`badge work-${w.status}`}>{statusLabel(w.status)}</span>}
            {group !== 'tag' &&
              w.tags.map((t) => (
                <span key={t} className="work-tag">
                  #{t}
                </span>
              ))}
            {group !== 'plan' && planOf(w.plan) && <span className="work-plan">{planOf(w.plan)!.title}</span>}
            {w.status !== 'done' && steps.length > 0 && <Bar done={steps.filter((s) => s.done).length} total={steps.length} />}
            {(ev?.odd || !!w.progress?.problems.length) && (
              <span className="badge warn" title={ev?.odd ?? w.progress?.problems.join('\n')}>
                {ev?.odd ? 'check' : 'problem'}
              </span>
            )}
            <span className="muted">{ago(w.updated)}</span>
          </span>
        </button>
      </li>
    );
  };

  return (
    <div className="changes issues work">
      <div className="changes-list" style={{ width }}>
        {shown.view === 'queue' ? (
          <>
            <div className="issues-head">
              {switcher}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void add();
                }}
              >
                <input value={adding} onChange={(e) => setAdding(e.target.value)} placeholder="Add something to do  #tag" title="Type what is to be done and press Enter. Words that start with # become its tags." aria-label="Add an item to the work queue" disabled={busy === 'add'} />
              </form>
              <div className="row">
                <div className="seg" role="group" aria-label="Group the items by">
                  {(['status', 'tag', 'plan'] as const).map((g) => (
                    <button
                      key={g}
                      aria-pressed={group === g}
                      onClick={() => {
                        setGroup(g);
                        localStorage.setItem('lightshell.workGroup', g);
                      }}
                    >
                      By {g}
                    </button>
                  ))}
                </div>
                <span className="grow" />
                <label className="work-done" title="Also list what is done">
                  <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> Done{done ? ` (${done})` : ''}
                </label>
              </div>
              {(tags.length > 0 || hasPrio) && (
                <div className="work-tags" role="group" aria-label="Show only one tag or priority">
                  {hasPrio &&
                    (['high', 'low'] as const).map((p) => (
                      <button key={p} className={`work-tag work-prio-${p}`} aria-pressed={prio === p} title={`Only items of ${p} priority`} onClick={() => setPrio(prio === p ? '' : p)}>
                        {p === 'high' ? '↑ high' : '↓ low'}
                      </button>
                    ))}
                  {tags.map((t) => (
                    <button key={t} className="work-tag" aria-pressed={tag === t} onClick={() => setTag(tag === t ? '' : t)}>
                      #{t}
                    </button>
                  ))}
                </div>
              )}
              {data && all.length > 0 && (
                <Runner
                  tab={tab}
                  tabs={tabs}
                  data={data}
                  filter={filter}
                  words={[scope.plan ? planOf(scope.plan)?.title : '', filter.tag ? `#${filter.tag}` : '', filter.priority ? `${filter.priority} priority` : ''].filter(Boolean).join(', ')}
                  clear={scope.tag || scope.plan ? () => setScope({}) : undefined}
                  busy={busy}
                  act={act}
                  open={open}
                  onNewTab={onNewTab}
                />
              )}
            </div>
            {trouble}
            {!data ? (
              !problem && <div className="hint">Reading the queue…</div>
            ) : !all.length ? (
              <div className="hint">
                Nothing to do yet. Write the first item above, or{' '}
                <button className="link" onClick={() => set({ view: 'now' })}>
                  fill the queue from what the project already holds
                </button>
                .
                <br />
                Each item is kept as a small text file in the project, in <code>.lightshell/work/</code>, which you can commit and which any agent can read.
              </div>
            ) : !groups.length ? (
              <div className="hint">{tag ? `Nothing open is tagged #${tag}.` : 'Everything is done.'}</div>
            ) : (
              <div className="work-groups">
                {groups.map((g) => (
                  <section key={g.name} aria-label={g.name}>
                    <h3 title={g.hint}>
                      {g.name} <span className="muted">{g.items.length}</span>
                      {g.only && g.items.some((w) => w.status === 'todo') && (
                        <button
                          className="link work-only"
                          aria-pressed={scope.tag === g.only.tag && scope.plan === g.only.plan}
                          title="Send next and Run all then mean the items of this group only"
                          onClick={() => setScope(scope.tag === g.only!.tag && scope.plan === g.only!.plan ? {} : g.only!)}
                        >
                          {scope.tag === g.only.tag && scope.plan === g.only.plan ? 'sending from here ×' : 'send from here'}
                        </button>
                      )}
                    </h3>
                    <ul className="pulls">{g.items.map((w) => row(w, g.name))}</ul>
                  </section>
                ))}
              </div>
            )}
          </>
        ) : (
          <>
            <div className="issues-head">
              {switcher}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!adding.trim()) return;
                  void act('plan', { q: 'planAdd', title: adding }).then((r) => {
                    if (!r.ok || !r.plan) return;
                    setAdding('');
                    set({ plan: r.plan.id });
                  });
                }}
              >
                <input value={adding} onChange={(e) => setAdding(e.target.value)} placeholder="A new plan: what it is for" aria-label="Add a plan" disabled={busy === 'plan'} />
              </form>
            </div>
            {trouble}
            {!plans.length ? (
              <div className="hint">
                No plans yet. A plan is one line of work in the project, such as “Portability” or “Faster start-up”: a document saying what is wanted, and the items that get it there.
                <br />
                Each is a file in <code>.lightshell/plans/</code>. A session can be started on a plan at any time and carries on from what the files say.
              </div>
            ) : (
              <ul className="pulls">
                {plans.map((p) => {
                  const mine = all.filter((w) => w.plan === p.id);
                  return (
                    <li key={p.id} className={p.id === shown.plan ? 'current' : ''}>
                      <button aria-current={p.id === shown.plan} onClick={() => set({ plan: p.id })}>
                        <span className="issue-title">{p.title}</span>
                        <span className="issue-sub">
                          {p.status !== 'active' && <span className="badge work-done">{p.status === 'paused' ? 'Paused' : 'Done'}</span>}
                          <Bar done={mine.filter((w) => w.status === 'done').length} total={mine.length} />
                          {mine.some((w) => w.status === 'doing') && <span className="badge work-doing">being worked on</span>}
                          {mine.some((w) => w.status === 'review') && <span className="badge work-review">to review</span>}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>
      <Splitter label="Resize the list" width={width} onChange={setWidth} min={240} keepRight={300} initial={360} />
      <div className="changes-diff issue-view">
        {shown.view === 'queue' ? (
          item ? (
            <Item key={item.file} proj={proj} tab={tab} tabs={tabs} item={item} plans={plans} busy={busy} act={act} move={move} onNewTab={onNewTab} onGone={() => set({ item: null })} setProblem={setProblem} />
          ) : (
            <div className="hint">{all.length ? 'Pick an item to see it.' : 'The work queue holds what is to be done in this project: by you, or by an agent you give an item to.'}</div>
          )
        ) : plan ? (
          <Plan key={plan.id} proj={proj} tab={tab} tabs={tabs} plan={plan} items={all.filter((w) => w.plan === plan.id)} busy={busy} act={act} onNewTab={onNewTab} openItem={(id) => set({ view: 'queue', item: id })} onGone={() => set({ plan: null })} />
        ) : (
          <div className="hint">{plans.length ? 'Pick a plan to see it.' : 'Plans keep several lines of work apart in one project, each with its own document and its own items.'}</div>
        )}
      </div>
    </div>
  );
}

/** The agents that can be given work, and the one picked. */
function useAgent(): { pick: ReactNode; agent: string | undefined; name: string } {
  const c = useConn();
  const agents = (c.info?.agents ?? []).filter((a) => !a.unavailable);
  const [agent, setAgent] = useState('');
  const chosen = agents.find((a) => a.id === agent) ?? agents[0];
  const pick =
    agents.length > 1 ? (
      <select value={chosen?.id ?? ''} onChange={(e) => setAgent(e.target.value)} aria-label="Which agent">
        {agents.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
    ) : (
      <span>{chosen?.name ?? 'an agent'}</span>
    );
  return { pick, agent: chosen?.id, name: chosen?.name ?? 'an agent' };
}

/** Hands something to a session that is open already: it knows what it has been doing, so it is told nothing. */
function OpenSession({ tabs, not, label, doing, hint, busy, onPick }: { tabs: TabView[]; not?: string; label: string; doing: string; hint?: string; busy: boolean; onPick: (tab: string) => void }) {
  const open = tabs.filter((t) => t.type === 'claude' && t.id !== not);
  const [picked, setPicked] = useState('');
  if (!open.length) return null;
  const tab = open.find((t) => t.id === picked) ?? open[0];
  return (
    <span className="where">
      <span className="muted">{label}</span>
      <select value={tab.id} onChange={(e) => setPicked(e.target.value)} aria-label="Which open session">
        {open.map((t) => (
          <option key={t.id} value={t.id}>
            {hub.agentName(t)} · {t.title}
          </option>
        ))}
      </select>
      <button className="ghost bordered small" disabled={busy} title={hint ?? 'For work that session is already doing: it is not sent anything'} onClick={() => onPick(tab.id)}>
        {doing}
      </button>
    </span>
  );
}

/** The queue being worked through by an agent, or how that went: where it is, and the ways to hold or end it. */
function RunStrip({ data, tabs, busy, act, open }: { data: WorkAnswer; tabs: TabView[]; busy: string | null; act: Act; open: (w: WorkWant) => void }) {
  const run = data.run;
  if (!run) return null;
  const its = tabs.find((t) => t.id === run.tab);
  const item = data.items?.find((w) => w.id === run.item);
  const about = [run.filter.plan ? (data.plans?.find((p) => p.id === run.filter.plan)?.title ?? run.filter.plan) : '', run.filter.tag ? `#${run.filter.tag}` : '', run.filter.priority ? `${run.filter.priority} priority` : ''].filter(Boolean).join(', ');
  const set = (how: 'go' | 'last' | 'end') => void act('runSet', { q: 'runSet', how });
  return (
    <div className={`work-run ${run.state}`} role="status">
      <div className="row">
        {run.state === 'going' && <span className="spinner" aria-hidden="true" />}
        <b>{run.state === 'going' ? 'Working through the queue' : run.state === 'paused' ? 'The run through the queue waits for you' : 'The run through the queue is over'}</b>
        {about && <span className="muted">only {about}</span>}
        <span className="muted">
          {run.done.length} gone through{run.state !== 'ended' ? ` · ${run.left ?? 0} more to do` : ''}
        </span>
        <span className="grow" />
        {its && (
          <button className="link" onClick={() => hub.showTab(its.id)} title="Show the session">
            {hub.agentName(its)} · {its.title}
          </button>
        )}
      </div>
      {item && run.state !== 'ended' && (
        <div>
          <span className="muted">{run.state === 'going' ? 'Now: ' : 'Stopped at: '}</span>
          <button className="link work-open" onClick={() => open({ item: item.id })}>
            <span className="muted">{item.id}</span> {item.title}
          </button>
        </div>
      )}
      {run.why && <div className={run.state === 'paused' ? 'work-problem' : 'muted'}>{run.why}</div>}
      <div className="row">
        {run.state === 'paused' && (
          <button className="primary small" disabled={!!busy} title="Leaves the item it stopped at as it is and sends the next one. Answering the agent in its tab instead carries the run on by itself once it says the item is finished." onClick={() => set('go')}>
            Skip to the next item
          </button>
        )}
        {run.state === 'going' && (
          <label className="work-done">
            <input type="checkbox" checked={!!run.last} disabled={!!busy} onChange={() => set('last')} /> End after this item
          </label>
        )}
        <button className="ghost bordered small" disabled={!!busy} title={run.state === 'going' ? 'No more items are sent. The agent is not stopped: do that in its tab.' : undefined} onClick={() => set('end')}>
          {run.state === 'ended' ? 'Dismiss' : 'End the run'}
        </button>
      </div>
    </div>
  );
}

/** Sends work from the queue to an agent: the next item, or every one that matches, one after the other. */
function Runner({ tab, tabs, data, filter, words, clear, busy, act, open, onNewTab }: { tab: TabView; tabs: TabView[]; data: WorkAnswer; filter: WorkFilter; words: string; clear?: () => void; busy: string | null; act: Act; open: (w: WorkWant) => void; onNewTab: OnNewTab }) {
  const c = useConn();
  const agents = (c.info?.agents ?? []).filter((a) => !a.unavailable);
  const sessions = tabs.filter((t) => t.type === 'claude');
  const [picked, setPicked] = useState('');
  const [commit, setCommit] = useState(() => localStorage.getItem('lightshell.workCommit') === '1');
  const choices = [...sessions.map((t) => ({ id: t.id, label: `${hub.agentName(t)} · ${t.title}${t.busy ? ' (busy)' : ''}` })), ...agents.map((a) => ({ id: `new:${a.id}`, label: `A new session of ${a.name}` }))];
  const to = choices.find((x) => x.id === picked)?.id ?? choices[0]?.id ?? '';
  const todo = (data.items ?? []).filter((w) => w.status === 'todo' && fits(w, filter));
  const next = todo[0];
  const running = !!data.run && data.run.state !== 'ended';
  /** Does something with the tab picked, which is made first when a new session was asked for. */
  const withTab = (go: (id: string) => void) => {
    if (!to.startsWith('new:')) return go(to);
    onNewTab('claude', tab.cwd, { agent: to.slice(4), title: 'Queue', then: (key) => go(key.slice(key.indexOf('#') + 1)) });
  };
  return (
    <div className="work-runner">
      {data.run && <RunStrip data={data} tabs={tabs} busy={busy} act={act} open={open} />}
      <div className="row">
        <span className="muted">Next{words ? ` of ${words}` : ''}:</span>
        {next ? (
          <button className="link work-open" onClick={() => open({ item: next.id })}>
            <span className="muted">{next.id}</span> {next.title}
          </button>
        ) : (
          <span className="muted">nothing is to do</span>
        )}
        {clear && (
          <button className="link" onClick={clear} title="Send from the whole list again">
            ×
          </button>
        )}
      </div>
      <div className="row">
        <select value={to} onChange={(e) => setPicked(e.target.value)} aria-label="Which session the work is sent to">
          {choices.map((x) => (
            <option key={x.id} value={x.id}>
              {x.label}
            </option>
          ))}
        </select>
        <button className="primary small" disabled={!!busy || !next || !to} title="Gives the next item to that session and sends it there now" onClick={() => withTab((id) => void act('send', { q: 'send', tab: id, filter }))}>
          Send next
        </button>
        <button
          className="ghost bordered small"
          disabled={!!busy || !next || !to || running}
          title={running ? 'The queue is already being worked through' : `That session is sent these ${todo.length} item${todo.length === 1 ? '' : 's'} one after the other, each when the one before is finished, and stops when it needs you. Its own permission mode applies.`}
          onClick={() => withTab((id) => void act('run', { q: 'run', tab: id, filter, commit }))}
        >
          Run all {todo.length || ''}
        </button>
        <label className="work-done" title="When running all: the agent commits each item's work when it is finished (it does not push). Without this it leaves the changes for you to look at.">
          <input
            type="checkbox"
            checked={commit}
            onChange={(e) => {
              setCommit(e.target.checked);
              localStorage.setItem('lightshell.workCommit', e.target.checked ? '1' : '0');
            }}
          />{' '}
          commit each
        </label>
      </div>
    </div>
  );
}

/** How things are going, without asking anyone: the work under way, what waits, what is next, the tests. */
function Now({ proj, data, tab, tabs, busy, act, open, onNewTab }: { proj: string; data: WorkAnswer; tab: TabView; tabs: TabView[]; busy: string | null; act: Act; open: (w: WorkWant) => void; onNewTab: OnNewTab }) {
  const items = data.items ?? [];
  const plans = data.plans ?? [];
  const planOf = (id: string | undefined) => plans.find((p) => p.id === id);
  const tabOf = (w: WorkItem) => tabs.find((t) => t.id === w.tab);
  // What is being done is what an agent is at this moment, whatever the item's status says.
  const live = (w: WorkItem) => w.status === 'doing' && !!tabOf(w)?.busy;
  const doing = items.filter(live);
  const stalled = items.filter((w) => w.status === 'doing' && !live(w));
  const review = items.filter((w) => w.status === 'review');
  /** The item a session had last that waits to be looked at: what it is most likely back at, though nothing says so. */
  const lastOf = (t: TabView) => review.filter((w) => w.tab === t.id).sort((a, b) => b.updated - a.updated)[0];
  const found = items.filter((w) => w.status === 'todo' && /— Added by /.test(w.log[0] ?? '') && Date.now() - w.created < 24 * 3600_000);
  const taken = new Set(doing.map((w) => w.tab));
  const other = tabs.filter((t) => t.type === 'claude' && t.busy && !taken.has(t.id));
  const todo = items.filter((w) => w.status === 'todo');
  const active = plans.filter((p) => p.status === 'active');
  const loose = todo.filter((w) => !planOf(w.plan));
  const title = (w: WorkItem) => (
    <button className="link work-open" onClick={() => open({ item: w.id })}>
      <span className="muted">{w.id}</span> {w.title}
    </button>
  );
  const planChip = (w: WorkItem) =>
    planOf(w.plan) && (
      <button className="work-plan" onClick={() => open({ plan: w.plan })}>
        {planOf(w.plan)!.title}
      </button>
    );

  const empty = !items.length && !plans.length;
  const scanBox = <Scan proj={proj} tab={tab} busy={busy} act={act} open={open} onNewTab={onNewTab} />;

  return (
    <div className="work-now-body">
      {empty && (
        <section aria-label="Start the queue">
          <h3>Start the queue</h3>
          <div className="muted work-lead">
            Nothing here yet. Write what is to be done in the <b>Queue</b> yourself, or start from what the project already holds:
          </div>
          {scanBox}
        </section>
      )}
      <section aria-label="Being done">
        <h3>
          Being done <span className="muted">{doing.length + other.length}</span>
        </h3>
        {!doing.length && !other.length && <div className="muted">No agent is working right now.</div>}
        {doing.map((w) => {
          const its = tabOf(w)!;
          const ev = evidenceOf(w);
          return (
            <div key={w.file} className="work-card">
              <div className="row">
                <span className="spinner" aria-hidden="true" />
                {title(w)}
                {planChip(w)}
                <span className="grow" />
                <AskNow tab={its} asked={w.asked} busy={busy} act={act} />
                <button className="link" onClick={() => hub.showTab(its.id)} title="Show the session">
                  {hub.agentName(its)} · working now
                </button>
              </div>
              <Progress p={w.progress} full />
              <Pace w={w} a={w.activity} />
              <Seen a={w.activity} going />
              <div className="muted work-foot">{[ev?.text, `changed ${ago(w.updated)}`, lastLine(w)].filter(Boolean).join(' · ')}</div>
            </div>
          );
        })}
        {other.map((t) => (
          <div key={t.id} className="work-card">
            <div className="row">
              <span className="spinner" aria-hidden="true" />
              <button className="link work-open" onClick={() => hub.showTab(t.id)} title="Show the session">
                {t.title}
              </button>
              {planOf(t.plan) && (
                <button className="work-plan" onClick={() => open({ plan: t.plan })}>
                  {planOf(t.plan)!.title}
                </button>
              )}
              {lastOf(t) ? (
                <span className="muted">
                  given no item now; it last had {title(lastOf(t)!)}
                </span>
              ) : (
                <span className="muted" title="A question that is only answered needs no item. Once the session changes a file of the project, what was asked of it becomes an item.">
                  no item yet: it has changed nothing so far
                </span>
              )}
              <span className="grow" />
              <AskNow tab={t} busy={busy} act={act} />
              <button className="link" onClick={() => hub.showTab(t.id)} title="Show the session">
                {hub.agentName(t)} · working now
              </button>
            </div>
            <Pace a={data.seen?.[t.id]} />
            <Seen a={data.seen?.[t.id]} going />
          </div>
        ))}
      </section>

      {stalled.length > 0 && (
        <section aria-label="Started, nobody on it now">
          <h3 title="Marked as being done, but no agent is working on them at this moment">
            Started, nobody on it now <span className="muted">{stalled.length}</span>
          </h3>
          {stalled.map((w) => {
            const its = tabOf(w);
            const ev = evidenceOf(w);
            return (
              <div key={w.file} className="work-card">
                <div className="row">
                  {title(w)}
                  {planChip(w)}
                  <span className="grow" />
                  {its ? (
                    <button className="link" onClick={() => hub.showTab(its.id)} title="Show the session">
                      {hub.agentName(its)} · idle
                    </button>
                  ) : (
                    <span className="muted">{w.tab ? 'its session is closed' : 'given to no session'}</span>
                  )}
                </div>
                <Progress p={w.progress} />
                <Seen a={w.activity} />
                <div className="muted work-foot">{[ev?.text, `changed ${ago(w.updated)}`, lastLine(w)].filter(Boolean).join(' · ')}</div>
              </div>
            );
          })}
        </section>
      )}

      <section aria-label="Waiting for you">
        <h3>
          Waiting for you <span className="muted">{review.length}</span>
        </h3>
        {!review.length && <div className="muted">Nothing to look at.</div>}
        {review.map((w) => {
          const ev = evidenceOf(w);
          const left = w.progress?.steps.filter((s) => !s.done).length ?? 0;
          return (
            <div key={w.file} className="work-card">
              <div className="row">
                {title(w)}
                {planChip(w)}
              </div>
              <div className="muted work-foot">{[ev?.text, left ? `${left} step${left === 1 ? '' : 's'} not done` : w.progress?.steps.length ? 'every step done' : '', lastLine(w)].filter(Boolean).join(' · ')}</div>
              {w.progress?.problems.map((x, i) => (
                <div key={i} className="work-problem">
                  <span aria-hidden="true">⚠</span> {x}
                </div>
              ))}
            </div>
          );
        })}
      </section>

      {found.length > 0 && (
        <section aria-label="Found along the way">
          <h3 title="Added to the queue by agents in the last day, and not started yet">
            Found along the way <span className="muted">{found.length}</span>
          </h3>
          {found.map((w) => (
            <div key={w.file} className="work-card">
              <div className="row">
                {title(w)}
                <Priority w={w} />
                {planChip(w)}
              </div>
              <div className="muted work-foot">{[w.log[0]?.replace(/^[\d-]+ [\d:]+ — /, ''), ago(w.created)].filter(Boolean).join(' · ')}</div>
            </div>
          ))}
        </section>
      )}

      <section aria-label="Next">
        <h3>Next</h3>
        {!todo.length && <div className="muted">The queue is empty.</div>}
        {active.map((p) => {
          const mine = items.filter((w) => w.plan === p.id);
          const next = mine.filter((w) => w.status === 'todo');
          if (!mine.length) return null;
          return (
            <div key={p.id} className="work-card">
              <div className="row">
                <button className="link work-open" onClick={() => open({ plan: p.id })}>
                  {p.title}
                </button>
                <Bar done={mine.filter((w) => w.status === 'done').length} total={mine.length} label="Items done" />
              </div>
              {next.length ? (
                <ol className="work-next">
                  {next.slice(0, 3).map((w) => (
                    <li key={w.file}>{title(w)}</li>
                  ))}
                  {next.length > 3 && <li className="muted">and {next.length - 3} more</li>}
                </ol>
              ) : (
                <div className="muted">{mine.every((w) => w.status === 'done') ? 'Every item is done.' : 'Nothing waiting; the rest is under way.'}</div>
              )}
            </div>
          );
        })}
        {loose.length > 0 && (
          <div className="work-card">
            {active.length > 0 && <div className="muted">In no plan</div>}
            <ol className="work-next">
              {loose.slice(0, 5).map((w) => (
                <li key={w.file}>{title(w)}</li>
              ))}
              {loose.length > 5 && <li className="muted">and {loose.length - 5} more</li>}
            </ol>
          </div>
        )}
      </section>

      <section aria-label="Tests">
        <h3>Tests</h3>
        <Tests proj={proj} data={data} busy={busy} act={act} />
      </section>

      {!empty && (
        <section aria-label="Scan">
          <h3>Fill the queue from what the project already holds</h3>
          {scanBox}
        </section>
      )}

      <section aria-label="Agents">
        <h3>How the agents work</h3>
        <div className="work-tests">
          <div className="work-policy" role="radiogroup" aria-label="What an agent does with something broken it comes across">
            <span>When an agent comes across something broken (a failing test, a bug it notices) that has nothing to do with the item it is at:</span>
            {(
              [
                ['queue', 'Add it to the queue and carry on', 'It appears under Next, tagged bug, for you to decide when it is done.'],
                ['fix', 'Fix it right away when it is small', 'It is added to the queue and shown as being done while the agent fixes it; larger things are only added.'],
              ] as const
            ).map(([id, label, hint]) => (
              <label key={id} className="work-done wrap">
                <input type="radio" name={`found-${proj}`} checked={(data.settings?.found ?? 'queue') === id} disabled={!!busy} onChange={() => void act('settings', { q: 'settings', found: id })} />
                <span className="work-policy-name">{label}</span> <span>{hint}</span>
              </label>
            ))}
            <span className="muted">
              Not a matter of this choice: what the agent's own change broke, and what stands in the way of its item or is in the code the item is about. Those it fixes as part of the item, as a step in its progress; when such a fix would be large or is yours to decide, it adds an item of high priority and says its own item waits for it.
            </span>
            <span className="muted">Told to a session when it starts, and with every item it is given.</span>
          </div>
          <label className="work-done wrap">
            <input type="checkbox" checked={data.settings?.report !== false} disabled={!!busy} onChange={(e) => void act('settings', { q: 'settings', report: e.target.checked })} /> Have agents record where their item stands when they begin, when a turn ends, and every
            <input
              className="work-minutes"
              type="number"
              min={0}
              max={600}
              key={data.settings?.reportAfter}
              defaultValue={data.settings?.reportAfter ?? 5}
              disabled={!!busy || data.settings?.report === false}
              aria-label="Minutes of work"
              onBlur={(e) => Number(e.target.value) !== data.settings?.reportAfter && e.target.value !== '' && void act('settings', { q: 'settings', reportAfter: Number(e.target.value) })}
            />
            minutes of work
          </label>
          <span className="muted">Each asking is one more round of the model. What the agent is seen doing (its tool calls, the files it changes) is shown either way and costs nothing.</span>
        </div>
      </section>

      <section aria-label="GitHub">
        <h3>GitHub</h3>
        <Mirror proj={proj} data={data} busy={busy} act={act} />
      </section>
    </div>
  );
}

/** For a project that was not built with the queue: looks through it for plans and things to do, and brings in what is picked. */
function Scan({ proj, tab, busy, act, open, onNewTab }: { proj: string; tab: TabView; busy: string | null; act: Act; open: (w: WorkWant) => void; onNewTab: OnNewTab }) {
  const [scan, setScan] = useState<WorkScan | null>(null);
  const [said, setSaid] = useState('');
  const { pick, agent, name } = useAgent();
  const look = () => act('scan', { q: 'scan' }).then((r) => r.ok && setScan(r.scan ?? null));
  const deeper = async () => {
    const r = await act('scanBrief', { q: 'scanBrief' });
    if (r.ok && r.text) onNewTab('claude', tab.cwd, { agent, title: 'Scan the project', draft: r.text });
  };
  return (
    <div className="work-tests">
      <div className="work-fill">
        <div className="work-fill-opt">
          <b>Have an agent fill the queue</b>
          <span className="muted">It reads the project (the history, half-done work, which TODOs matter) and writes the plans and the items. A session opens with the request written out; nothing is sent until you send it.</span>
          <div className="row">
            <button className="primary small" disabled={!!busy || !agent} onClick={() => void deeper()}>
              {busy === 'scanBrief' ? '…' : 'Scan and fill the queue'}
            </button>
            <span className="muted">with</span>
            {pick}
          </div>
        </div>
        <div className="work-fill-opt">
          <b>Bring in the task lists it has</b>
          <span className="muted">Looks through the repository for plans, task lists and TODO comments, without an agent. Looking changes nothing; you pick what to bring in.</span>
          <div className="row">
            <button className="ghost bordered small" disabled={!!busy} onClick={() => void look()}>
              {busy === 'scan' ? '…' : scan ? 'Look again' : 'Look for task lists'}
            </button>
          </div>
        </div>
      </div>
      {scan && !scan.docs.length && <div className="muted">No document with a task list, and none named as a plan, roadmap or to-do list.</div>}
      {scan?.docs.map((d) => (
        <div key={d.file} className="work-test">
          <div className="row">
            <span>
              <b>{d.title}</b> <code>{d.file}</code>{' '}
              <span className="muted">
                {d.open} open, {d.done} done{d.open ? ` · ${d.fresh} not in the queue yet` : ''}
              </span>
            </span>
            <span className="grow" />
            {d.plan && (
              <button className="link" onClick={() => open({ plan: d.plan })}>
                Its plan
              </button>
            )}
            {(!d.plan || d.fresh > 0) && (
              <button
                className="ghost bordered small"
                disabled={!!busy}
                title={d.plan ? 'Adds its open tasks that are not in the queue yet to its plan' : 'Makes a plan with this name, and an item for each open task'}
                onClick={() =>
                  void act('scanTake', { q: 'scanTake', file: d.file }).then((r) => {
                    if (!r.ok) return;
                    setSaid(`${d.title}: ${r.text ?? ''}`);
                    void look();
                  })
                }
              >
                {d.plan ? `Add the ${d.fresh} new` : 'Bring in as a plan'}
              </button>
            )}
          </div>
          {d.some.length > 0 && !d.plan && <div className="muted work-some">{d.some.join(' · ')}{d.open > d.some.length ? ' · …' : ''}</div>}
        </div>
      ))}
      {said && <div className="muted">{said}</div>}
      {scan && scan.todoTotal > 0 && (
        <div className="muted" title={scan.todoFiles.map((t) => `${t.file}: ${t.count}`).join('\n')}>
          {scan.todoTotal} TODO and FIXME comment{scan.todoTotal === 1 ? '' : 's'} in {scan.todoIn} file{scan.todoIn === 1 ? '' : 's'}, most in {scan.todoFiles.slice(0, 3).map((t) => `${t.file} (${t.count})`).join(', ')}. They are not brought in one by one: which of them are real work takes reading.
        </div>
      )}
    </div>
  );
}

function Tests({ proj, data, busy, act, only }: { proj: string; data: WorkAnswer; busy: string | null; act: Act; only?: { dir: string; tab: string } }) {
  const c = useConn();
  const [command, setCommand] = useState(data.settings?.test ?? '');
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => setCommand(data.settings?.test ?? ''), [data.settings?.test]);
  const project = c.projects.find((p) => p.id === proj);
  const root = project?.root ?? '';
  const tests = (data.tests ?? []).filter((t) => (only ? t.dir === only.dir : true));
  const list: WorkTest[] = only && !tests.length ? [{ dir: only.dir, command: data.settings?.test ?? data.testGuess ?? '' }] : tests;
  const can = !!(data.settings?.test ?? data.testGuess);
  const tabIn = (dir: string) => (only ? only.tab : dir === root ? undefined : project?.tabs.find((t) => (t.tree ?? t.cwd) === dir)?.id);
  return (
    <div className="work-tests">
      {!only && (
        <label className="work-field">
          <span className="muted">Command</span>
          <input
            value={command}
            placeholder={data.testGuess ? `${data.testGuess} (found in the project)` : 'How the tests are run, such as: npm test'}
            spellCheck={false}
            onChange={(e) => setCommand(e.target.value)}
            onBlur={() => command.trim() !== (data.settings?.test ?? '') && void act('settings', { q: 'settings', test: command.trim() || null })}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
        </label>
      )}
      {list.map((t) => {
        const w = testWords(t);
        return (
          <div key={t.dir} className="work-test">
            <div className="row">
              <span className={`badge test-${w.kind}`}>{w.kind === 'ok' ? '✓' : w.kind === 'bad' ? '✕' : w.kind === 'going' ? <span className="spinner" /> : '–'}</span>
              <span>
                <b>{only ? 'Tests' : t.dir === root ? 'The project’s folder' : t.dir.split(/[\\/]/).pop()}</b> <span className="muted">{w.text}</span>
              </span>
              <span className="grow" />
              {t.last?.tail && (
                <button className="link" onClick={() => setOpen(open === t.dir ? null : t.dir)}>
                  {open === t.dir ? 'Hide output' : 'Output'}
                </button>
              )}
              {t.running ? (
                <button className="ghost bordered small" onClick={() => void act('test', { q: 'testStop', tab: tabIn(t.dir) })}>
                  Stop
                </button>
              ) : (
                <button className="ghost bordered small" disabled={!can || !!busy} title={can ? `Runs ${data.settings?.test ?? data.testGuess} in ${t.dir}` : 'Say on the Now page which command runs the tests'} onClick={() => void act('test', { q: 'test', tab: tabIn(t.dir) })}>
                  Run
                </button>
              )}
            </div>
            {open === t.dir && t.last && <pre className="work-tail">{t.last.tail || '(nothing was printed)'}</pre>}
          </div>
        );
      })}
    </div>
  );
}

function Mirror({ proj, data, busy, act }: { proj: string; data: WorkAnswer; busy: string | null; act: Act }) {
  const c = useConn();
  const [said, setSaid] = useState('');
  const github = !!c.repo.get(proj)?.github;
  const on = !!data.settings?.mirror;
  if (!github && !on) return <div className="muted">The project is not on GitHub. When it is, its items and plans can be kept there as issues too.</div>;
  return (
    <div className="work-tests">
      <label className="work-done">
        <input
          type="checkbox"
          checked={on}
          disabled={!!busy}
          onChange={(e) => {
            const turnOn = e.target.checked;
            const n = (data.items ?? []).filter((w) => w.status !== 'done' && !w.issue).length + (data.plans ?? []).filter((p) => p.status !== 'done' && !p.issue).length;
            const what = n ? `${n} issue${n === 1 ? '' : 's'} will be opened now, one for each open item and plan` : 'An issue will be opened for each new item and plan';
            if (turnOn && !confirm(`Keep this project's items and plans as GitHub issues too?\n\n${what}, where everyone who can see the repository sees them. Closing an issue there finishes the item here.`)) return;
            void act('settings', { q: 'settings', mirror: turnOn });
          }}
        />{' '}
        Keep the items and plans as GitHub issues too
      </label>
      {on && (
        <div className="row">
          {data.mirror?.error ? <span className="work-problem">{data.mirror.error}</span> : <span className="muted">{data.mirror?.at ? `Brought in line ${ago(data.mirror.at)}.` : 'Not brought in line yet.'}</span>}
          <span className="grow" />
          {said && <span className="muted">{said}</span>}
          <button className="ghost bordered small" disabled={!!busy} onClick={() => void act('mirror', { q: 'mirror' }).then((r) => setSaid(r.ok ? (r.text ?? '') : ''))}>
            {busy === 'mirror' ? '…' : 'Bring in line now'}
          </button>
        </div>
      )}
    </div>
  );
}

/** Opens a session of an agent on an item or a plan: a tab with what it needs to know written out. */
function useStart(proj: string, onNewTab: OnNewTab, setProblem: (p: string | null) => void) {
  const pending = useRef<((dir: string) => void) | null>(null);
  useEffect(
    () =>
      conn.tap((m) => {
        if (m.type !== 'worktrees' || m.proj !== proj || !m.op || !pending.current) return;
        const go = pending.current;
        pending.current = null;
        if (m.op.ok && m.op.added) go(m.op.added);
        else setProblem(m.op.error ?? 'The worktree was not made.');
      }),
    [proj, setProblem],
  );
  return async (what: { item?: WorkItem; plan?: WorkPlan }, agent: string | undefined, where: { cwd?: string; branch?: string }) => {
    const brief = await conn.work(proj, what.item ? { q: 'brief', item: what.item.id } : { q: 'brief', plan: what.plan?.id });
    if (!brief.ok || !brief.text) return setProblem(brief.error ?? 'The session could not be told where things stand.');
    const start = (cwd?: string) =>
      onNewTab('claude', cwd, {
        agent,
        title: (what.item ? `#${what.item.id} ${what.item.title}` : (what.plan?.title ?? '')).slice(0, 40),
        draft: brief.text,
        then: (key) => {
          const tab = key.slice(key.indexOf('#') + 1);
          if (what.item) void conn.work(proj, { q: 'give', item: what.item.id, tab });
          else if (what.plan) void conn.work(proj, { q: 'attach', tab, plan: what.plan.id });
        },
      });
    setProblem(null);
    if (!where.branch) return start(where.cwd);
    pending.current = start;
    conn.send({ type: 'worktreeAdd', proj, name: where.branch });
  };
}

function Item({
  proj,
  tab,
  tabs,
  item,
  plans,
  busy,
  act,
  move,
  onNewTab,
  onGone,
  setProblem,
}: {
  proj: string;
  tab: TabView;
  tabs: TabView[];
  item: WorkItem;
  plans: WorkPlan[];
  busy: string | null;
  act: Act;
  move: (w: WorkItem, by: -1 | 1) => Promise<void>;
  onNewTab: OnNewTab;
  onGone: () => void;
  setProblem: (p: string | null) => void;
}) {
  const c = useConn();
  const [title, setTitle] = useState(item.title);
  const [tagText, setTagText] = useState(item.tags.join(', '));
  const [body, setBody] = useState<string | null>(null);
  const [note, setNote] = useState('');
  // What was typed stays while it is being edited; otherwise the file's word counts.
  useEffect(() => setTitle(item.title), [item.title]);
  useEffect(() => setTagText(item.tags.join(', ')), [item.tags.join(',')]);

  const { pick, agent, name } = useAgent();
  const start = useStart(proj, onNewTab, setProblem);
  const its = tabs.find((t) => t.id === item.tab);
  const ev = evidenceOf(item);
  const hasGit = !!c.repo.get(proj) && !c.repo.get(proj)?.noRepo;
  const data = c.workData.get(proj);
  const itsDir = its ? (its.tree ?? its.cwd) : undefined;
  const started = item.status !== 'todo' && !!item.branch;

  const save = (patch: Omit<Extract<Ask, { q: 'update' }>, 'q' | 'item'>) => act('save', { q: 'update', item: item.id, ...patch });

  return (
    <div className="issue-body work-item">
      <div className="work-title">
        <span className="muted">{item.id}</span>
        <input value={title} aria-label="Title" onChange={(e) => setTitle(e.target.value)} onBlur={() => title.trim() && title.trim() !== item.title && void save({ title })} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
      </div>
      <div className="issue-meta">
        <div className="seg" role="group" aria-label="Status">
          {(['todo', 'doing', 'review', 'done'] as WorkStatus[]).map((s) => (
            <button key={s} aria-pressed={item.status === s} disabled={!!busy} title={STATUSES.find((x) => x.id === s)?.hint} onClick={() => item.status !== s && void save({ status: s, note: `Marked ${statusLabel(s).toLowerCase()} by hand.` })}>
              {statusLabel(s)}
            </button>
          ))}
        </div>
        <span className="muted">
          added {ago(item.created)} · changed {ago(item.updated)}
        </span>
        <span className="grow" />
        <button className="ghost small" disabled={!!busy} title="Earlier in the queue" aria-label="Move earlier in the queue" onClick={() => void move(item, -1)}>
          ↑
        </button>
        <button className="ghost small" disabled={!!busy} title="Later in the queue" aria-label="Move later in the queue" onClick={() => void move(item, 1)}>
          ↓
        </button>
      </div>
      <div className="row work-fields">
        <label className="work-field">
          <span className="muted">Tags</span>
          <input
            value={tagText}
            placeholder="auth, docs"
            spellCheck={false}
            onChange={(e) => setTagText(e.target.value)}
            onBlur={() => tagText.replace(/\s/g, '') !== item.tags.join(',') && void save({ tags: tagText.split(',').map((t) => t.trim()).filter(Boolean) })}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
        </label>
        <label className="work-field narrow">
          <span className="muted">Priority</span>
          <select value={item.priority ?? 'normal'} disabled={!!busy} onChange={(e) => void save({ priority: e.target.value as WorkPriority })}>
            <option value="high">High</option>
            <option value="normal">Normal</option>
            <option value="low">Low</option>
          </select>
        </label>
        <label className="work-field">
          <span className="muted">Plan</span>
          <select value={plans.some((p) => p.id === item.plan) ? item.plan : ''} disabled={!!busy} onChange={(e) => void save({ plan: e.target.value || null })}>
            <option value="">None</option>
            {plans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
        </label>
      </div>

      {(item.branch || its || ev || item.issue || item.tab) && (
        <div className="issue-work">
          {its ? (
            <span className="where">
              <button className="link" onClick={() => hub.showTab(its.id)} title="Show the session it was given to">
                {hub.agentName(its)} · {its.title}
              </button>
              <span className="badge">{its.busy ? 'working now' : 'idle'}</span>
            </span>
          ) : (
            item.tab && <span className="muted">The session it was given to is closed.</span>
          )}
          {item.branch && (
            <span className="where">
              <span className="muted">branch</span> <code>{item.branch}</code>
            </span>
          )}
          {ev && <span className={ev.odd ? 'badge warn' : 'muted'}>{ev.text}</span>}
          {item.issue && (
            <button className="link" onClick={() => hub.openIssues({ issue: item.issue })}>
              issue #{item.issue}
            </button>
          )}
        </div>
      )}
      {ev?.odd && (
        <div className="work-odd" role="status">
          {ev.odd}
        </div>
      )}

      {(item.status !== 'todo' || item.progress) && (
        <div className="work-block">
          <h3>How it is going</h3>
          <Progress p={item.progress} full />
          <Seen a={item.activity} />
          {its && itsDir && data && <Tests proj={proj} data={data} busy={busy} act={act} only={{ dir: itsDir, tab: its.id }} />}
        </div>
      )}

      {item.status !== 'done' && (
        <div className="issue-acts">
          <span className="muted">{item.status === 'todo' ? 'Give it to' : its ? 'Give it to another session of' : 'Carry on in a new session of'}</span>
          {pick}
          <button
            className="primary small"
            disabled={!!busy || !agent || !hasGit || started}
            title={!hasGit ? 'The project is not a git repository' : started ? `The work is already on the branch ${item.branch}` : `Makes a worktree on the new branch ${workBranch(item)} and opens a session of ${name} in it, so the work stays apart from what you are doing`}
            onClick={() => void start({ item }, agent, { branch: workBranch(item) })}
          >
            In a new worktree
          </button>
          <button className="ghost bordered small" disabled={!!busy || !agent} title={itsDir ? `Opens a session of ${name} where the work is, in ${itsDir}` : `Opens a session of ${name} in the project's own folder, on the branch it is on`} onClick={() => void start({ item }, agent, { cwd: itsDir ?? tab.cwd })}>
            {itsDir ? 'Where the work is' : 'Here'}
          </button>
          <span className="muted">The session is told where the work stands; nothing is sent until you send it.</span>
          <OpenSession tabs={tabs} label="Or send it to an open session now:" doing="Send it" hint="The item is sent to that session as a message, at once; it waits its turn if the session is busy" busy={!!busy} onPick={(t) => void act('send', { q: 'send', item: item.id, tab: t })} />
          <OpenSession tabs={tabs} not={its?.id} label="Or say that an open session is already at it:" doing="It is this one" busy={!!busy} onPick={(t) => void act('give', { q: 'give', item: item.id, tab: t })} />
        </div>
      )}

      {body === null ? (
        <div className="work-text">
          {item.body ? <Markdown text={item.body} /> : <span className="muted">No description.</span>}
          <button className="ghost bordered small" onClick={() => setBody(item.body)}>
            {item.body ? 'Edit' : 'Describe it'}
          </button>
        </div>
      ) : (
        <form
          className="issue-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save({ body }).then((r) => r.ok && setBody(null));
          }}
        >
          <textarea value={body} rows={12} autoFocus aria-label="Description" placeholder="What is to be done, where and why. Markdown." onChange={(e) => setBody(e.target.value)} />
          <div className="row">
            <button className="primary small" disabled={!!busy}>
              Save
            </button>
            <button type="button" className="ghost small" onClick={() => setBody(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      <div className="work-log">
        <h3>What happened</h3>
        {item.log.length ? (
          <ul>
            {item.log.map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
        ) : (
          <span className="muted">Nothing yet.</span>
        )}
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (note.trim()) void save({ note }).then((r) => r.ok && setNote(''));
          }}
        >
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note" aria-label="Add a note to the log" />
        </form>
      </div>

      <div className="row work-foot">
        <span className="muted">
          <code>{item.file}</code>
        </span>
        <span className="grow" />
        <button
          className="ghost small danger-text"
          disabled={!!busy}
          onClick={() => {
            if (!confirm(`Delete item ${item.id}, “${item.title}”? Its file is removed; git still has it if it was committed.`)) return;
            void act('remove', { q: 'remove', item: item.id }).then((r) => r.ok && onGone());
          }}
        >
          Delete
        </button>
      </div>
    </div>
  );
}

function Plan({
  proj,
  tab,
  tabs,
  plan,
  items,
  busy,
  act,
  onNewTab,
  openItem,
  onGone,
}: {
  proj: string;
  tab: TabView;
  tabs: TabView[];
  plan: WorkPlan;
  items: WorkItem[];
  busy: string | null;
  act: Act;
  onNewTab: OnNewTab;
  openItem: (id: number) => void;
  onGone: () => void;
}) {
  const [title, setTitle] = useState(plan.title);
  const [body, setBody] = useState<string | null>(null);
  const [adding, setAdding] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  useEffect(() => setTitle(plan.title), [plan.title]);
  const { pick, agent, name } = useAgent();
  const start = useStart(proj, onNewTab, setProblem);
  const sessions = tabs.filter((t) => t.type === 'claude' && t.plan === plan.id);
  const of = (s: WorkStatus) => items.filter((w) => w.status === s);
  const done = of('done');

  const line = (w: WorkItem, next?: boolean) => {
    const steps = w.progress?.steps ?? [];
    return (
      <li key={w.file}>
        <button className="link work-open" onClick={() => openItem(w.id)}>
          <span className="muted">{w.id}</span> {w.title}
        </button>
        {next && <span className="badge work-doing">next</span>}
        {w.status !== 'done' && steps.length > 0 && <Bar done={steps.filter((s) => s.done).length} total={steps.length} />}
        {!!w.progress?.problems.length && (
          <span className="badge warn" title={w.progress.problems.join('\n')}>
            problem
          </span>
        )}
      </li>
    );
  };

  return (
    <div className="issue-body work-item">
      <div className="work-title">
        <input value={title} aria-label="Title" onChange={(e) => setTitle(e.target.value)} onBlur={() => title.trim() && title.trim() !== plan.title && void act('plan', { q: 'planUpdate', plan: plan.id, title })} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} />
      </div>
      <div className="issue-meta">
        <div className="seg" role="group" aria-label="Status">
          {(['active', 'paused', 'done'] as WorkPlan['status'][]).map((s) => (
            <button key={s} aria-pressed={plan.status === s} disabled={!!busy} onClick={() => plan.status !== s && void act('plan', { q: 'planUpdate', plan: plan.id, status: s })}>
              {s === 'active' ? 'Active' : s === 'paused' ? 'Paused' : 'Done'}
            </button>
          ))}
        </div>
        <Bar done={done.length} total={items.length} label={`${done.length} of ${items.length} items done`} />
        <span className="muted">changed {ago(plan.updated)}</span>
        {plan.issue && (
          <button className="link" onClick={() => hub.openIssues({ issue: plan.issue })}>
            issue #{plan.issue}
          </button>
        )}
      </div>
      {problem && (
        <div className="msg error" role="alert">
          {problem}
        </div>
      )}

      <div className="issue-acts">
        <span className="muted">Start a session of</span>
        {pick}
        <button className="primary small" disabled={!!busy || !agent} title={`Opens a session of ${name} that is told what the plan is, what is done and what comes next`} onClick={() => void start({ plan }, agent, { cwd: tab.cwd })}>
          On this plan
        </button>
        <span className="muted">It carries on from what the files say, so a session can be closed at any time.</span>
        <OpenSession tabs={tabs.filter((t) => t.plan !== plan.id)} label="Or put an open session on it:" doing="Put it on this plan" busy={!!busy} onPick={(t) => void act('attach', { q: 'attach', tab: t, plan: plan.id })} />
        {sessions.length > 0 && (
          <span className="where">
            <span className="muted">Open now:</span>
            {sessions.map((t) => (
              <button key={t.id} className="link" onClick={() => hub.showTab(t.id)}>
                {t.title}
                {t.busy ? ' (working)' : ''}
              </button>
            ))}
          </span>
        )}
      </div>

      {body === null ? (
        <div className="work-text">
          {plan.body ? <Markdown text={plan.body} /> : <span className="muted">Nothing written yet: what is wanted, how it is to be got, what was decided.</span>}
          <button className="ghost bordered small" onClick={() => setBody(plan.body)}>
            {plan.body ? 'Edit' : 'Write the plan'}
          </button>
        </div>
      ) : (
        <form
          className="issue-form"
          onSubmit={(e) => {
            e.preventDefault();
            void act('plan', { q: 'planUpdate', plan: plan.id, body }).then((r) => r.ok && setBody(null));
          }}
        >
          <textarea value={body} rows={16} autoFocus aria-label="The plan" placeholder="What is wanted, how it is to be got, what was decided. Markdown." onChange={(e) => setBody(e.target.value)} />
          <div className="row">
            <button className="primary small" disabled={!!busy}>
              Save
            </button>
            <button type="button" className="ghost small" onClick={() => setBody(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      <div className="work-block">
        <h3>Its items</h3>
        {of('doing').length > 0 && (
          <>
            <div className="muted">Being done</div>
            <ul className="work-lines">{of('doing').map((w) => line(w))}</ul>
          </>
        )}
        {of('review').length > 0 && (
          <>
            <div className="muted">Waiting for you</div>
            <ul className="work-lines">{of('review').map((w) => line(w))}</ul>
          </>
        )}
        {of('todo').length > 0 && (
          <>
            <div className="muted">To do, in this order</div>
            <ul className="work-lines">{of('todo').map((w, i) => line(w, i === 0 && !of('doing').length))}</ul>
          </>
        )}
        {done.length > 0 && (
          <>
            <button className="link" onClick={() => setShowDone(!showDone)}>
              {showDone ? 'Hide' : 'Show'} the {done.length} done
            </button>
            {showDone && <ul className="work-lines">{done.map((w) => line(w))}</ul>}
          </>
        )}
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            const { title: t, tags } = typed(adding);
            if (t) void act('add', { q: 'add', title: t, tags: tags.length ? tags : undefined, plan: plan.id }).then((r) => r.ok && setAdding(''));
          }}
        >
          <input value={adding} onChange={(e) => setAdding(e.target.value)} placeholder="Add an item to this plan  #tag" aria-label="Add an item to this plan" />
        </form>
      </div>

      <div className="row work-foot">
        <span className="muted">
          <code>{plan.file}</code>
        </span>
        <span className="grow" />
        <button
          className="ghost small danger-text"
          disabled={!!busy}
          onClick={() => {
            if (!confirm(`Delete the plan “${plan.title}”? Its document is removed; its ${items.length} item${items.length === 1 ? '' : 's'} stay in the queue, in no plan.`)) return;
            void act('plan', { q: 'planRemove', plan: plan.id }).then((r) => r.ok && onGone());
          }}
        >
          Delete
        </button>
      </div>
    </div>
  );
}

/**
 * In an agent tab: what the session is working on and how far it is, at a glance. It is the
 * answer to "how are you doing?", read from the files instead of asked of the agent.
 */
export function WorkStrip({ proj, tab }: { proj: string; tab: TabView }) {
  const c = useConn();
  const version = c.workVersion.get(proj) ?? 0;
  const has = c.projects.find((p) => p.id === proj)?.tabs.some((t) => t.type === 'work');
  useEffect(() => {
    if (has || tab.plan) void conn.loadWork(proj);
  }, [proj, version, has, tab.plan]);
  const data = c.workData.get(proj);
  if (!data) return null;
  const mine = (data.items ?? []).filter((w) => w.tab === tab.id && (w.status === 'doing' || w.status === 'review'));
  const plan = (data.plans ?? []).find((p) => p.id === tab.plan);
  if (!mine.length && !plan) return null;
  return (
    <div className="work-strip">
      {plan && (
        <button className="work-plan" onClick={() => hub.openWork({ plan: plan.id })} title="The plan this session works on">
          {plan.title}
        </button>
      )}
      {mine.map((w) => {
        const steps = w.progress?.steps ?? [];
        const now = steps.find((s) => !s.done);
        return (
          <button key={w.file} className="strip-item" onClick={() => hub.openWork({ item: w.id })} title="Show this item in the Work tab">
            <span className="muted">{w.id}</span> <span className="strip-title">{w.title}</span>
            {steps.length > 0 && <Bar done={steps.filter((s) => s.done).length} total={steps.length} />}
            {now && <span className="muted strip-now">Now: {now.text}</span>}
            {!steps.length && w.activity && !w.activity.over && <span className="muted strip-now">{w.activity.tools} tool calls this turn</span>}
            {w.status === 'review' && <span className="badge work-review">to review</span>}
            {!!w.progress?.problems.length && (
              <span className="badge warn" title={w.progress.problems.join('\n')}>
                ⚠ {w.progress.problems.length}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
