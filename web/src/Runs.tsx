// The GitHub Actions runs of the project's repository, in an Issues tab: see what ran and how
// it went, read what a failing step printed, run it again or cancel it, start a workflow by hand,
// or hand a failing run to an agent.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { parse } from 'yaml';
import type { GhRun, GhRunDetail, GhRunJob, GhWorkflow, ProjectView } from '../../server/src/protocol.ts';
import { ago, Out } from './Changes.tsx';
import { hub, type IssuesWant } from './hub.ts';
import { Splitter, useStoredWidth } from './Splitter.tsx';
import { conn, useConn } from './conn.ts';

type TabView = ProjectView['tabs'][number];

type Outcome = 'ok' | 'bad' | 'going' | 'off';
const outcome = (x: { status: GhRun['status']; result?: string }): Outcome =>
  x.status !== 'done' ? 'going' : x.result === 'success' ? 'ok' : ['cancelled', 'skipped', 'neutral'].includes(x.result ?? '') ? 'off' : 'bad';
const GLYPH: Record<Outcome, string> = { ok: '✓', bad: '✗', going: '…', off: '–' };
const CLASS: Record<Outcome, string> = { ok: 'passing', bad: 'failing', going: 'pending', off: 'off' };
const EVENT: Record<string, string> = { push: 'push', pull_request: 'pull request', pull_request_target: 'pull request', workflow_dispatch: 'started by hand', schedule: 'on schedule', release: 'release', workflow_run: 'after another workflow' };

/** How a run or one of its parts stands, in words. */
export function runSays(x: { status: GhRun['status']; result?: string }): string {
  if (x.status === 'queued') return 'waiting to start';
  if (x.status === 'running') return 'running';
  const words: Record<string, string> = { success: 'passed', failure: 'failed', cancelled: 'cancelled', skipped: 'skipped', timed_out: 'timed out', action_required: 'waits for approval on GitHub', startup_failure: 'could not start', neutral: 'neutral' };
  return words[x.result ?? ''] ?? (x.result ?? 'done').replaceAll('_', ' ');
}

/** 3 min 20 s. */
export function took(from?: number, to?: number): string {
  if (!from || !to || to < from) return '';
  const s = Math.round((to - from) / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
  return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
}

function Mark({ of }: { of: { status: GhRun['status']; result?: string } }) {
  const o = outcome(of);
  return (
    <span className={`checks ${CLASS[o]}`} title={runSays(of)} aria-label={runSays(of)}>
      {GLYPH[o]}
    </span>
  );
}

/** One thing a workflow asks for when it is started by hand. */
export interface WorkflowInput {
  name: string;
  about?: string;
  type: 'string' | 'number' | 'boolean' | 'choice' | 'environment';
  options?: string[];
  default?: string;
  required: boolean;
}

/** What a workflow's file says about starting it by hand: null when it cannot be, else its inputs. */
export function manualInputs(yaml: string): WorkflowInput[] | null {
  let doc: unknown;
  try {
    doc = parse(yaml);
  } catch {
    throw new Error('The workflow file could not be read as YAML.');
  }
  if (!doc || typeof doc !== 'object') return null;
  // YAML 1.1 readers take a bare `on` for true; be ready for a file parsed either way.
  const on = (doc as Record<string, unknown>).on ?? (doc as Record<string, unknown>).true;
  if (on === 'workflow_dispatch' || (Array.isArray(on) && on.includes('workflow_dispatch'))) return [];
  if (!on || typeof on !== 'object' || Array.isArray(on) || !('workflow_dispatch' in on)) return null;
  const inputs = ((on as Record<string, unknown>).workflow_dispatch as { inputs?: Record<string, Record<string, unknown> | null> } | null)?.inputs;
  if (!inputs || typeof inputs !== 'object') return [];
  return Object.entries(inputs).map(([name, raw]) => {
    const i = raw ?? {};
    const type = ['number', 'boolean', 'choice', 'environment'].includes(String(i.type)) ? (String(i.type) as WorkflowInput['type']) : 'string';
    return {
      name,
      about: typeof i.description === 'string' ? i.description : undefined,
      type,
      options: Array.isArray(i.options) ? i.options.map(String) : undefined,
      default: i.default === undefined || i.default === null ? undefined : String(i.default),
      required: i.required === true,
    };
  });
}

export function RunsView({
  proj,
  tab,
  switcher,
  wanted,
  onTaken,
}: {
  proj: string;
  tab: TabView;
  switcher: ReactNode;
  wanted: IssuesWant | null;
  onTaken: () => void;
}) {
  const c = useConn();
  const here = c.repo.get(proj)?.branch || '';
  const news = c.runNews.get(proj);
  const trees = c.worktrees.get(proj)?.list;
  const [branch, setBranch] = useState('');
  const [workflow, setWorkflow] = useState(0);
  const [workflows, setWorkflows] = useState<GhWorkflow[]>([]);
  const [list, setList] = useState<GhRun[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [picked, setPicked] = useState<number | 'new' | null>(null);
  const [run, setRun] = useState<GhRunDetail | null>(null);
  const [runProblem, setRunProblem] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** The failing log on show: of the whole run (0) or of one job. */
  const [log, setLog] = useState<{ job: number; text?: string; error?: string; loading?: boolean } | null>(null);
  const [width, setWidth] = useStoredWidth('lightshell.issuesWidth', 340);
  const asked = useRef(0);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  /** Branches seen in any list, to pick from. */
  const [seen, setSeen] = useState<string[]>([]);

  const load = useCallback(
    async (ofBranch: string, ofWorkflow: number) => {
      const mine = ++asked.current;
      const r = await conn.gh(proj, tab.id, { q: 'runs', branch: ofBranch || undefined, workflow: ofWorkflow || undefined });
      if (mine !== asked.current) return;
      setList(r.ok ? (r.runs ?? []) : []);
      setProblem(r.ok ? null : (r.error ?? 'GitHub did not answer.'));
      if (!r.ok || !r.runs) return;
      const names = r.runs.map((x) => x.branch).filter(Boolean);
      setSeen((was) => [...new Set([...was, ...names])]);
      // The whole list is also what the marks in the sidebar and the tab bar go by.
      if (!ofBranch && !ofWorkflow) conn.sawRuns(proj, r.runs);
    },
    [proj, tab.id],
  );

  const reloadRun = useCallback(
    async (id: number) => {
      const r = await conn.gh(proj, tab.id, { q: 'run', id });
      if (pickedRef.current !== id) return;
      if (r.ok && r.run) {
        setRun(r.run);
        setRunProblem(null);
      } else setRunProblem(r.error ?? 'GitHub did not answer.');
    },
    [proj, tab.id],
  );

  useEffect(() => {
    setList(null);
    void load(branch, workflow);
  }, [branch, workflow, load]);

  useEffect(() => {
    let gone = false;
    void conn.gh(proj, tab.id, { q: 'workflows' }).then((r) => {
      if (!gone && r.ok) setWorkflows(r.workflows ?? []);
    });
    return () => {
      gone = true;
    };
  }, [proj, tab.id]);

  // What the watcher in the background finds is shown here as well.
  const fresh = c.runs.get(proj);
  useEffect(() => {
    if (fresh && !branch && !workflow) setList(fresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fresh]);

  // Looks again while this is on screen: often while something runs, seldom otherwise.
  const going = !!list?.some((r) => r.status !== 'done') || (!!run && run.status !== 'done');
  useEffect(() => {
    const timer = window.setInterval(
      () => {
        if (document.hidden || conn.status !== 'online') return;
        void load(branch, workflow);
        if (typeof pickedRef.current === 'number' && going) void reloadRun(pickedRef.current);
      },
      going ? 10_000 : 60_000,
    );
    return () => clearInterval(timer);
  }, [going, branch, workflow, load, reloadRun]);

  const show = (id: number) => {
    setPicked(id);
    pickedRef.current = id;
    setRun(null);
    setRunProblem(null);
    setSaid(null);
    setLog(null);
    void reloadRun(id);
  };

  useEffect(() => {
    if (!wanted?.run) return;
    onTaken();
    show(wanted.run);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted]);

  const act = async (what: string, sure: string, ask: Parameters<typeof conn.gh>[2], done: string) => {
    if (!window.confirm(sure)) return;
    setBusy(what);
    setSaid(null);
    const r = await conn.gh(proj, tab.id, ask);
    setBusy(null);
    if (r.ok) {
      if (r.run && pickedRef.current === r.run.id) setRun(r.run);
      setLog(null);
      setSaid(done);
    } else setRunProblem(r.error ?? 'GitHub did not answer.');
    void load(branch, workflow);
  };

  const toggleLog = async (id: number, job: number) => {
    if (log?.job === job) return setLog(null);
    setLog({ job, loading: true });
    const r = await conn.gh(proj, tab.id, { q: 'runLog', id, job: job || undefined });
    if (pickedRef.current !== id) return;
    setLog(r.ok ? { job, text: r.log ?? '' } : { job, error: r.error ?? 'GitHub did not answer.' });
  };

  /** Where the run's branch is checked out, when it is in a worktree; else this tab's folder. */
  const placeOf = (r: GhRun) => trees?.find((w) => w.branch === r.branch)?.path ?? tab.cwd;

  const askToFix = (r: GhRunDetail) => {
    const failing = r.jobs.filter((j) => outcome(j) === 'bad');
    const steps = failing.flatMap((j) => j.steps.filter((s) => outcome(s) === 'bad').map((s) => `${j.name} › ${s.name}`));
    const tail = log?.text ? log.text.slice(-6000) : '';
    const onIt = r.branch === here || trees?.some((w) => w.branch === r.branch);
    const tick = '`';
    hub.askClaude(
      `The GitHub Actions run of “${r.workflow}” for “${r.title}” (branch ${r.branch}, commit ${r.sha.slice(0, 7)}) ${runSays(r)}` +
        `${steps.length ? `, at: ${steps.join('; ')}` : failing.length ? `, in: ${failing.map((j) => j.name).join(', ')}` : ''}. ` +
        `See what it printed with ${tick}gh run view ${r.id} --log-failed${tick}${r.path ? `; the workflow is ${tick}${r.path}${tick}` : ''}. ` +
        (onIt ? '' : `This checkout may not be on ${r.branch}: look at that branch's code before you change anything. `) +
        'Find the cause, fix it, and run the same check here if that is possible. Do not push: I will look first.' +
        (tail ? `\n\nThe end of the failing log:\n\n${tick}${tick}${tick}\n${tail}\n${tick}${tick}${tick}` : ''),
      { cwd: placeOf(r), title: `Run of ${r.workflow}` },
    );
  };

  const branches = useMemo(() => [...new Set([here, ...seen].filter(Boolean))], [here, seen]);
  const o = run ? outcome(run) : 'going';

  return (
    <div className="changes issues">
      <div className="changes-list" style={{ width }}>
        <div className="issues-head">
          {switcher}
          <div className="row">
            <select aria-label="Runs of which branch" value={branch} onChange={(e) => setBranch(e.target.value)}>
              <option value="">All branches</option>
              {branches.map((b) => (
                <option key={b} value={b}>
                  {b}
                  {b === here ? ' (here)' : ''}
                </option>
              ))}
            </select>
            <select aria-label="Runs of which workflow" value={workflow} onChange={(e) => setWorkflow(Number(e.target.value))}>
              <option value={0}>All workflows</option>
              {workflows.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </div>
          <div className="row">
            <button className="ghost small" onClick={() => void load(branch, workflow)} title="Ask GitHub again">
              Refresh
            </button>
            <button
              className="primary small"
              disabled={!workflows.length}
              title="Start a workflow that has a manual trigger (workflow_dispatch)"
              onClick={() => {
                setPicked('new');
                setSaid(null);
              }}
            >
              Run workflow…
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
          <div className="hint">{branch || workflow ? 'No runs match.' : 'No workflow has run in this repository. Workflows live in .github/workflows.'}</div>
        ) : (
          <>
            {!!news?.length && (
              <div className="list-note">
                <span>Finished: {news.map((n) => n.text).join(', ')}</span>
                <button
                  className="link"
                  onClick={() => {
                    conn.runNews.delete(proj);
                    setSaid(null);
                    void load(branch, workflow);
                  }}
                >
                  Seen
                </button>
              </div>
            )}
            <ul aria-label="Workflow runs" className="pulls runs">
              {list.map((r) => (
                <li key={r.id} className={r.id === picked ? 'current' : ''}>
                  <button aria-current={r.id === picked} onClick={() => show(r.id)}>
                    <span className="issue-title">
                      <Mark of={r} /> {r.title}
                    </span>
                    <span className="issue-sub">
                      <span className="muted">
                        {r.workflow} #{r.number}
                        {r.attempt > 1 ? `, try ${r.attempt}` : ''} · {r.branch} · {EVENT[r.event] ?? r.event.replaceAll('_', ' ')}
                        {r.actor ? ` · ${r.actor}` : ''} · {ago(r.started)}
                        {r.status === 'done' && took(r.started, r.updated) ? ` · ${took(r.started, r.updated)}` : ''}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <Splitter label="Resize the list of runs" width={width} onChange={setWidth} min={220} keepRight={300} initial={340} />
      <div className="changes-diff issue-view">
        {picked === null ? (
          <div className="center">
            <div className="hint">Pick a run to see its jobs, read a failing log, or run it again.</div>
          </div>
        ) : picked === 'new' ? (
          <StartForm
            proj={proj}
            tab={tab}
            workflows={workflows}
            startWith={workflow}
            here={branch || here}
            onStarted={(text) => {
              setPicked(null);
              setSaid(text);
              // GitHub takes a moment to list a run it was just asked for.
              window.setTimeout(() => void load(branch, workflow), 3000);
              window.setTimeout(() => void load(branch, workflow), 9000);
            }}
            onCancel={() => setPicked(null)}
          />
        ) : !run ? (
          <div className="hint">{runProblem ?? 'Loading…'}</div>
        ) : (
          <div className="issue-body">
            <h2>
              {run.title} <span className="muted">{run.workflow} #{run.number}</span>
            </h2>
            <div className="issue-meta">
              <span className={`badge run-state ${CLASS[o]}`}>
                {GLYPH[o]} {runSays(run)}
              </span>
              <span className="muted">
                {EVENT[run.event] ?? run.event.replaceAll('_', ' ')} on <code>{run.branch}</code> at <code>{run.sha.slice(0, 7)}</code>
                {run.actor ? ` by ${run.actor}` : ''} · {ago(run.started)}
                {run.status === 'done' && took(run.started, run.updated) ? ` · took ${took(run.started, run.updated)}` : ''}
                {run.attempt > 1 ? ` · try ${run.attempt}` : ''}
              </span>
              {run.url && <Out href={run.url}>On GitHub ↗</Out>}
            </div>
            <div className="issue-acts">
              {run.status !== 'done' && (
                <button
                  className="ghost bordered small"
                  disabled={!!busy}
                  onClick={() => void act('cancel', `Cancel this run of ${run.workflow} on ${run.branch}?`, { q: 'runCancel', id: run.id }, 'Asked GitHub to cancel it.')}
                >
                  {busy === 'cancel' ? 'Cancelling…' : 'Cancel run'}
                </button>
              )}
              {run.status === 'done' && o !== 'ok' && (
                <button
                  className="ghost bordered small"
                  disabled={!!busy}
                  title="Runs only the jobs that failed or were cancelled, and those that depend on them"
                  onClick={() => void act('failed', `Run the failed jobs of ${run.workflow} on ${run.branch} again?`, { q: 'runRerun', id: run.id, failed: true }, 'The failed jobs are running again.')}
                >
                  {busy === 'failed' ? 'Starting…' : 'Re-run failed jobs'}
                </button>
              )}
              {run.status === 'done' && (
                <button
                  className="ghost bordered small"
                  disabled={!!busy}
                  onClick={() => void act('all', `Run all jobs of ${run.workflow} on ${run.branch} again?`, { q: 'runRerun', id: run.id }, 'All its jobs are running again.')}
                >
                  {busy === 'all' ? 'Starting…' : 'Re-run all jobs'}
                </button>
              )}
              {o === 'bad' && (
                <>
                  <button className="ghost bordered small" aria-expanded={log?.job === 0} onClick={() => void toggleLog(run.id, 0)}>
                    {log?.job === 0 ? (log.loading ? 'Reading the log…' : 'Hide the failing log') : 'Show the failing log'}
                  </button>
                  <button className="ghost bordered small" title="Writes the request into an agent tab, for you to read and send" onClick={() => askToFix(run)}>
                    ✳ Ask an agent to fix this
                  </button>
                </>
              )}
              {run.path && (
                <button
                  className="ghost bordered small"
                  title={`Shows ${run.path} as it is in this checkout, in a Files tab`}
                  onClick={() => conn.send({ type: 'fsReveal', proj, path: run.path!, base: tab.cwd, from: tab.id })}
                >
                  Open workflow file
                </button>
              )}
            </div>
            {said && (
              <div className="git-note ok" role="status">
                {said}
              </div>
            )}
            {runProblem && <div className="msg error">{runProblem}</div>}
            {log?.job === 0 && !log.loading && (log.error ? <div className="msg error">{log.error}</div> : <pre className="check-log">{log.text || 'The log is empty.'}</pre>)}
            {!run.jobs.length && <div className="hint">{run.status === 'done' ? 'This run had no jobs.' : 'Its jobs have not started yet.'}</div>}
            {run.jobs.map((j) => (
              <Job key={j.id} job={j} log={log?.job === j.id ? log : null} onLog={() => void toggleLog(run.id, j.id)} />
            ))}
          </div>
        )}
        {picked === null && said && (
          <div className="git-note ok run-said" role="status">
            {said}
          </div>
        )}
      </div>
    </div>
  );
}

function Job({ job, log, onLog }: { job: GhRunJob; log: { text?: string; error?: string; loading?: boolean } | null; onLog: () => void }) {
  const o = outcome(job);
  // What went well is folded away; what did not, or still runs, is open.
  const [open, setOpen] = useState(o === 'bad' || o === 'going');
  return (
    <section className="run-job">
      <div className="run-job-head">
        <button className="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Mark of={job} /> <b>{job.name}</b>
          <span className="muted">
            {runSays(job)}
            {took(job.started, job.ended) ? ` · ${took(job.started, job.ended)}` : ''}
          </span>
        </button>
        {o === 'bad' && (
          <button className="ghost bordered small" aria-expanded={!!log} onClick={onLog}>
            {log ? (log.loading ? 'Reading…' : 'Hide its log') : 'Its failing log'}
          </button>
        )}
        {job.url && <Out href={job.url}>↗</Out>}
      </div>
      {open && (
        <ol className="run-steps">
          {job.steps.map((s) => (
            <li key={s.number} className={CLASS[outcome(s)]}>
              <Mark of={s} /> <span className="step-name">{s.name}</span>
              <span className="muted">{outcome(s) === 'ok' ? took(s.started, s.ended) : runSays(s)}</span>
            </li>
          ))}
        </ol>
      )}
      {log && !log.loading && (log.error ? <div className="msg error">{log.error}</div> : <pre className="check-log">{log.text || 'The log is empty.'}</pre>)}
    </section>
  );
}

/** Starts a workflow by hand: which one, on which branch, and what it asks for. */
function StartForm({
  proj,
  tab,
  workflows,
  startWith,
  here,
  onStarted,
  onCancel,
}: {
  proj: string;
  tab: TabView;
  workflows: GhWorkflow[];
  startWith: number;
  here: string;
  onStarted: (said: string) => void;
  onCancel: () => void;
}) {
  const usable = workflows.filter((w) => w.active);
  const [id, setId] = useState(() => (usable.some((w) => w.id === startWith) ? startWith : (usable[0]?.id ?? 0)));
  const [ref, setRef] = useState(here);
  const [branches, setBranches] = useState<string[]>(here ? [here] : []);
  /** null: the workflow has no manual trigger on that branch. */
  const [inputs, setInputs] = useState<WorkflowInput[] | null | 'loading'>('loading');
  const [values, setValues] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const wf = usable.find((w) => w.id === id);

  useEffect(() => {
    let gone = false;
    void conn.gitBranches(proj, tab.id).then((b) => {
      if (gone) return;
      // Only what GitHub has can be run there.
      const names = [...new Set((b.list ?? []).map((x) => (x.remote || x.upstream ? x.name : '')).filter((n) => n && n !== 'HEAD'))];
      setBranches((was) => [...new Set([...was, ...names])]);
      setRef((was) => was || names[0] || '');
    });
    return () => {
      gone = true;
    };
  }, [proj, tab.id]);

  useEffect(() => {
    if (!wf || !ref) return;
    let gone = false;
    setInputs('loading');
    setProblem(null);
    void conn.gh(proj, tab.id, { q: 'workflowFile', path: wf.path, ref }).then((r) => {
      if (gone) return;
      try {
        if (!r.ok) throw new Error(/404/.test(r.error ?? '') ? `${wf.path} is not on ${ref} on GitHub.` : (r.error ?? 'GitHub did not answer.'));
        const found = manualInputs(r.text ?? '');
        setInputs(found);
        setValues(Object.fromEntries((found ?? []).map((i) => [i.name, i.default ?? (i.type === 'boolean' ? 'false' : i.type === 'choice' ? (i.options?.[0] ?? '') : '')])));
      } catch (err) {
        setInputs(null);
        setProblem(err instanceof Error ? err.message : String(err));
      }
    });
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proj, tab.id, wf?.path, ref]);

  const ready = Array.isArray(inputs);
  const missing = ready ? inputs.filter((i) => i.required && !values[i.name]?.trim()).map((i) => i.name) : [];
  const start = async () => {
    if (!wf || !ready) return;
    setBusy(true);
    setProblem(null);
    // What is left empty is left out, so the workflow's own default counts.
    const given = Object.fromEntries(inputs.map((i) => [i.name, values[i.name] ?? '']).filter(([, v]) => v !== ''));
    const r = await conn.gh(proj, tab.id, { q: 'workflowRun', workflow: wf.id, ref, inputs: given });
    setBusy(false);
    if (r.ok) onStarted(`Asked GitHub to run ${wf.name} on ${ref}. It shows up in the list in a few seconds.`);
    else setProblem(r.error ?? 'GitHub did not answer.');
  };
  const set = (name: string, v: string) => setValues((was) => ({ ...was, [name]: v }));

  return (
    <form
      className="issue-form run-form"
      onSubmit={(e) => {
        e.preventDefault();
        void start();
      }}
    >
      <h2>Run a workflow</h2>
      <label>
        <span>Workflow</span>
        <select value={id} onChange={(e) => setId(Number(e.target.value))}>
          {usable.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name} ({w.path.replace(/^\.github\/workflows\//, '')})
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>On branch</span>
        <select value={ref} onChange={(e) => setRef(e.target.value)}>
          {branches.map((b) => (
            <option key={b} value={b}>
              {b}
            </option>
          ))}
        </select>
      </label>
      {inputs === 'loading' ? (
        <div className="hint">Reading what it asks for…</div>
      ) : inputs === null ? (
        !problem && (
          <div className="msg">
            {wf?.name} has no manual trigger on <code>{ref}</code>. To start it by hand, its file needs <code>workflow_dispatch:</code> under <code>on:</code>, on that branch on GitHub.
          </div>
        )
      ) : (
        <>
          {!inputs.length && <div className="hint">It asks for nothing.</div>}
          {inputs.map((i) => (
            <label key={i.name} className={i.type === 'boolean' ? 'tick' : ''}>
              {i.type === 'boolean' ? (
                <input type="checkbox" checked={values[i.name] === 'true'} onChange={(e) => set(i.name, e.target.checked ? 'true' : 'false')} />
              ) : null}
              <span>
                {i.name}
                {i.required ? ' *' : ''}
                {i.about ? <span className="muted"> — {i.about}</span> : null}
              </span>
              {i.type === 'choice' && i.options?.length ? (
                <select value={values[i.name] ?? ''} onChange={(e) => set(i.name, e.target.value)}>
                  {i.options.map((x) => (
                    <option key={x} value={x}>
                      {x}
                    </option>
                  ))}
                </select>
              ) : i.type !== 'boolean' ? (
                <input type={i.type === 'number' ? 'number' : 'text'} value={values[i.name] ?? ''} onChange={(e) => set(i.name, e.target.value)} />
              ) : null}
            </label>
          ))}
        </>
      )}
      {problem && (
        <div className="msg error" role="alert">
          {problem}
        </div>
      )}
      <div className="row">
        <button type="submit" className="primary" disabled={!ready || busy || !!missing.length} title={missing.length ? `Fill in: ${missing.join(', ')}` : `Runs on GitHub, as ${wf?.name ?? 'the workflow'} is on ${ref} there`}>
          {busy ? 'Starting…' : 'Run workflow'}
        </button>
        <button type="button" className="ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
