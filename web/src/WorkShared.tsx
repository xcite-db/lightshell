// What the views and panels of the Tasks tab share: reading the work, words for it, and the
// controls that hand it to agents.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ProjectView, TabType, WorkActivity, WorkFilter, WorkItem, WorkPlan, WorkPriority, WorkScan, WorkTest } from '../../server/src/protocol.ts';
import { ago } from './Changes.tsx';
import { conn, useConn, type WorkAnswer } from './conn.ts';
import { hub, type NewTabOptions, type WorkWant } from './hub.ts';
import { clock, useNow } from './WorkViz.tsx';

export type TabView = ProjectView['tabs'][number];
export type Ask = Parameters<typeof conn.work>[1];
export type Act = (what: string, ask: Ask) => Promise<WorkAnswer>;
export type OnNewTab = (kind: TabType, cwd?: string, options?: NewTabOptions) => void;

/** The words of a title as they can stand in a branch name. */
export const branchWords = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');

/** A branch name for the work on an item: work-12-fix-the-login-page. */
export function workBranch(w: WorkItem): string {
  const words = branchWords(w.title);
  return `work-${w.id}${words ? `-${words}` : ''}`;
}

/** A title typed with #tags in it, taken apart: "Fix login #auth #ui". */
export function typed(text: string): { title: string; tags: string[]; priority?: WorkPriority } {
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
export const fits = (w: WorkItem, f: WorkFilter): boolean => (!f.tag || w.tags.includes(f.tag)) && (!f.plan || w.plan === f.plan) && (!f.priority || (w.priority ?? 'normal') === f.priority);

/** What git shows of the work, in a few words; and whether that disagrees with the status. */
export function evidenceOf(w: WorkItem): { text: string; odd?: string } | undefined {
  const e = w.evidence;
  if (!e) return undefined;
  if (e.gone) return { text: `the branch ${w.branch} is gone`, odd: w.status === 'doing' ? 'It is marked as being done, but its branch is no longer there.' : undefined };
  const text = !e.commits ? 'no commits yet' : `${e.commits} commit${e.commits === 1 ? '' : 's'}${e.merged ? ', in the default branch' : ', not merged yet'}`;
  if (w.status === 'done' && !e.commits) return { text, odd: 'It is marked done, but nothing was committed for it.' };
  if (w.status === 'done' && !e.merged) return { text, odd: 'It is marked done, but its commits are not in the default branch yet.' };
  if (w.status === 'doing' && e.merged) return { text, odd: 'Its commits are already in the default branch.' };
  return { text };
}

export function Card({ title, note, count, children, className }: { title: string; note?: ReactNode; count?: number; children: ReactNode; className?: string }) {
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

export const span = (since: number): string => ago(since).replace(' ago', '');

/** What tells whether work is moving or stuck: how long on the step, how long with a problem, what is run again and again. */
export function Pace({ w, a }: { w?: WorkItem; a: WorkActivity | undefined }) {
  const live = a && !a.over;
  const facts: { text: string; warn?: boolean }[] = [];
  const step = w?.progress?.steps.find((x) => !x.done);
  // What began a moment ago says nothing yet.
  const lasts = (t: number | undefined): t is number => !!t && Date.now() - t > 90_000;
  if (lasts(w?.stepSince) && step) facts.push({ text: `on this step for ${span(w!.stepSince!)}`, warn: Date.now() - w!.stepSince! > 20 * 60_000 });
  if (lasts(w?.troubleSince)) facts.push({ text: `a problem open for ${span(w!.troubleSince!)}`, warn: Date.now() - w!.troubleSince! > 10 * 60_000 });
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
export function AskNow({ tab, asked, busy, act }: { tab: TabView; asked?: boolean; busy: string | null; act: Act }) {
  if (asked) return <span className="muted">asked; it answers at its next step…</span>;
  return (
    <button className="ghost bordered small" disabled={!!busy} title="Has it record now what it is doing, the steps, and what is holding it up. It reads this at its next step and carries on; it costs one round of the model." onClick={() => void act('ask', { q: 'ask', tab: tab.id })}>
      Ask how it is going
    </button>
  );
}

/** How the tests of one checkout stand, in a few words. */
export function testWords(t: WorkTest): { text: string; kind: 'ok' | 'bad' | 'none' | 'going' } {
  if (t.running) return { text: `running, started ${ago(t.running)}`, kind: 'going' };
  if (!t.last) return { text: 'not run yet', kind: 'none' };
  const when = `${ago(t.last.at)}${t.last.head ? ` at ${t.last.head}` : ''}${t.last.dirty ? ' with uncommitted changes' : ''}`;
  return { text: `${t.last.ok ? 'passed' : 'failed'} ${when}${t.last.stale ? '; the checkout has changed since' : ''}`, kind: t.last.ok ? 'ok' : 'bad' };
}

/** Reads the project's work again when the server says it changed, and now and then for files edited by hand. */
export function useWork(proj: string): WorkAnswer | undefined {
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

const AGENT_KEY = 'lightshell.workAgent';

/** The agents that can be given work, and the one picked. */
export function useAgent(): { pick: ReactNode; agent: string | undefined; name: string; none?: string } {
  const c = useConn();
  const agents = (c.info?.agents ?? []).filter((a) => !a.unavailable);
  // The one used last is most likely the one wanted next.
  const [agent, setAgent] = useState(() => localStorage.getItem(AGENT_KEY) ?? '');
  const chosen = agents.find((a) => a.id === agent) ?? agents[0];
  const pick =
    agents.length > 1 ? (
      <select value={chosen?.id ?? ''} onChange={(e) => (setAgent(e.target.value), localStorage.setItem(AGENT_KEY, e.target.value))} aria-label="Which agent">
        {agents.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}
          </option>
        ))}
      </select>
    ) : (
      <span>{chosen?.name ?? 'an agent'}</span>
    );
  // None can be used: why the first one cannot.
  const none = chosen || !c.info ? undefined : (c.info.agents[0]?.unavailable ?? 'This server has no agent.');
  return { pick, agent: chosen?.id, name: chosen?.name ?? 'an agent', none };
}

/** Hands something to a session that is open already: it knows what it has been doing, so it is told nothing. */
export function OpenSession({ tabs, not, label, doing, hint, busy, onPick }: { tabs: TabView[]; not?: string; label: string; doing: string; hint?: string; busy: boolean; onPick: (tab: string) => void }) {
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
export function RunStrip({ data, tabs, busy, act, open }: { data: WorkAnswer; tabs: TabView[]; busy: string | null; act: Act; open: (w: WorkWant) => void }) {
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
export function Runner({ tab, tabs, data, filter, words, clear, busy, act, open, onNewTab }: { tab: TabView; tabs: TabView[]; data: WorkAnswer; filter: WorkFilter; words: string; clear?: () => void; busy: string | null; act: Act; open: (w: WorkWant) => void; onNewTab: OnNewTab }) {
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

/** For a project that was not built with the queue: looks through it for plans and things to do, and brings in what is picked. */
export function Scan({ proj, tab, busy, act, open, onNewTab }: { proj: string; tab: TabView; busy: string | null; act: Act; open: (w: WorkWant) => void; onNewTab: OnNewTab }) {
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

export function Tests({ proj, data, busy, act, only, onSetup }: { proj: string; data: WorkAnswer; busy: string | null; act: Act; only?: { dir: string; tab: string }; onSetup?: () => void }) {
  const c = useConn();
  const [open, setOpen] = useState<string | null>(null);
  const project = c.projects.find((p) => p.id === proj);
  const root = project?.root ?? '';
  const tests = (data.tests ?? []).filter((t) => (only ? t.dir === only.dir : true));
  const list: WorkTest[] = only && !tests.length ? [{ dir: only.dir, command: data.settings?.test ?? data.testGuess ?? '' }] : tests;
  const can = !!(data.settings?.test ?? data.testGuess);
  const tabIn = (dir: string) => (only ? only.tab : dir === root ? undefined : project?.tabs.find((t) => (t.tree ?? t.cwd) === dir)?.id);
  return (
    <div className="work-tests">
      {!can && (
        <div className="muted">
          No command to run them is known.{' '}
          {onSetup && (
            <button className="link" onClick={onSetup}>
              Set one
            </button>
          )}
        </div>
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
                <button className="ghost bordered small" disabled={!can || !!busy} title={can ? `Runs ${data.settings?.test ?? data.testGuess} in ${t.dir}` : 'Say under Settings which command runs the tests'} onClick={() => void act('test', { q: 'test', tab: tabIn(t.dir) })}>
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

export function Mirror({ proj, data, busy, act }: { proj: string; data: WorkAnswer; busy: string | null; act: Act }) {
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
export function useStart(proj: string, onNewTab: OnNewTab, setProblem: (p: string | null) => void) {
  const inWorktree = useWorktree(proj, setProblem);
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
    inWorktree(where.branch, start);
  };
}

/** Makes a worktree and goes on in it: a checkout of its own for a session, so it does not work in another's files. */
export function useWorktree(proj: string, setProblem: (p: string | null) => void): (name: string, go: (dir: string) => void) => void {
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
  return (name, go) => {
    pending.current = go;
    conn.send({ type: 'worktreeAdd', proj, name });
  };
}

/** The command that runs the project's tests, to see and to change. */
export function TestCommand({ data, act }: { data: WorkAnswer; act: Act }) {
  const [command, setCommand] = useState(data.settings?.test ?? '');
  useEffect(() => setCommand(data.settings?.test ?? ''), [data.settings?.test]);
  return (
    <input
      className="wk-input mono"
      value={command}
      placeholder={data.testGuess ? `${data.testGuess} (found in the project)` : 'How the tests are run, such as: npm test'}
      aria-label="The command that runs the tests"
      spellCheck={false}
      onChange={(e) => setCommand(e.target.value)}
      onBlur={() => command.trim() !== (data.settings?.test ?? '') && void act('settings', { q: 'settings', test: command.trim() || null })}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  );
}

/** What was measured of a turn: how long, how many calls, files changed, failures. */
export function Vitals({ a, going }: { a: WorkActivity; going: boolean }) {
  // A turn has begun and what is known is of the turn before it.
  const fresh = going && !!a.over && !a.reporting;
  const ticking = going && !a.over;
  const now = useNow(ticking);
  if (fresh) return <div className="muted wk-vitals-new">A new turn has just started.</div>;
  return (
    <dl className="wk-vitals">
      <div>
        <dt>{a.over ? 'Last turn' : 'This turn'}</dt>
        <dd>{clock((ticking ? now : a.at) - a.since)}</dd>
      </div>
      <div>
        <dt>Tool calls</dt>
        <dd>{a.tools}</dd>
      </div>
      <div title={a.files.length ? a.files.join('\n') : undefined}>
        <dt>Files changed</dt>
        <dd>{a.files.length}</dd>
      </div>
      <div className={a.failed ? 'bad' : ''}>
        <dt>Calls failed</dt>
        <dd>{a.failed}</dd>
      </div>
    </dl>
  );
}

/** What an agent is at, as seen: what it was asked, what it said last, and its last calls. */
export function Console({ a, going, cwd }: { a: WorkActivity; going: boolean; cwd?: string }) {
  if (a.reporting && !a.tools) return <div className="wk-console muted">Being asked where the work stands…</div>;
  const recent = a.recent?.length ? a.recent : a.last ? [a.last] : [];
  // Paths are told from the folder the agent works in.
  const near = (l: string) => (cwd ? l.replaceAll(`${cwd}/`, '') : l);
  if (!recent.length && !a.said && !a.asked) return null;
  return (
    <div className="wk-console">
      {a.asked && (
        <p>
          <span>Asked</span> {a.asked}
          {a.then ? ` · then: ${a.then}` : ''}
        </p>
      )}
      {a.said && (
        <p>
          <span>Said</span> {a.said}
        </p>
      )}
      {recent.length > 0 && (
        <ol>
          {recent.slice(-4).map((l, i, few) => (
            <li key={`${a.tools}-${i}`} className={going && !a.over && i === few.length - 1 ? 'now' : ''}>
              {near(l)}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
