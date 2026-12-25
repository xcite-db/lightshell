// The parts of a Tasks tab's Overview that make it the project's front page: the box that starts
// something, how the project stands, what waits for the user, the sessions that are idle, and the
// latest commits. The queue's own parts are in Work.tsx.
//
// The order follows what someone comes here for. Above everything stays the same height whatever
// happens (a sentence, the state, the box), so that nothing moves under someone who is typing.

import { useEffect, useState, type ReactNode } from 'react';
import type { GitCommit, TabType, WorkItem } from '../../server/src/protocol.ts';
import { useBackend, useHealth } from './backendData.ts';
import { ago } from './Changes.tsx';
import { conn, useConn, type WorkAnswer } from './conn.ts';
import { hub, type WorkWant } from './hub.ts';
import { TAB_KINDS } from './NewTab.tsx';
import { branchWords, Card, evidenceOf, testWords, typed, useAgent, useWorktree, type Act, type OnNewTab, type TabView } from './WorkShared.tsx';
import { Problems } from './WorkPanel.tsx';
import { Dial, stepParts } from './WorkViz.tsx';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What was typed and not yet used, by project: it is there again after a look at another tab. */
const drafts = new Map<string, string>();

/** One box for what the user wants done: now, by a new session, or later, from the queue. */
export function Composer({ proj, root, tabs, busy, act, onAdded, onNewTab, setProblem }: { proj: string; root: string; tabs: TabView[]; busy: string | null; act: Act; onAdded: (w: WorkItem) => void; onNewTab: OnNewTab; setProblem: (p: string | null) => void }) {
  const c = useConn();
  const { pick, agent, name, none } = useAgent();
  const [text, setText] = useState(drafts.get(proj) ?? '');
  const [apart, setApart] = useState(false);
  const inWorktree = useWorktree(proj, setProblem);
  const st = c.repo.get(proj);
  // Two sessions in one checkout work in each other's files.
  const others = tabs.filter((t) => t.type === 'claude' && t.busy && (t.tree ?? t.cwd) === root);
  const canApart = others.length > 0 && !!st && !st.error && !st.unborn;
  const change = (t: string) => {
    setText(t);
    if (t) drafts.set(proj, t);
    else drafts.delete(proj);
  };
  const said = text.trim();
  const first = said.split('\n')[0].trim();

  const start = () => {
    if (!agent) return;
    setProblem(null);
    const title = first.length > 40 ? `${first.slice(0, 39).trimEnd()}…` : first;
    const go = (cwd?: string) =>
      onNewTab('claude', cwd, {
        agent,
        title: title || undefined,
        then: (key) => {
          change('');
          if (said) conn.send({ type: 'claudeSend', proj, tab: key.slice(key.indexOf('#') + 1), text: said });
        },
      });
    if (canApart && apart) inWorktree(`${branchWords(first) || 'session'}-${Date.now().toString(36).slice(-4)}`, go);
    else go();
  };
  const queue = async () => {
    const { title, tags, priority } = typed(first);
    if (!title) return;
    const r = await act('add', { q: 'add', title, tags: tags.length ? tags : undefined, priority, body: said.split('\n').slice(1).join('\n').trim() || undefined });
    if (!r.ok || !r.item) return;
    change('');
    onAdded(r.item);
  };

  return (
    <form
      className="wk-compose"
      onSubmit={(e) => {
        e.preventDefault();
        start();
      }}
    >
      <textarea
        value={text}
        rows={Math.min(8, Math.max(2, text.split('\n').length))}
        placeholder="What should be done? A new session starts on it now, or it goes to the queue for later."
        aria-label="What should be done"
        onChange={(e) => change(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (said) start();
        }}
      />
      <div className="wk-row">
        {none ? <span className="muted">{none}</span> : <span className="wk-row muted">with {pick}</span>}
        {canApart && (
          <label className="work-done" title={`${others.map((t) => `“${t.title}”`).join(', ')} is changing files in the project's folder now. In a worktree of its own, the new session has its own copy of the files on a branch of its own.`}>
            <input type="checkbox" checked={apart} onChange={(e) => setApart(e.target.checked)} /> in its own worktree, apart from {others.length === 1 ? 'the session at work' : `the ${others.length} at work`}
          </label>
        )}
        <span className="grow" />
        <button type="button" className="ghost bordered small" disabled={!said || busy === 'add'} title="Adds it to the queue, to be done later. In its first line, words that start with # become tags, and !high or !low sets the priority." onClick={() => void queue()}>
          Add to the queue
        </button>
        <button className="primary small" disabled={!agent} title={said ? `Opens a session of ${name} and sends it this now (Enter)` : `Opens a session of ${name} with nothing sent yet`}>
          {said ? 'Start now' : 'Open a session'}
        </button>
      </div>
    </form>
  );
}

/** Ways into a project that has nothing open yet. */
export function OpenFirst({ onNewTab }: { onNewTab: OnNewTab }) {
  const kinds: [TabType, string][] = [
    ['shell', 'Open a shell'],
    ['files', 'Look at the files'],
    ['changes', 'See the git changes'],
  ];
  return (
    <div className="wk-row wk-first">
      <span className="muted">Or by hand:</span>
      {kinds.map(([kind, label]) => (
        <button key={kind} className="ghost bordered small" onClick={() => onNewTab(kind)}>
          <span aria-hidden="true">{TAB_KINDS.find((k) => k.kind === kind)?.glyph}</span> {label}
        </button>
      ))}
    </div>
  );
}

function Tile({ name, value, detail, tone, title, onClick }: { name: string; value: ReactNode; detail?: string; tone?: 'ok' | 'bad' | 'warn'; title: string; onClick: () => void }) {
  return (
    <button className={`wk-tile ${tone ?? ''}`} onClick={onClick} title={title}>
      <span className="muted">{name}</span>
      <b>{value}</b>
      <span className="muted">{detail || '\u00a0'}</span>
    </button>
  );
}

/** How the project stands, each part a way to the tab that deals with it. */
export function Tiles({ proj, root, data, onBoard, onTests }: { proj: string; root: string; data: WorkAnswer; onBoard: () => void; onTests: () => void }) {
  const c = useConn();
  const st = c.repo.get(proj);
  const ci = c.ciOf(proj);
  const github = st?.github;
  useEffect(() => {
    if (!github) return;
    const look = () => void (document.hidden || conn.lookAtRuns(proj));
    look();
    const timer = window.setInterval(look, 60_000);
    return () => clearInterval(timer);
  }, [proj, github]);

  const backend = useBackend(proj, root);
  const health = useHealth(proj, !!backend?.published);
  const n = st?.files.length ?? 0;
  const sync = st ? [st.ahead ? `${st.ahead} to push` : '', st.behind ? `${st.behind} to pull` : ''].filter(Boolean).join(', ') : '';
  const test = data.tests?.find((t) => t.dir === root);
  const words = test && testWords(test);
  const items = data.items ?? [];
  const todo = items.filter((w) => w.status === 'todo').length;
  const done = items.filter((w) => w.status === 'done').length;
  return (
    <section className="wk-tiles" aria-label="How the project stands">
      {st?.noRepo ? (
        <Tile name="Code" value="Not in git" detail="Start a repository" title="Opens the Changes tab, where one can be started" onClick={() => hub.openChanges()} />
      ) : (
        st &&
        !st.error && (
          <Tile
            name={`Code · ${st.branch || st.head || 'no branch'}`}
            value={st.merging ? 'A merge to finish' : n ? `${plural(n, 'file')} to commit` : 'All committed'}
            detail={sync || (st.unborn ? 'no commit yet' : st.remote ? 'in step with the remote' : 'not on a remote')}
            tone={st.merging ? 'warn' : undefined}
            title="Opens the Changes tab"
            onClick={() => hub.openChanges()}
          />
        )
      )}
      {ci && (
        <Tile
          name="Checks on GitHub"
          value={ci.state === 'failing' ? 'Failing' : ci.state === 'running' ? 'Running' : 'Passing'}
          detail={[...new Set(ci.runs.map((r) => r.workflow))].join(', ')}
          tone={ci.state === 'failing' ? 'bad' : ci.state === 'passing' ? 'ok' : undefined}
          title="Shows the run"
          onClick={() => hub.openIssues({ run: ci.runs[0].id })}
        />
      )}
      {test && words && (data.settings?.test ?? data.testGuess) && (
        <Tile
          name="Tests here"
          value={test.running ? 'Running' : !test.last ? 'Not run yet' : test.last.ok ? 'Passed' : 'Failed'}
          detail={test.running ? `started ${ago(test.running)}` : test.last ? `${ago(test.last.at)}${test.last.stale ? ', changed since' : ''}` : ''}
          // A result from before the last changes says nothing of how it is now.
          tone={test.running || !test.last || test.last.stale ? undefined : test.last.ok ? 'ok' : 'bad'}
          title={`${words.text}. Shows the tests below.`}
          onClick={onTests}
        />
      )}
      {backend?.site && (
        <Tile
          name="App"
          value={!backend.published ? 'Not published' : !health ? 'Live' : health.up ? 'Live' : 'Needs a look'}
          detail={!backend.published ? 'Put it on the web' : health && (!health.up || health.errors.length) ? health.note : `published ${ago(backend.published.at)}`}
          tone={!health ? undefined : !health.up ? 'bad' : health.errors.length ? 'warn' : 'ok'}
          title={backend.published ? `${backend.published.url}\nShows what would be published now` : 'Shows what publishing does'}
          onClick={() => hub.publish()}
        />
      )}
      {items.length > 0 && <Tile name="Tasks" value={todo ? `${todo} to do` : 'None left to do'} detail={`${done} of ${items.length} done`} title="Shows the board" onClick={onBoard} />}
    </section>
  );
}

const FEW = 5;

/** Everything that goes no further without the user, the most urgent first. */
export function Waiting({ proj, root, data, tabs, review, current, open }: { proj: string; root: string; data: WorkAnswer; tabs: TabView[]; review: WorkItem[]; current: number | null; open: (w: WorkWant) => void }) {
  const c = useConn();
  const [all, setAll] = useState(false);
  const asks = tabs.filter((t) => t.asks);
  const ci = c.ciOf(proj);
  const failing = ci?.state === 'failing' ? ci : undefined;
  const test = data.tests?.find((t) => t.dir === root);
  const broken = !!test?.last && !test.last.ok && !test.last.stale && !test.running;
  const merging = !!c.repo.get(proj)?.merging;
  const backend = useBackend(proj, root);
  const health = useHealth(proj, !!backend?.published);
  const down = !!health && !health.up;
  const errors = health?.errors ?? [];
  const count = asks.length + (down ? 1 : 0) + (errors.length ? 1 : 0) + (failing ? 1 : 0) + (broken ? 1 : 0) + (merging ? 1 : 0) + review.length;
  if (!count) return null;
  const mark = (tone: 'warn' | 'bad', glyph: string) => (
    <span className={`wk-wait-mark ${tone}`} aria-hidden="true">
      {glyph}
    </span>
  );
  return (
    <Card title="Waiting for you" count={count}>
      <ul className="wk-list">
        {asks.map((t) => (
          <li key={t.id}>
            {mark('warn', '?')}
            <div>
              <button className="wk-open" onClick={() => hub.showTab(t.id)}>
                {t.title}
              </button>
              <span className="muted">
                {hub.agentName(t)} has stopped until you answer: {t.asks}
              </span>
            </div>
            <button className="primary small" onClick={() => hub.showTab(t.id)}>
              Answer
            </button>
          </li>
        ))}
        {merging && (
          <li>
            {mark('warn', '!')}
            <div>
              <b>A merge is not finished</b>
              <span className="muted">Its conflicts have to be settled before anything else is committed</span>
            </div>
            <button className="ghost bordered small" onClick={() => hub.openChanges()}>
              Finish it
            </button>
          </li>
        )}
        {down && (
          <li>
            {mark('bad', '✕')}
            <div>
              <b>The published app does not work</b>
              <span className="muted">{health.note}</span>
            </div>
            <button className="ghost bordered small" onClick={() => hub.publish()}>
              Look
            </button>
          </li>
        )}
        {errors.length > 0 && (
          <li>
            {mark('bad', '✕')}
            <div>
              <b>
                {[...new Set(errors.map((e) => e.fn))].join(', ')} failed on the published app
              </b>
              <span className="muted">
                {errors.length === 1 ? 'once' : `${errors.length} times`} in the last day, latest {ago(errors[0].at)}: {errors[0].text.split('\n')[0]}
              </span>
            </div>
            <button
              className="ghost bordered small"
              title="Writes the request in a session's message box; nothing is sent until you send it"
              onClick={() => hub.askClaude('Find out why this fails on the published app, and fix the cause. Try it in the sandbox first.', { cwd: root, title: 'Fix live errors', notes: [{ title: 'Errors on the published app', text: errors.map((e) => `${new Date(e.at).toISOString()} ${e.fn}: ${e.text}`).join('\n') }] })}
            >
              Fix this
            </button>
          </li>
        )}
        {failing && (
          <li>
            {mark('bad', '✕')}
            <div>
              <b>
                {[...new Set(failing.runs.map((r) => r.workflow))].join(', ')} failed on {failing.runs[0].branch}
              </b>
              <span className="muted">{failing.runs[0].title}</span>
            </div>
            <button className="ghost bordered small" title="Shows what failed, and lets an agent look into it" onClick={() => hub.openIssues({ run: failing.runs[0].id })}>
              See the run
            </button>
          </li>
        )}
        {broken && test?.last && (
          <li>
            {mark('bad', '✕')}
            <div>
              <b>The tests failed here</b>
              <span className="muted">
                <code>{test.command}</code>, {ago(test.last.at)}
              </span>
            </div>
            <button
              className="ghost bordered small"
              title="Writes the request in a session's message box; nothing is sent until you send it"
              onClick={() => hub.askClaude(`The tests fail. The command is \`${test.command}\`; the end of what it printed:\n\n\`\`\`\n${(test.last?.tail ?? '').slice(-3000)}\n\`\`\`\n\nFind the cause and fix it.`, { cwd: root, title: 'Fix the tests' })}
            >
              Ask an agent to fix
            </button>
          </li>
        )}
        {(all ? review : review.slice(0, FEW)).map((w) => {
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
              <button className={asks.length ? 'ghost bordered small' : 'primary small'} title="See what it changed, then accept it or send it back" onClick={() => open({ item: w.id })}>
                Review
              </button>
            </li>
          );
        })}
      </ul>
      {review.length > FEW && (
        <button className="link" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `${review.length - FEW} more to review`}
        </button>
      )}
    </Card>
  );
}

/** The sessions that are open and not at work: where each was left, to be picked up again. */
export function Idle({ proj, data, tabs }: { proj: string; data: WorkAnswer; tabs: TabView[] }) {
  const c = useConn();
  const [all, setAll] = useState(false);
  const at = (t: TabView) => data.seen?.[t.id]?.at ?? 0;
  const idle = tabs.filter((t) => t.type === 'claude' && !t.busy && !t.asks).sort((a, b) => at(b) - at(a) || b.created - a.created);
  if (!idle.length) return null;
  return (
    <Card title="Idle sessions" count={idle.length}>
      <ul className="wk-next plain">
        {(all ? idle : idle.slice(0, FEW)).map((t) => {
          const seen = data.seen?.[t.id];
          const fresh = c.unread.has(`${proj}#${t.id}`);
          return (
            <li key={t.id}>
              <button className="wk-open" onClick={() => hub.showTab(t.id)} title="Show the session">
                {t.title}
              </button>
              <span className="muted wk-idle">
                {fresh && <b>finished, not looked at yet · </b>}
                {[hub.agentName(t), seen ? ago(seen.at) : '', t.bg ? `${plural(t.bg, 'command')} still running` : ''].filter(Boolean).join(' · ')}
                {seen?.said && ` · ${seen.said}`}
              </span>
            </li>
          );
        })}
      </ul>
      {idle.length > FEW && (
        <button className="link" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `${idle.length - FEW} more`}
        </button>
      )}
    </Card>
  );
}

/** The last commits of the branch the project's folder is on. */
export function Commits({ proj }: { proj: string }) {
  const c = useConn();
  const st = c.repo.get(proj);
  const [list, setList] = useState<GitCommit[]>([]);
  const has = !!st && !st.error && !st.unborn;
  // What moves when something is committed, pulled or switched to.
  const mark = st && [st.branch, st.head, st.ahead, st.behind, st.files.length].join();
  useEffect(() => {
    if (!has) return setList([]);
    let gone = false;
    void conn.gitLog(proj, undefined).then((r) => !gone && r.ok && setList(r.commits.slice(0, FEW)));
    return () => {
      gone = true;
    };
  }, [proj, has, mark]);
  if (!list.length) return null;
  return (
    <Card title="Latest commits" note={<span className="muted">{st?.branch}</span>}>
      <ul className="wk-next plain">
        {list.map((x) => (
          <li key={x.hash}>
            <span className="wk-commit">{x.subject}</span>
            <span className="muted">
              {x.short} · {x.author} · {ago(x.date)}
            </span>
          </li>
        ))}
      </ul>
      <button className="link" onClick={() => hub.openChanges()}>
        All in the Changes tab
      </button>
    </Card>
  );
}

/** How it is going in one sentence. */
export function headline(working: number, asking: number, review: number, stalled: number, todo: number, items: number): string {
  const work = `${working === 1 ? 'One piece' : `${working} pieces`} of work under way`;
  if (asking) return `${asking === 1 ? 'One session waits' : `${asking} sessions wait`} for your answer${working ? `, ${working} at work` : ''}`;
  if (working) return review ? `${work}, ${review} to review` : work;
  if (review) return `${review} to review, no agent at work`;
  if (stalled) return `${stalled} started, no agent at work`;
  if (todo) return `No agent at work, ${todo} to do`;
  return items ? 'Everything is done' : 'What do you want to do?';
}
