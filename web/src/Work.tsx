// A Work tab: what is being done in the project, what comes next, and the plans it belongs to.
//
// Everything shown is read from files in the project's folder (.lightshell/work/ for the items,
// .lightshell/plans/ for the plans), through the server, so it can be kept in git and read by any
// agent. Three views of the same things:
//
//   Overview  how the work under way is doing, what waits for you, every plan as a line, what is next
//   Board     every item as a card, in columns by status, plan or tag; cards are dragged between them
//   Plans     the lines of work, each a document with its items
//
// An item opens in a panel beside whichever view it was picked in (WorkPanel.tsx), as do the
// settings. The graphics are in WorkViz.tsx, what is shared by all of it in WorkShared.tsx.
//
// A plan is the lasting memory of a line of work; a session is the passing one. A session can be
// started on a plan or an item at any time and is told where things stand from the files.

import { useEffect, useMemo, useState, type DragEvent, type ReactNode } from 'react';
import type { WorkFilter, WorkItem, WorkPlan, WorkPriority, WorkStatus } from '../../server/src/protocol.ts';
import { ago } from './Changes.tsx';
import { conn, useConn, type WorkAnswer } from './conn.ts';
import { hub, useWant, type WorkWant } from './hub.ts';
import { AskNow, Console, evidenceOf, fits, OpenSession, Pace, Runner, RunStrip, Scan, Tests, typed, useAgent, useStart, useWork, Vitals, type Act, type OnNewTab, type TabView } from './WorkShared.tsx';
import { Doc, ItemPanel, Problems, SetupPanel, StepList, TitleField } from './WorkPanel.tsx';
import { BurnUp, Dial, finishedAt, FlowBar, logLine, PlanLine, Segments, STATUSES, statusLabel, StatusMark, stepParts, type Part } from './WorkViz.tsx';
import './work.css';

type View = 'overview' | 'board' | 'plans';
interface Shown {
  view: View;
  item: number | null;
  plan: string | null;
  setup: boolean;
}
/** What each Work tab was showing, so it is there again when the tab is come back to. */
const lastShown = new Map<string, Shown>();

const VIEWS: { id: View; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'board', label: 'Board' },
  { id: 'plans', label: 'Plans' },
];
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const partsOf = (items: WorkItem[]): Part[] => (['done', 'review', 'doing', 'todo'] as WorkStatus[]).flatMap((s) => items.filter((w) => w.status === s).map((w) => ({ s, text: `${w.id} ${w.title}` })));

/** What the views are given. */
interface Ctx {
  proj: string;
  data: WorkAnswer;
  items: WorkItem[];
  plans: WorkPlan[];
  tab: TabView;
  tabs: TabView[];
  busy: string | null;
  act: Act;
  open: (w: WorkWant) => void;
  onNewTab: OnNewTab;
  current: number | null;
  /** An agent is at work on it at this moment, whatever its status says of it. */
  live: (w: WorkItem) => boolean;
  tabOf: (w: WorkItem) => TabView | undefined;
  planOf: (id: string | undefined) => WorkPlan | undefined;
}

export function WorkPane({ proj, tab, tabs, onNewTab }: { proj: string; tab: TabView; tabs: TabView[]; onNewTab: OnNewTab }) {
  const key = `${proj}#${tab.id}`;
  const data = useWork(proj);
  const [shown, show] = useState<Shown>(() => lastShown.get(key) ?? { view: 'overview', item: null, plan: null, setup: false });
  const set = (next: Partial<Shown>) =>
    show((cur) => {
      const all = { ...cur, ...next };
      lastShown.set(key, all);
      return all;
    });
  const open = (w: WorkWant) => set(w.item !== undefined ? { item: w.item, setup: false } : { view: 'plans', plan: w.plan ?? null, item: null, setup: false });
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState('');
  const [added, setAdded] = useState<WorkItem | null>(null);
  useEffect(() => {
    if (!added) return;
    const timer = window.setTimeout(() => setAdded(null), 8000);
    return () => window.clearTimeout(timer);
  }, [added]);

  useWant<WorkWant>(key, open);

  const act: Act = async (what, ask) => {
    setBusy(what);
    const r = await conn.work(proj, ask);
    setBusy(null);
    setProblem(r.ok ? null : (r.error ?? 'That did not work.'));
    if (r.ok) void conn.loadWork(proj);
    return r;
  };

  const items = data?.items ?? [];
  const plans = data?.plans ?? [];
  const tabOf = (w: WorkItem) => tabs.find((t) => t.id === w.tab);
  const planOf = (id: string | undefined) => plans.find((p) => p.id === id);
  const live = (w: WorkItem) => w.status === 'doing' && !!tabOf(w)?.busy;
  const item = items.find((w) => w.id === shown.item);
  const plan = shown.view === 'plans' ? planOf(shown.plan ?? undefined) : undefined;

  const add = async () => {
    const { title, tags, priority } = typed(adding);
    if (!title) return;
    const r = await act('add', { q: 'add', title, tags: tags.length ? tags : undefined, priority, plan: plan?.id });
    if (!r.ok || !r.item) return;
    setAdding('');
    setAdded(r.item);
  };

  /** Moves an item one place within its status, by trading places in the queue with its neighbour. */
  const move = async (w: WorkItem, by: -1 | 1) => {
    const same = items.filter((x) => x.status === w.status && (x.priority ?? 'normal') === (w.priority ?? 'normal'));
    const other = same[same.findIndex((x) => x.id === w.id) + by];
    if (!other) return;
    // Two with the same place (files written by hand) are told apart first.
    const [a, b] = w.rank === other.rank ? [w.rank + by, w.rank] : [other.rank, w.rank];
    await conn.work(proj, { q: 'update', item: other.id, rank: b });
    await act('move', { q: 'update', item: w.id, rank: a });
  };

  const ctx: Ctx | undefined = data && { proj, data, items, plans, tab, tabs, busy, act, open, onNewTab, current: item?.id ?? null, live, tabOf, planOf };
  const close = () => set({ item: null, setup: false });

  return (
    <div
      className="work"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented || !(item || shown.setup)) return;
        // In a field, Escape first leaves the field.
        const el = e.target as HTMLElement;
        if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return el.blur();
        close();
      }}
    >
      <header className="wk-top">
        <nav className="wk-views" aria-label="Views of the work">
          {VIEWS.map((v) => (
            <button key={v.id} aria-current={shown.view === v.id ? 'page' : undefined} onClick={() => set({ view: v.id, ...(v.id === 'plans' ? { plan: null } : {}) })}>
              {v.label}
            </button>
          ))}
        </nav>
        <form
          className="wk-add"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <span aria-hidden="true">+</span>
          <input value={adding} onChange={(e) => setAdding(e.target.value)} placeholder={plan ? `Add to ${plan.title}  #tag  !high` : 'Add something to do  #tag  !high'} title="Type what is to be done and press Enter. Words that start with # become its tags; !high or !low sets its priority." aria-label={plan ? `Add an item to the plan ${plan.title}` : 'Add an item to the work queue'} disabled={busy === 'add'} />
        </form>
        <button className="ghost small wk-gear" aria-pressed={shown.setup} onClick={() => set({ setup: !shown.setup, item: null })}>
          Settings
        </button>
      </header>
      {problem && (
        <div className="msg error wk-problem" role="alert">
          <span>{problem}</span>
          <button className="ghost small" onClick={() => setProblem(null)} aria-label="Dismiss">
            ✕
          </button>
        </div>
      )}
      <div className="wk-added" role="status">
        {added && (
          <span>
            <StatusMark s="done" size={13} /> Added{' '}
            <button
              className="link"
              onClick={() => {
                open({ item: added.id });
                setAdded(null);
              }}
            >
              {added.id} {added.title}
            </button>
          </span>
        )}
      </div>
      <div className="wk-stage">
        <div className="wk-main">
          {data?.run && (
            <div className="wk-run-box">
              <RunStrip data={data} tabs={tabs} busy={busy} act={act} open={open} />
            </div>
          )}
          {!ctx ? (
            !problem && <div className="hint">Reading the work…</div>
          ) : shown.view === 'overview' ? (
            <Overview {...ctx} onBoard={() => set({ view: 'board' })} onSetup={() => set({ setup: true, item: null })} />
          ) : shown.view === 'board' ? (
            <Board {...ctx} />
          ) : plan ? (
            <PlanPage key={plan.id} {...ctx} plan={plan} setProblem={setProblem} onBack={() => set({ plan: null })} />
          ) : (
            <Plans {...ctx} />
          )}
        </div>
        {ctx && item ? (
          <ItemPanel key={item.file} proj={proj} tab={tab} tabs={tabs} item={item} plans={plans} busy={busy} act={act} move={move} open={open} onNewTab={onNewTab} onClose={close} setProblem={setProblem} />
        ) : (
          ctx && shown.setup && <SetupPanel proj={proj} data={ctx.data} tab={tab} busy={busy} act={act} open={open} onNewTab={onNewTab} onClose={close} />
        )}
      </div>
    </div>
  );
}

function Priority({ w }: { w: WorkItem }) {
  if (!w.priority || w.priority === 'normal') return null;
  return <span className={`wk-prio ${w.priority}`}>{w.priority === 'high' ? '↑ High' : '↓ Low'}</span>;
}

function PlanChip({ p, open }: { p: WorkPlan | undefined; open: (w: WorkWant) => void }) {
  if (!p) return null;
  return (
    <button className="wk-plan" onClick={() => open({ plan: p.id })} title="Show the plan">
      {p.title}
    </button>
  );
}

function Card({ title, note, count, children, className }: { title: string; note?: ReactNode; count?: number; children: ReactNode; className?: string }) {
  return (
    <section className={`wk-card ${className ?? ''}`} aria-label={title}>
      <h3>
        {title}
        {count !== undefined && <span className="num">{count}</span>}
        {note && <span className="note">{note}</span>}
      </h3>
      {children}
    </section>
  );
}

/** How it is going in one sentence. */
function headline(working: number, review: number, stalled: number, todo: number): string {
  if (working && review) return `${working === 1 ? 'One piece' : `${working} pieces`} of work under way, ${review} waiting for you`;
  if (working) return `${working === 1 ? 'One piece' : `${working} pieces`} of work under way`;
  if (review) return `${review} waiting for you, no agent at work`;
  if (stalled) return `${stalled} started, no agent at work`;
  if (todo) return `No agent at work, ${todo} to do`;
  return 'Everything is done';
}

/** How things are going, without asking anyone. */
function Overview(ctx: Ctx & { onBoard: () => void; onSetup: () => void }) {
  const { proj, data, items, plans, tab, tabs, busy, act, open, onNewTab, current, live, tabOf, planOf, onBoard, onSetup } = ctx;
  // A session may have several; what it is seen doing is shown once, with the one it was at last.
  const doing = items.filter(live).sort((a, b) => b.updated - a.updated);
  const stalled = items.filter((w) => w.status === 'doing' && !live(w));
  const review = items.filter((w) => w.status === 'review');
  const todo = items.filter((w) => w.status === 'todo');
  const found = todo.filter((w) => /— Added by /.test(w.log[0] ?? '') && Date.now() - w.created < 24 * 3600_000);
  const taken = new Set(doing.map((w) => w.tab));
  const other = tabs.filter((t) => t.type === 'claude' && t.busy && !taken.has(t.id));
  /** The item a session had last that waits to be looked at: what it is most likely back at, though nothing says so. */
  const lastOf = (t: TabView) => review.filter((w) => w.tab === t.id).sort((a, b) => b.updated - a.updated)[0];
  const troubles = [...doing, ...stalled].reduce((n, w) => n + (w.progress?.problems.length ?? 0), 0);
  const lines = plans.filter((p) => p.status === 'active' && items.some((w) => w.plan === p.id));
  const loose = items.filter((w) => !planOf(w.plan));
  const story = useMemo(
    () =>
      items
        .flatMap((w) => [...w.log.map((l) => ({ w, ...logLine(l) })), { w, at: w.created, text: 'Added to the queue.' }])
        .filter((l): l is typeof l & { at: number } => !!l.at)
        .sort((a, b) => b.at - a.at)
        // An item made with a line saying by whom needs no second line saying it was made.
        .filter((l, i, all) => l.text !== 'Added to the queue.' || !all.some((x) => x !== l && x.w === l.w && Math.abs(x.at - l.at) < 61_000))
        .slice(0, 8),
    [items],
  );

  if (!items.length && !plans.length)
    return (
      <div className="wk-page wk-empty">
        <h2>Nothing planned yet</h2>
        <p>Write the first thing to do in the box above, or start from what the project already holds. Each item is a small text file in the project that you can commit and any agent can read.</p>
        <Scan proj={proj} tab={tab} busy={busy} act={act} open={open} onNewTab={onNewTab} />
        {other.map((t) => (
          <Live key={t.id} ctx={ctx} t={t} />
        ))}
      </div>
    );

  return (
    <div className="wk-page">
      <section className="wk-hero" aria-label="In all">
        <h2>{headline(doing.length + other.length, review.length, stalled.length, todo.length)}</h2>
        {troubles > 0 && (
          <p className="wk-trouble">
            <span aria-hidden="true">⚠</span> {plural(troubles, 'open problem')} written down by the agents
          </p>
        )}
        {items.length > 0 && <FlowBar items={items} onPick={onBoard} />}
      </section>

      {doing.map((w, i) => (
        <Live key={w.file} ctx={ctx} t={tabOf(w)!} w={w} again={doing.slice(0, i).some((x) => x.tab === w.tab)} />
      ))}
      {other.map((t) => (
        <Live key={t.id} ctx={ctx} t={t} last={lastOf(t)} />
      ))}

      <div className="wk-cols">
        <div>
          {review.length > 0 && (
            <Card title="Waiting for you" count={review.length}>
              <ul className="wk-list">
                {review.map((w) => {
                  const ev = evidenceOf(w);
                  const steps = w.progress?.steps ?? [];
                  const left = steps.filter((s) => !s.done).length;
                  return (
                    <li key={w.file} className={w.id === current ? 'current' : ''}>
                      <Dial parts={stepParts(w)} size={36} label={steps.length ? `${steps.length - left} of ${steps.length} steps done` : 'No steps written down'} />
                      <div>
                        <button className="wk-open" onClick={() => open({ item: w.id })}>
                          <span className="wk-id">{w.id}</span> {w.title}
                        </button>
                        <span className="muted">{[steps.length ? (left ? `${plural(left, 'step')} not done` : 'every step done') : '', ev?.text, ago(w.updated)].filter(Boolean).join(' · ')}</span>
                        <Problems list={w.progress?.problems} />
                      </div>
                      <button className="primary small" title="See what it changed, then accept it or send it back" onClick={() => open({ item: w.id })}>
                        Review
                      </button>
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}

          {stalled.length > 0 && (
            <Card title="Started, nobody on it now" count={stalled.length}>
              <ul className="wk-list">
                {stalled.map((w) => {
                  const its = tabOf(w);
                  const steps = w.progress?.steps ?? [];
                  const now = steps.find((s) => !s.done);
                  return (
                    <li key={w.file} className={w.id === current ? 'current' : ''}>
                      <Dial parts={stepParts(w)} size={36} label={steps.length ? `${steps.filter((s) => s.done).length} of ${steps.length} steps done` : 'No steps written down'} />
                      <div>
                        <button className="wk-open" onClick={() => open({ item: w.id })}>
                          <span className="wk-id">{w.id}</span> {w.title}
                        </button>
                        <span className="muted">{[now ? `At: ${now.text}` : '', `changed ${ago(w.updated)}`].filter(Boolean).join(' · ')}</span>
                        <Problems list={w.progress?.problems} />
                      </div>
                      {its ? (
                        <button className="ghost bordered small" onClick={() => hub.showTab(its.id)} title={`Show the session ${its.title}`}>
                          Its session
                        </button>
                      ) : (
                        <span className="muted">{w.tab ? 'session closed' : 'no session'}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}

          <Card title="Lines of work" note={<Legend />}>
            <div className="wk-map">
              {lines.map((p) => (
                <Line key={p.id} ctx={ctx} title={p.title} items={items.filter((w) => w.plan === p.id)} onTitle={() => open({ plan: p.id })} />
              ))}
              {loose.length > 0 && <Line ctx={ctx} title={lines.length ? 'In no plan' : 'The queue'} items={loose} onTitle={onBoard} />}
              {!lines.length && !loose.length && <p className="muted">No active plan has items yet.</p>}
            </div>
          </Card>

          <Growth items={items} />
        </div>

        <div>
          <Card title="Next" count={todo.length}>
            {todo.length > 0 ? (
              <ol className="wk-next">
                {todo.slice(0, 5).map((w) => (
                  <li key={w.file} className={w.id === current ? 'current' : ''}>
                    <button className="wk-open" onClick={() => open({ item: w.id })}>
                      <span className="wk-id">{w.id}</span> {w.title}
                    </button>
                    <span className="wk-row">
                      <Priority w={w} />
                      <PlanChip p={planOf(w.plan)} open={open} />
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="muted">The queue is empty.</p>
            )}
            {todo.length > 5 && (
              <button className="link" onClick={onBoard}>
                {todo.length - 5} more on the board
              </button>
            )}
            {todo.length > 0 && <Runner tab={tab} tabs={tabs} data={data} filter={{}} words="" busy={busy} act={act} open={open} onNewTab={onNewTab} />}
          </Card>

          <Card title="Tests">
            <Tests proj={proj} data={data} busy={busy} act={act} onSetup={onSetup} />
          </Card>

          {found.length > 0 && (
            <Card title="Found along the way" count={found.length}>
              <ul className="wk-next plain">
                {found.map((w) => (
                  <li key={w.file} className={w.id === current ? 'current' : ''}>
                    <button className="wk-open" onClick={() => open({ item: w.id })}>
                      <span className="wk-id">{w.id}</span> {w.title}
                    </button>
                    <span className="muted">
                      {logLine(w.log[0]).text.replace(/\.$/, '')}, {ago(w.created)}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          <Card title="What happened">
            <ol className="wk-story">
              {story.map((l, i) => (
                <li key={i}>
                  <time title={new Date(l.at).toLocaleString()}>{ago(l.at)}</time>
                  <span>
                    <button className="wk-id" onClick={() => open({ item: l.w.id })} title={l.w.title}>
                      {l.w.id}
                    </button>{' '}
                    {l.text}
                  </span>
                </li>
              ))}
            </ol>
          </Card>
        </div>
      </div>
    </div>
  );
}

function Legend() {
  return (
    <span className="wk-legend">
      {(['done', 'review', 'doing', 'todo'] as WorkStatus[]).map((s) => (
        <span key={s}>
          <StatusMark s={s} size={11} /> {statusLabel(s)}
        </span>
      ))}
    </span>
  );
}

function Growth({ items }: { items: WorkItem[] }) {
  // Nothing is drawn before there are three days to show; then there is no card either.
  const first = Math.min(...items.map((w) => w.created));
  if (!items.length || new Date().setHours(0, 0, 0, 0) - new Date(first).setHours(0, 0, 0, 0) < 1.9 * 86_400_000) return null;
  return (
    <Card title="Added and finished">
      <BurnUp items={items} />
    </Card>
  );
}

/** One plan, or what is in none, as a line of stations with a word on where it is. */
function Line({ ctx, title, items, onTitle }: { ctx: Ctx; title: string; items: WorkItem[]; onTitle: () => void }) {
  const done = items.filter((w) => w.status === 'done').length;
  const at = items.find(ctx.live) ?? items.find((w) => w.status === 'doing') ?? items.find((w) => w.status === 'review') ?? items.find((w) => w.status === 'todo');
  return (
    <div className="wk-map-row">
      <div className="wk-map-head">
        <button className="wk-open" onClick={onTitle}>
          {title}
        </button>
        <span className="num">
          {done}/{items.length}
        </span>
      </div>
      <PlanLine items={items} live={ctx.live} current={ctx.current} onPick={(w) => ctx.open({ item: w.id })} onMore={onTitle} />
      <div className="wk-map-at">
        {at ? (
          <>
            <span>{at.status === 'todo' ? 'Next' : statusLabel(at.status)}</span> {at.title}
          </>
        ) : (
          <span>Every item is done</span>
        )}
      </div>
    </div>
  );
}

/** An agent at work: on an item with its steps, or on something that is no item. */
function Live({ ctx, t, w, last, again }: { ctx: Ctx; t: TabView; w?: WorkItem; last?: WorkItem; again?: boolean }) {
  const { data, busy, act, open, planOf } = ctx;
  const a = w ? w.activity : data.seen?.[t.id];
  const steps = w?.progress?.steps ?? [];
  const done = steps.filter((s) => s.done).length;
  const now = steps.find((s) => !s.done);
  const ev = w && evidenceOf(w);
  return (
    <section className="wk-live" aria-label={w ? `Being done: ${w.title}` : `At work: ${t.title}`}>
      <div className="wk-live-dial">
        <Dial parts={w ? stepParts(w) : []} size={128} live label={steps.length ? `${done} of ${steps.length} steps done` : 'At work, no steps written down'}>
          {steps.length ? (
            <>
              <b>{done}</b>
              <small>of {steps.length} steps</small>
            </>
          ) : (
            <small>at work</small>
          )}
        </Dial>
      </div>
      <div className="wk-live-main">
        <div className="wk-row wk-live-who">
          <button className="link" onClick={() => hub.showTab(t.id)} title="Show the session">
            {hub.agentName(t)}
            {w ? ` · ${t.title}` : ''}
          </button>
          <PlanChip p={planOf(w ? w.plan : t.plan)} open={open} />
          {ev && ev.text !== 'no commits yet' && <span className="muted">{ev.text}</span>}
          <span className="grow" />
          {!again && <AskNow tab={t} asked={w?.asked} busy={busy} act={act} />}
        </div>
        <h2>
          <button className="wk-open" onClick={() => (w ? open({ item: w.id }) : hub.showTab(t.id))}>
            {w && <span className="wk-id">{w.id}</span>} {w ? w.title : t.title}
          </button>
        </h2>
        {w ? (
          <p>{w.progress?.standing || (now ? `Now: ${now.text}` : steps.length ? 'Every step is done.' : 'It has not written down its steps yet.')}</p>
        ) : last ? (
          <p className="muted">
            On no item now. It last had{' '}
            <button className="link" onClick={() => open({ item: last.id })}>
              {last.id} {last.title}
            </button>
          </p>
        ) : (
          <p className="muted" title="A question that is only answered needs no item. Once the session changes a file of the project, what was asked of it becomes an item.">
            No item yet: it has changed nothing so far.
          </p>
        )}
        <Problems list={w?.progress?.problems} />
        {!again && <Pace w={w} a={a} />}
      </div>
      {w && steps.length > 0 && <StepList w={w} few />}
      {!again && (
        <div className="wk-live-seen">
          {a ? (
            <>
              <Vitals a={a} going />
              {!(a.over && !a.reporting) && <Console a={a} going cwd={t.tree ?? t.cwd} />}
            </>
          ) : (
            <div className="muted wk-vitals-new">This turn has just started.</div>
          )}
        </div>
      )}
    </section>
  );
}

type Group = 'status' | 'plan' | 'tag';
interface Column {
  id: string;
  name: string;
  hint?: string;
  items: WorkItem[];
  status?: WorkStatus;
  /** What sending from this column alone means. */
  only?: WorkFilter;
  /** What dropping a card here changes; a column without it takes none. */
  takes?: { status?: WorkStatus; plan?: string | null };
}
const FEW_DONE = 8;

/** Every item as a card. A card dropped in another column gets that status or plan; in To do, also that place. */
function Board(ctx: Ctx) {
  const { items, plans, data, tab, tabs, busy, act, open, onNewTab, planOf } = ctx;
  const [group, setGroup] = useState<Group>(() => {
    const g = localStorage.getItem('lightshell.workGroup');
    return g === 'tag' || g === 'plan' ? g : 'status';
  });
  const [tag, setTag] = useState('');
  const [prio, setPrio] = useState<WorkPriority | ''>('');
  /** A column the sending is narrowed to, on top of what is shown. */
  const [scope, setScope] = useState<WorkFilter>({});
  const [allDone, setAllDone] = useState(false);
  const [drag, setDrag] = useState<WorkItem | null>(null);
  const [drop, setDrop] = useState<{ column: string; at: number } | null>(null);
  const tags = useMemo(() => [...new Set(items.flatMap((w) => w.tags))].sort(), [items]);
  const hasPrio = items.some((w) => w.priority && w.status !== 'done');
  // A tag that no item has any more narrows nothing.
  const onlyTag = tags.includes(tag) ? tag : '';

  const seen = items.filter((w) => fits(w, { tag: onlyTag || undefined, priority: prio || undefined }));
  const done = seen.filter((w) => w.status === 'done').sort((a, b) => (finishedAt(b) ?? 0) - (finishedAt(a) ?? 0));
  const inOrder = [...(['doing', 'review', 'todo'] as WorkStatus[]).flatMap((s) => seen.filter((w) => w.status === s)), ...(allDone ? done : [])];
  const columns: Column[] =
    group === 'status'
      ? STATUSES.map((s) => ({ id: s.id, name: s.label, hint: s.hint, status: s.id, takes: { status: s.id }, items: s.id === 'done' ? done : seen.filter((w) => w.status === s.id) }))
      : group === 'plan'
        ? [
            ...plans.filter((p) => p.status !== 'done' || inOrder.some((w) => w.plan === p.id)).map((p) => ({ id: p.id, name: p.title, takes: { plan: p.id }, only: { plan: p.id }, items: inOrder.filter((w) => w.plan === p.id) })),
            { id: '', name: 'No plan', takes: { plan: null }, items: inOrder.filter((w) => !planOf(w.plan)) },
          ]
        : [...tags.filter((t) => !onlyTag || t === onlyTag).map((t) => ({ id: `#${t}`, name: `#${t}`, only: { tag: t }, items: inOrder.filter((w) => w.tags.includes(t)) })), { id: '', name: 'No tag', items: inOrder.filter((w) => !w.tags.length) }].filter((c) => c.items.length);
  const filter: WorkFilter = { tag: scope.tag ?? (onlyTag || undefined), plan: scope.plan, priority: prio || undefined };
  const words = [scope.plan ? planOf(scope.plan)?.title : '', filter.tag ? `#${filter.tag}` : '', filter.priority ? `${filter.priority} priority` : ''].filter(Boolean).join(', ');

  /** Between which cards of a column the pointer is. */
  const placeOf = (e: DragEvent<HTMLElement>): number => {
    const cards = [...e.currentTarget.querySelectorAll<HTMLElement>('.wk-item')];
    const at = cards.findIndex((c) => {
      const r = c.getBoundingClientRect();
      return e.clientY < r.top + r.height / 2;
    });
    return at < 0 ? cards.length : at;
  };
  const dropped = (c: Column, at: number) => {
    const w = drag;
    setDrag(null);
    setDrop(null);
    if (!w || !c.takes) return;
    const patch: { status?: WorkStatus; plan?: string | null; rank?: number; note?: string } = {};
    if (c.takes.status && c.takes.status !== w.status) {
      patch.status = c.takes.status;
      patch.note = `Marked ${statusLabel(c.takes.status).toLowerCase()} by hand.`;
    }
    if (c.takes.plan !== undefined && c.takes.plan !== (planOf(w.plan)?.id ?? null)) patch.plan = c.takes.plan;
    if (c.takes.status === 'todo') {
      // Its place is among those of its own priority: the queue goes by priority first.
      const same = (x: WorkItem | undefined) => !!x && x.id !== w.id && (x.priority ?? 'normal') === (w.priority ?? 'normal');
      const above = c.items.slice(0, at).filter(same).pop();
      const below = c.items.slice(at).find(same);
      const rank = above && below ? (above.rank + below.rank) / 2 : above ? above.rank + 1 : below ? below.rank - 1 : w.rank;
      const was = c.items.findIndex((x) => x.id === w.id);
      if (was < 0 || (at !== was && at !== was + 1)) patch.rank = rank;
    }
    if (Object.keys(patch).length) void act('move', { q: 'update', item: w.id, ...patch });
  };

  return (
    <div className="wk-board">
      <div className="wk-tools">
        <div className="wk-views small" role="group" aria-label="Columns by">
          {(['status', 'plan', 'tag'] as Group[]).map((g) => (
            <button
              key={g}
              aria-pressed={group === g}
              onClick={() => {
                setGroup(g);
                setScope({});
                localStorage.setItem('lightshell.workGroup', g);
              }}
            >
              By {g}
            </button>
          ))}
        </div>
        {(tags.length > 0 || hasPrio) && (
          <div className="wk-chips" role="group" aria-label="Show only one tag or priority">
            {hasPrio &&
              (['high', 'low'] as const).map((p) => (
                <button key={p} aria-pressed={prio === p} title={`Only items of ${p} priority`} onClick={() => setPrio(prio === p ? '' : p)}>
                  {p === 'high' ? '↑ High' : '↓ Low'}
                </button>
              ))}
            {tags.map((t) => (
              <button key={t} aria-pressed={onlyTag === t} onClick={() => setTag(onlyTag === t ? '' : t)}>
                #{t}
              </button>
            ))}
          </div>
        )}
        {group !== 'status' && done.length > 0 && (
          <button className="link" onClick={() => setAllDone(!allDone)}>
            {allDone ? 'Hide' : 'Show'} the {done.length} done
          </button>
        )}
      </div>
      <div className={`wk-columns${drag ? ' dragging' : ''}`}>
        {columns.map((c) => {
          const more = c.status === 'done' && !allDone ? Math.max(0, c.items.length - FEW_DONE) : 0;
          const cards = more ? c.items.slice(0, FEW_DONE) : c.items;
          const here = drop?.column === c.id && drag && c.takes ? drop.at : -1;
          const scoped = !!c.only && scope.tag === c.only.tag && scope.plan === c.only.plan;
          return (
            <section
              key={c.id}
              className={`wk-column${here >= 0 ? ' over' : ''}${drag && !c.takes ? ' shut' : ''}`}
              aria-label={c.name}
              onDragOver={(e) => {
                if (!drag || !c.takes) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const at = placeOf(e);
                if (drop?.column !== c.id || drop.at !== at) setDrop({ column: c.id, at });
              }}
              onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDrop(null)}
              onDrop={(e) => {
                if (!drag || !c.takes) return;
                e.preventDefault();
                dropped(c, placeOf(e));
              }}
            >
              <h3 title={c.hint}>
                {c.status && <StatusMark s={c.status} />}
                {group === 'plan' && c.id ? (
                  <button className="wk-open" onClick={() => open({ plan: c.id })}>
                    {c.name}
                  </button>
                ) : (
                  <span>{c.name}</span>
                )}
                <span className="num">{c.items.length}</span>
                {c.only && c.items.some((w) => w.status === 'todo') && (
                  <button className="link" aria-pressed={scoped} title="Send next and Run all then mean the items of this column only" onClick={() => setScope(scoped ? {} : c.only!)}>
                    {scoped ? 'sending from here ✕' : 'send from here'}
                  </button>
                )}
              </h3>
              <div className="wk-cards">
                {cards.map((w, i) => (
                  <ItemCard
                    key={w.file}
                    ctx={ctx}
                    w={w}
                    group={group}
                    line={c.status === 'todo' && here === i}
                    held={drag?.id === w.id}
                    onDrag={(e) => {
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', `${w.id} ${w.title}`);
                      // Changing the page in the same moment would end the drag in some browsers.
                      window.setTimeout(() => setDrag(w));
                    }}
                    onEnd={() => {
                      setDrag(null);
                      setDrop(null);
                    }}
                  />
                ))}
                {c.status === 'todo' && here >= cards.length && <div className="wk-drop-line" />}
                {!cards.length && <p className="wk-none">{c.status === 'doing' ? 'Nothing under way' : c.status === 'review' ? 'Nothing to look at' : c.status === 'done' ? 'Nothing finished yet' : 'Nothing to do'}</p>}
                {(more > 0 || (c.status === 'done' && allDone && c.items.length > FEW_DONE)) && (
                  <button className="link" onClick={() => setAllDone(!allDone)}>
                    {more ? `Show ${more} more` : 'Show fewer'}
                  </button>
                )}
              </div>
            </section>
          );
        })}
      </div>
      {items.length > 0 && (
        <div className="wk-dock">
          <Runner tab={tab} tabs={tabs} data={data} filter={filter} words={words} clear={scope.tag || scope.plan ? () => setScope({}) : undefined} busy={busy} act={act} open={open} onNewTab={onNewTab} />
        </div>
      )}
    </div>
  );
}

function ItemCard({ ctx, w, group, line, held, onDrag, onEnd }: { ctx: Ctx; w: WorkItem; group: Group; line: boolean; held: boolean; onDrag: (e: DragEvent) => void; onEnd: () => void }) {
  const { current, live, tabOf, planOf, open } = ctx;
  const ev = evidenceOf(w);
  const parts = stepParts(w);
  const now = parts.find((p) => p.s === 'doing');
  const its = tabOf(w);
  const problems = w.progress?.problems ?? [];
  return (
    <>
      {line && <div className="wk-drop-line" />}
      <div
        className={`wk-item s-${w.status}${live(w) ? ' live' : ''}${w.id === current ? ' current' : ''}${held ? ' held' : ''}`}
        role="button"
        tabIndex={0}
        aria-current={w.id === current || undefined}
        draggable
        onDragStart={onDrag}
        onDragEnd={onEnd}
        onClick={() => open({ item: w.id })}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          open({ item: w.id });
        }}
      >
        <div className="wk-item-title">
          {group !== 'status' && <StatusMark s={w.status} live={live(w)} />}
          <span className="wk-id">{w.id}</span>
          <span>{w.title}</span>
        </div>
        {now && live(w) && <div className="wk-item-now">{now.text}</div>}
        {w.status !== 'done' && parts.length > 0 && <Segments parts={parts} />}
        {(ev?.odd || problems.length > 0) && w.status !== 'todo' && (
          <div className="wk-item-odd" title={ev?.odd ?? problems.join('\n')}>
            <span aria-hidden="true">⚠</span> {ev?.odd ?? problems[0]}
          </div>
        )}
        <div className="wk-item-foot">
          <Priority w={w} />
          {group !== 'plan' && planOf(w.plan) && <span className="wk-plan">{planOf(w.plan)!.title}</span>}
          {group !== 'tag' && w.tags.map((t) => <span key={t}>#{t}</span>)}
          <span>{live(w) && its ? hub.agentName(its) : ago(finishedAt(w) ?? w.updated)}</span>
        </div>
      </div>
    </>
  );
}

/** The plans side by side. */
function Plans(ctx: Ctx) {
  const { items, plans, tabs, busy, act, open } = ctx;
  const [title, setTitle] = useState('');
  const order = { active: 0, paused: 1, done: 2 };
  return (
    <div className="wk-page">
      {!plans.length && (
        <p className="wk-lead">A plan is one line of work in the project, such as “Portability” or “Faster start-up”: a document saying what is wanted, and the items that get it there. A session can be started on a plan at any time and carries on from what it says.</p>
      )}
      <div className="wk-plans">
        {[...plans]
          .sort((a, b) => order[a.status] - order[b.status])
          .map((p) => {
            const mine = items.filter((w) => w.plan === p.id);
            const done = mine.filter((w) => w.status === 'done').length;
            const at = mine.find((w) => w.status === 'doing') ?? mine.find((w) => w.status === 'review') ?? mine.find((w) => w.status === 'todo');
            const busyNow = mine.some(ctx.live) || tabs.some((t) => t.plan === p.id && t.busy);
            return (
              <button key={p.id} className={`wk-plan-card ${p.status}`} onClick={() => open({ plan: p.id })}>
                <Dial parts={partsOf(mine)} size={76} live={busyNow} label={`${done} of ${mine.length} items done`}>
                  <b>{mine.length ? `${Math.round((done / mine.length) * 100)}%` : '–'}</b>
                </Dial>
                <span className="wk-plan-words">
                  <strong>{p.title}</strong>
                  <span className="muted">
                    {p.status === 'paused' ? 'Paused · ' : p.status === 'done' ? 'Done · ' : ''}
                    {mine.length ? `${done} of ${plural(mine.length, 'item')} done` : 'No items yet'}
                  </span>
                  {at && (
                    <span className="wk-plan-at">
                      <StatusMark s={at.status} live={ctx.live(at)} /> {at.title}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        <form
          className="wk-plan-new"
          onSubmit={(e) => {
            e.preventDefault();
            if (!title.trim()) return;
            void act('plan', { q: 'planAdd', title }).then((r) => {
              if (!r.ok || !r.plan) return;
              setTitle('');
              open({ plan: r.plan.id });
            });
          }}
        >
          <label htmlFor="wk-new-plan">New plan</label>
          <div className="wk-row">
            <input id="wk-new-plan" className="wk-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="What it is for" disabled={busy === 'plan'} />
            <button className="ghost bordered small" disabled={!!busy || !title.trim()}>
              Create
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** One plan: how far it is, the document, and its items. */
function PlanPage(ctx: Ctx & { plan: WorkPlan; setProblem: (p: string | null) => void; onBack: () => void }) {
  const { proj, plan, tab, tabs, busy, act, open, onNewTab, current, live, setProblem, onBack } = ctx;
  const items = ctx.items.filter((w) => w.plan === plan.id);
  const [showDone, setShowDone] = useState(false);
  const { pick, agent, name } = useAgent();
  const start = useStart(proj, onNewTab, setProblem);
  const sessions = tabs.filter((t) => t.type === 'claude' && t.plan === plan.id);
  const done = items.filter((w) => w.status === 'done');
  return (
    <div className="wk-page">
      <button className="link wk-back" onClick={onBack}>
        ← All plans
      </button>
      <section className="wk-plan-head" aria-label="The plan">
        <Dial parts={partsOf(items)} size={112} live={items.some(live)} label={`${done.length} of ${items.length} items done`}>
          <b>{items.length ? `${Math.round((done.length / items.length) * 100)}%` : '–'}</b>
          <small>{items.length ? `${done.length} of ${items.length}` : 'no items'}</small>
        </Dial>
        <div>
          <TitleField value={plan.title} onSave={(title) => void act('plan', { q: 'planUpdate', plan: plan.id, title })} />
          <div className="wk-row">
            <div className="wk-views small" role="group" aria-label="Status">
              {(['active', 'paused', 'done'] as WorkPlan['status'][]).map((s) => (
                <button key={s} aria-pressed={plan.status === s} disabled={!!busy} onClick={() => plan.status !== s && void act('plan', { q: 'planUpdate', plan: plan.id, status: s })}>
                  {s === 'active' ? 'Active' : s === 'paused' ? 'Paused' : 'Done'}
                </button>
              ))}
            </div>
            <span className="muted">changed {ago(plan.updated)}</span>
            {plan.issue && (
              <button className="link" onClick={() => hub.openIssues({ issue: plan.issue })}>
                issue #{plan.issue}
              </button>
            )}
          </div>
          {items.length > 0 && <PlanLine items={items} live={live} current={current} onPick={(w) => open({ item: w.id })} onMore={() => setShowDone(true)} />}
        </div>
      </section>
      <div className="wk-cols plan">
        <div>
          <Card title="The plan">
            <Doc text={plan.body} none="Nothing written yet: what is wanted, how it is to be got, what was decided." write="Write the plan" rows={16} hint="What is wanted, how it is to be got, what was decided. Markdown." busy={!!busy} onSave={(body) => act('plan', { q: 'planUpdate', plan: plan.id, body })} />
          </Card>
          <div className="wk-row wk-panel-foot">
            <code>{plan.file}</code>
            <span className="grow" />
            <button
              className="ghost small danger-text"
              disabled={!!busy}
              onClick={() => {
                if (!confirm(`Delete the plan “${plan.title}”? Its document is removed; its ${plural(items.length, 'item')} stay in the queue, in no plan.`)) return;
                void act('plan', { q: 'planRemove', plan: plan.id }).then((r) => r.ok && onBack());
              }}
            >
              Delete the plan
            </button>
          </div>
        </div>
        <div>
          <Card title="Work on it">
            <div className="wk-row">
              <button className="primary small" disabled={!!busy || !agent} title={`Opens a session of ${name} that is told what the plan is, what is done and what comes next`} onClick={() => void start({ plan }, agent, { cwd: tab.cwd })}>
                Start a session
              </button>
              <span className="muted">of</span>
              {pick}
            </div>
            <span className="muted">It carries on from what the files say, so a session can be closed at any time.</span>
            {sessions.length > 0 && (
              <ul className="wk-sessions">
                {sessions.map((t) => (
                  <li key={t.id}>
                    <button className="link" onClick={() => hub.showTab(t.id)}>
                      {hub.agentName(t)} · {t.title}
                    </button>
                    <span className="muted">{t.busy ? 'working now' : 'idle'}</span>
                  </li>
                ))}
              </ul>
            )}
            {tabs.some((t) => t.type === 'claude' && t.plan !== plan.id) && (
              <details>
                <summary>Put an open session on it</summary>
                <OpenSession tabs={tabs.filter((t) => t.plan !== plan.id)} label="" doing="Put on this plan" busy={!!busy} onPick={(t) => void act('attach', { q: 'attach', tab: t, plan: plan.id })} />
              </details>
            )}
          </Card>
          <Card title="Its items" count={items.length}>
            {!items.length && <p className="muted">None yet. Add the first in the box at the top.</p>}
            {(['doing', 'review', 'todo', 'done'] as WorkStatus[]).map((s) => {
              const its = items.filter((w) => w.status === s);
              if (!its.length) return null;
              const hidden = s === 'done' && !showDone;
              return (
                <div key={s} className="wk-of">
                  <h4>
                    <StatusMark s={s} size={12} /> {statusLabel(s)} <span className="num">{its.length}</span>
                    {s === 'done' && (
                      <button className="link" onClick={() => setShowDone(!showDone)}>
                        {showDone ? 'hide' : 'show'}
                      </button>
                    )}
                  </h4>
                  {!hidden && (
                    <ul>
                      {its.map((w) => (
                        <li key={w.file} className={w.id === current ? 'current' : ''}>
                          <button className="wk-open" onClick={() => open({ item: w.id })}>
                            <span className="wk-id">{w.id}</span> {w.title}
                          </button>
                          {s !== 'done' && <Segments parts={stepParts(w)} />}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </Card>
        </div>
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
      <PlanChip p={plan} open={(w) => hub.openWork(w)} />
      {mine.map((w) => {
        const parts = stepParts(w);
        const now = parts.find((p) => p.s === 'doing');
        const problems = w.progress?.problems ?? [];
        return (
          <button key={w.file} className="strip-item" onClick={() => hub.openWork({ item: w.id })} title="Show this item in the Work tab">
            <StatusMark s={w.status} live={w.status === 'doing' && tab.busy} /> <span className="strip-title">{w.title}</span>
            <Segments parts={parts} />
            {now && <span className="muted strip-now">{now.text}</span>}
            {!parts.length && w.activity && !w.activity.over && <span className="muted strip-now">{plural(w.activity.tools, 'tool call')} this turn</span>}
            {w.status === 'review' && <span className="muted">to review</span>}
            {problems.length > 0 && (
              <span className="badge warn" title={problems.join('\n')}>
                ⚠ {problems.length}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
