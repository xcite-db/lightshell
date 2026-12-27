// What opens beside the views of a Tasks tab: one item with all there is to it, or the settings.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { BackendChange, BackendCheck, WorkItem, WorkPlan, WorkPriority, WorkReview, WorkStatus } from '../../server/src/protocol.ts';
import { Access, BackendChanges } from './Backend.tsx';
import { askBackend, partOf } from './backendData.ts';
import { ago } from './Changes.tsx';
import { Markdown } from './markdown.tsx';
import { useConn, type WorkAnswer } from './conn.ts';
import { hub, type WorkWant } from './hub.ts';
import { AskNow, Console, evidenceOf, Mirror, OpenSession, Pace, Scan, TestCommand, Tests, useAgent, useStart, workBranch, type Act, type Ask, type OnNewTab, type TabView, Vitals } from './WorkShared.tsx';
import { Dial, logLine, STATUSES, statusLabel, StatusMark, stepParts } from './WorkViz.tsx';

/** The frame: takes the keyboard's focus when it opens, and gives it back when it closes. */
export function Panel({ label, head, onClose, children }: { label: string; head: ReactNode; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    box.current?.focus({ preventScroll: true });
    return () => {
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, []);
  return (
    <aside ref={box} className="wk-panel" aria-label={label} tabIndex={-1}>
      <div className="wk-panel-head">
        {head}
        <span className="grow" />
        <button className="ghost small wk-close" onClick={onClose} title="Close (Esc)" aria-label="Close">
          ✕
        </button>
      </div>
      <div className="wk-panel-body">{children}</div>
    </aside>
  );
}

/** A text kept as Markdown: shown, and edited in place. */
export function Doc({ text, none, write, rows, hint, busy, onSave }: { text: string; none: string; write: string; rows: number; hint: string; busy: boolean; onSave: (text: string) => Promise<WorkAnswer> }) {
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null)
    return (
      <div className="wk-doc">
        {text ? (
          <div className="msg assistant wk-md">
            <Markdown text={text} />
          </div>
        ) : (
          <p className="muted">{none}</p>
        )}
        <button className="ghost bordered small" onClick={() => setDraft(text)}>
          {text ? 'Edit' : write}
        </button>
      </div>
    );
  return (
    <form
      className="wk-doc"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave(draft).then((r) => r.ok && setDraft(null));
      }}
    >
      <textarea className="wk-input mono" value={draft} rows={rows} autoFocus aria-label={write} placeholder={hint} onChange={(e) => setDraft(e.target.value)} />
      <div className="wk-row">
        <button className="primary small" disabled={busy}>
          Save
        </button>
        <button type="button" className="ghost small" onClick={() => setDraft(null)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** A title that is edited where it stands. */
export function TitleField({ value, onSave }: { value: string; onSave: (title: string) => void }) {
  const [title, setTitle] = useState(value);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => setTitle(value), [value]);
  // As high as its words need, also when the panel gets narrower.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => {
      el.style.height = '0';
      el.style.height = `${el.scrollHeight}px`;
    };
    fit();
    let width = el.clientWidth;
    const see = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    see.observe(el);
    return () => see.disconnect();
  }, [title]);
  return (
    <textarea
      ref={box}
      className="wk-title"
      rows={1}
      value={title}
      aria-label="Title"
      onChange={(e) => setTitle(e.target.value.replace(/\n/g, ' '))}
      onBlur={() => (title.trim() ? title.trim() !== value && onSave(title.trim()) : setTitle(value))}
      onKeyDown={(e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        e.currentTarget.blur();
      }}
    />
  );
}

/** Every step of the work, down a line. */
export function StepList({ w, few }: { w: WorkItem; few?: boolean }) {
  const [all, setAll] = useState(false);
  const parts = stepParts(w);
  if (!parts.length) return null;
  const now = parts.findIndex((p) => p.s !== 'done');
  // The few: the one finished last, the one it is on and what follows. The rest is counted, so nothing seems to be gone.
  const from = few && !all ? Math.max(0, (now < 0 ? parts.length : now) - 1) : 0;
  const shown = few && !all ? parts.slice(from, from + 4) : parts;
  const after = parts.length - from - shown.length;
  return (
    <div className="wk-steps">
      {from > 0 && (
        <button className="link wk-steps-more" onClick={() => setAll(true)} title="Show every step">
          <StatusMark s="done" size={16} /> {from} more done before
        </button>
      )}
      <ol start={from + 1}>
        {shown.map((p, i) => (
          <li key={from + i} className={`s-${p.s}`} aria-current={p.s === 'doing' ? 'step' : undefined}>
            <StatusMark s={p.s} live={p.s === 'doing'} size={16} />
            <span>{p.text}</span>
          </li>
        ))}
      </ol>
      {few && (all ? parts.length > 4 : after > 0) && (
        <button className="link" onClick={() => setAll(!all)}>
          {all ? 'Fewer steps' : `${after} more after these`}
        </button>
      )}
    </div>
  );
}

export function Problems({ list }: { list: string[] | undefined }) {
  if (!list?.length) return null;
  return (
    <ul className="wk-problems">
      {list.map((x, i) => (
        <li key={i}>
          <span aria-hidden="true">⚠</span> <span>{x}</span>
        </li>
      ))}
    </ul>
  );
}

/** Looking at work that waits for the user: what it changed, and the two things to do about it. */
/** What of the backend an item changed, and whether everybody still reaches only what they should. */
function BackendReview({ proj, root, files }: { proj: string; root: string; files: WorkReview['files'] }) {
  const [changes, setChanges] = useState<BackendChange[]>([]);
  const [check, setCheck] = useState<BackendCheck | null>(null);
  const [problem, setProblem] = useState('');
  const some = files.filter((f) => partOf(f.path) || /(^|\/)xcitedb\//.test(f.path));
  const sig = some.map((f) => f.status + f.path).join('|');
  useEffect(() => {
    if (!sig) return;
    let off = false;
    void askBackend(proj, root, { q: 'changed', files: some.map(({ path, status }) => ({ path, status })) }).then((r) => {
      if (off || !r.changes?.length) return;
      setChanges(r.changes);
      // The rules that are checked are those in the files.
      void askBackend(proj, root, { q: 'deploy', where: 'sandbox' })
        .then((a) => (a.ok ? askBackend(proj, root, { q: 'check' }) : a))
        .then((x) => {
          if (off) return;
          setCheck(x.check ?? null);
          setProblem(x.ok ? '' : (x.error ?? ''));
        });
    });
    return () => {
      off = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proj, root, sig]);
  if (!changes.length) return null;
  return (
    <>
      <BackendChanges changes={changes} />
      {check ? <Access check={check} dir={root} brief /> : <div className="muted">{problem ? `Who can do what was not checked: ${problem}` : 'Checking who can do what…'}</div>}
    </>
  );
}

function Review({ proj, item, its, busy, act }: { proj: string; item: WorkItem; its: TabView | undefined; busy: string | null; act: Act }) {
  const [review, setReview] = useState<WorkReview | null>(null);
  const [why, setWhy] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  useEffect(() => {
    let off = false;
    void act('review', { q: 'review', item: item.id }).then((r) => {
      if (off) return;
      setReview(r.ok ? (r.review ?? null) : null);
      setWhy(r.ok ? '' : (r.error ?? ''));
    });
    return () => {
      off = true;
    };
    // Read again when the item changes.
  }, [item.id, item.updated]);
  const files = review?.files ?? [];
  const mark = { A: 'new', M: 'changed', D: 'removed', R: 'renamed' } as const;
  return (
    <section className="wk-review" aria-label="Review">
      <h3>To review</h3>
      <div className="muted">Work on it stopped and left something to look at. Look at what changed, then say it is done or send it back.</div>
      {review ? (
        files.length ? (
          <>
            <div>
              <b>{files.length}</b> {files.length === 1 ? 'file differs' : 'files differ'} {review.whole ? 'from where the work started' : 'from the last commit'}
              {review.whole && <span className="muted"> (everything changed in that checkout since then, committed or not)</span>}
            </div>
            <ul className="wk-review-files">
              {files.slice(0, 12).map((f) => (
                <li key={f.path}>
                  <span className={`wk-st wk-st-${f.status}`}>{mark[f.status as keyof typeof mark] ?? f.status}</span> <code>{f.path}</code>
                </li>
              ))}
              {files.length > 12 && <li className="muted">and {files.length - 12} more</li>}
            </ul>
          </>
        ) : (
          <div className="muted">Nothing differs from where the work started: it may have been committed and merged, or undone.</div>
        )
      ) : (
        <div className="muted">{why || 'Reading what changed…'}</div>
      )}
      {review && files.length > 0 && <BackendReview proj={proj} root={review.root} files={files} />}
      {note === null ? (
        <div className="wk-row">
          <button className="primary small" disabled={!review || !files.length} title="Opens the Changes tab on exactly these files, as a diff" onClick={() => review && hub.openChanges(review.root, { turn: { from: review.from, to: review.to, what: `item ${item.id}` } })}>
            See the changes
          </button>
          {its && (
            <button className="ghost bordered small" title="Read what the agent said as it worked" onClick={() => hub.showTab(its.id)}>
              Open its session
            </button>
          )}
          <span className="grow" />
          <button className="ghost bordered small" disabled={!!busy} title={its ? 'Says what is still wanted: its session is told, and the item is being done again' : 'Says what is still wanted: the item goes back in the queue with your note'} onClick={() => setNote('')}>
            Send back…
          </button>
          <button className="ghost bordered small" disabled={!!busy} title="You looked at it and it is finished" onClick={() => void act('save', { q: 'update', item: item.id, status: 'done', note: 'Looked at and accepted.' })}>
            Accept: done
          </button>
        </div>
      ) : (
        <form
          className="wk-review-back"
          onSubmit={(e) => {
            e.preventDefault();
            if (!note.trim()) return;
            void act('back', { q: 'back', item: item.id, note }).then((r) => {
              if (!r.ok) return;
              setNote(null);
              setSaid(r.text ?? '');
            });
          }}
        >
          <textarea value={note} rows={4} autoFocus aria-label="What is still wanted" placeholder="What is still wanted, or what is wrong with it" onChange={(e) => setNote(e.target.value)} />
          <div className="wk-row">
            <button className="primary small" disabled={!!busy || !note.trim()}>
              {its ? `Send back to ${hub.agentName(its)}` : 'Put back in the queue'}
            </button>
            <button type="button" className="ghost small" onClick={() => setNote(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {said && <div className="muted">{said}</div>}
    </section>
  );
}

export function ItemPanel({
  proj,
  tab,
  tabs,
  item,
  plans,
  busy,
  act,
  move,
  open,
  onNewTab,
  onClose,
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
  open: (w: WorkWant) => void;
  onNewTab: OnNewTab;
  onClose: () => void;
  setProblem: (p: string | null) => void;
}) {
  const c = useConn();
  const [tagText, setTagText] = useState(item.tags.join(', '));
  const [note, setNote] = useState('');
  // What was typed stays while it is being edited; otherwise the file's word counts.
  useEffect(() => setTagText(item.tags.join(', ')), [item.tags.join(',')]);

  const { pick, agent, name } = useAgent();
  const start = useStart(proj, onNewTab, setProblem);
  const its = tabs.find((t) => t.id === item.tab);
  const live = item.status === 'doing' && !!its?.busy;
  const ev = evidenceOf(item);
  const hasGit = !!c.repo.get(proj) && !c.repo.get(proj)?.noRepo;
  const data = c.workData.get(proj);
  const itsDir = its ? (its.tree ?? its.cwd) : undefined;
  const started = item.status !== 'todo' && !!item.branch;
  const steps = item.progress?.steps ?? [];
  const done = steps.filter((s) => s.done).length;
  const save = (patch: Omit<Extract<Ask, { q: 'update' }>, 'q' | 'item'>) => act('save', { q: 'update', item: item.id, ...patch });

  return (
    <Panel
      label={`Item ${item.id}`}
      onClose={onClose}
      head={
        <>
          <span className="wk-id">{item.id}</span>
          <button className="ghost small" disabled={!!busy} title="Earlier in the queue" aria-label="Move earlier in the queue" onClick={() => void move(item, -1)}>
            ↑
          </button>
          <button className="ghost small" disabled={!!busy} title="Later in the queue" aria-label="Move later in the queue" onClick={() => void move(item, 1)}>
            ↓
          </button>
          <span className="muted wk-when">changed {ago(item.updated)}</span>
        </>
      }
    >
      <TitleField value={item.title} onSave={(title) => void save({ title })} />
      <div className="wk-stepper" role="group" aria-label="Status">
        {STATUSES.map(({ id, label, hint }) => (
          <button key={id} className={`s-${id}`} aria-pressed={item.status === id} disabled={!!busy} title={hint} onClick={() => item.status !== id && void save({ status: id, note: `Marked ${statusLabel(id).toLowerCase()} by hand.` })}>
            <StatusMark s={id} live={id === 'doing' && live} /> {label}
          </button>
        ))}
      </div>
      {ev?.odd && (
        <div className="wk-odd" role="status">
          {ev.odd}
        </div>
      )}

      <div className="wk-props">
        <label>
          <span>Plan</span>
          <span className="wk-row one">
            <select className="wk-input" value={plans.some((p) => p.id === item.plan) ? item.plan : ''} disabled={!!busy} onChange={(e) => void save({ plan: e.target.value || null })}>
              <option value="">None</option>
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
            {plans.some((p) => p.id === item.plan) && (
              <button className="link" onClick={() => open({ plan: item.plan })}>
                Open
              </button>
            )}
          </span>
        </label>
        <label>
          <span>Priority</span>
          <select className="wk-input" value={item.priority ?? 'normal'} disabled={!!busy} onChange={(e) => void save({ priority: e.target.value as WorkPriority })}>
            <option value="high">High</option>
            <option value="normal">Normal</option>
            <option value="low">Low</option>
          </select>
        </label>
        <label>
          <span>Tags</span>
          <input
            className="wk-input"
            value={tagText}
            placeholder="auth, docs"
            spellCheck={false}
            onChange={(e) => setTagText(e.target.value)}
            onBlur={() => tagText.replace(/\s/g, '') !== item.tags.join(',') && void save({ tags: tagText.split(',').map((t) => t.trim()).filter(Boolean) })}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          />
        </label>
        {(its || item.tab) && (
          <div>
            <span>Session</span>
            {its ? (
              <span className="wk-row">
                <button className="link" onClick={() => hub.showTab(its.id)} title="Show the session it was given to">
                  {hub.agentName(its)} · {its.title}
                </button>
                <span className="muted">{its.busy ? 'working now' : 'idle'}</span>
              </span>
            ) : (
              <span className="muted">closed</span>
            )}
          </div>
        )}
        {item.branch && (
          <div>
            <span>Branch</span>
            <span className="wk-row">
              <code>{item.branch}</code>
              {ev && <span className="muted">{ev.text}</span>}
            </span>
          </div>
        )}
        {item.issue && (
          <div>
            <span>Issue</span>
            <button className="link" onClick={() => hub.openIssues({ issue: item.issue })}>
              #{item.issue}
            </button>
          </div>
        )}
      </div>

      {item.status === 'review' && <Review proj={proj} item={item} its={its} busy={busy} act={act} />}

      {(item.status !== 'todo' || item.progress) && (
        <section className={`wk-going${live ? ' live' : ''}`} aria-label="How it is going">
          <div className="wk-going-top">
            <Dial parts={stepParts(item)} size={84} live={live} label={steps.length ? `${done} of ${steps.length} steps done` : 'No steps written down'}>
              {steps.length ? (
                <>
                  <b>{done}</b>
                  <small>of {steps.length}</small>
                </>
              ) : (
                <small>no steps</small>
              )}
            </Dial>
            <div className="wk-going-words">
              <p>{item.progress?.standing || (item.progress ? 'Its steps are written down.' : 'No progress written down yet.')}</p>
              {live && its && <AskNow tab={its} asked={item.asked} busy={busy} act={act} />}
            </div>
          </div>
          <Problems list={item.progress?.problems} />
          <StepList w={item} />
          <Pace w={item} a={item.activity} />
          {item.activity && <Vitals a={item.activity} going={live} />}
          {item.activity && <Console a={item.activity} going={live} cwd={itsDir} />}
          {its && itsDir && data && <Tests proj={proj} data={data} busy={busy} act={act} only={{ dir: itsDir, tab: its.id }} />}
        </section>
      )}

      {item.status !== 'done' && (
        <section className="wk-hand" aria-label="Give it to an agent">
          <div className="wk-row">
            <b>{item.status === 'todo' ? 'Give it to' : its ? 'Give it to another session of' : 'Carry on in a new session of'}</b>
            {pick}
          </div>
          <div className="wk-row">
            <button
              className="primary small"
              disabled={!!busy || !agent || !hasGit || started}
              title={!hasGit ? 'The project is not a git repository' : started ? `The work is already on the branch ${item.branch}` : `Makes a worktree on the new branch ${workBranch(item)} and opens a session of ${name} in it, so the work stays apart from what you are doing`}
              onClick={() => void start({ item }, agent, { branch: workBranch(item) })}
            >
              In a new worktree
            </button>
            <button className="ghost bordered small" disabled={!!busy || !agent} title={itsDir ? `Opens a session of ${name} where the work is, in ${itsDir}` : `Opens a session of ${name} in the project's own folder, on the branch it is on`} onClick={() => void start({ item }, agent, { cwd: itsDir ?? tab.cwd })}>
              {itsDir ? 'Where the work is' : 'In the project’s folder'}
            </button>
          </div>
          <span className="muted">The session is told where the work stands; nothing is sent until you send it.</span>
          {tabs.some((t) => t.type === 'claude') && (
            <details>
              <summary>Use a session that is open</summary>
              <OpenSession tabs={tabs} label="Send it now to" doing="Send" hint="The item is sent to that session as a message, at once; it waits its turn if the session is busy" busy={!!busy} onPick={(t) => void act('send', { q: 'send', item: item.id, tab: t })} />
              <OpenSession tabs={tabs} not={its?.id} label="Already being done by" doing="It is this one" busy={!!busy} onPick={(t) => void act('give', { q: 'give', item: item.id, tab: t })} />
            </details>
          )}
        </section>
      )}

      <section aria-label="Description">
        <h3>Description</h3>
        <Doc text={item.body} none="No description." write="Describe it" rows={12} hint="What is to be done, where and why. Markdown." busy={!!busy} onSave={(body) => save({ body })} />
      </section>

      <section aria-label="What happened">
        <h3>What happened</h3>
        <ol className="wk-story">
          {item.log.map((l, i) => {
            const { at, text } = logLine(l);
            return (
              <li key={i}>
                <time title={at ? new Date(at).toLocaleString() : undefined}>{at ? ago(at) : ''}</time>
                <span>{text}</span>
              </li>
            );
          })}
          <li>
            <time title={new Date(item.created).toLocaleString()}>{ago(item.created)}</time>
            <span className="muted">Added to the queue.</span>
          </li>
        </ol>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (note.trim()) void save({ note }).then((r) => r.ok && setNote(''));
          }}
        >
          <input className="wk-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note" aria-label="Add a note to the log" />
        </form>
      </section>

      <div className="wk-row wk-panel-foot">
        <code>{item.file}</code>
        <span className="grow" />
        <button
          className="ghost small danger-text"
          disabled={!!busy}
          onClick={() => {
            if (!confirm(`Delete item ${item.id}, “${item.title}”? Its file is removed; git still has it if it was committed.`)) return;
            void act('remove', { q: 'remove', item: item.id }).then((r) => r.ok && onClose());
          }}
        >
          Delete
        </button>
      </div>
    </Panel>
  );
}

/** What is set once for the project's work: the tests, how agents go about it, GitHub, and filling the queue. */
export function SetupPanel({ proj, data, tab, busy, act, open, onNewTab, onClose }: { proj: string; data: WorkAnswer; tab: TabView; busy: string | null; act: Act; open: (w: WorkWant) => void; onNewTab: OnNewTab; onClose: () => void }) {
  return (
    <Panel label="Settings of the work" onClose={onClose} head={<b>Settings</b>}>
      <section aria-label="Tests">
        <h3>The command that runs the tests</h3>
        <TestCommand data={data} act={act} />
      </section>
      <section aria-label="Agents">
        <h3>How the agents work</h3>
        
        <div className="work-tests">
          <div className="work-policy" role="radiogroup" aria-label="What an agent does with something broken it comes across">
            <span>When an agent comes across something broken (a failing test, a bug it notices) that has nothing to do with the item it is at:</span>
            {(
              [
                ['queue', 'Add it to the queue and carry on', 'It appears on the board, tagged bug, for you to decide when it is done.'],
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
      <section aria-label="Fill the queue">
        <h3>Fill the queue from what the project already holds</h3>
        <Scan proj={proj} tab={tab} busy={busy} act={act} open={open} onNewTab={onNewTab} />
      </section>
      {data.folder && (
        <p className="muted wk-panel-foot">
          Kept as text files in <code>{data.folder}</code>
        </p>
      )}
    </Panel>
  );
}
