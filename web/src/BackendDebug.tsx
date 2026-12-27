// The parts of the Backend tab for finding and fixing: what went wrong and why, calls that are kept
// as tests, what other services answer in them, and earlier versions of a function.

import { useCallback, useEffect, useState } from 'react';
import { readValue, setValue } from '../../server/src/jsontext.ts';
import type { BackendAct, BackendCallResult, BackendCalls, BackendVersion, BackendWhere, BackendWhy, BackendWrong, CpDiff } from '../../server/src/protocol.ts';
import { askAgent, Lines, Problem, type PartProps } from './BackendPart.tsx';
import { askBackend } from './backendData.ts';
import { ago, DiffView } from './Changes.tsx';
import { conn } from './conn.ts';
import type { BackendWant } from './hub.ts';

type Go = (to: BackendWant) => void;
const times = (n: number) => (n > 1 ? `${n} times` : '');
const logText = (logs: BackendWrong['logs']) => logs.map((l) => `${new Date(l.at).toLocaleTimeString()}  ${l.level === 'info' ? '' : `${l.level}: `}${l.text}`).join('\n');
export const Where = ({ where, pick, st }: { where: BackendWhere; pick: (w: BackendWhere) => void; st: PartProps['st'] }) =>
  st.box && st.live ? (
    <div className="seg" role="group" aria-label="Where">
      {(['sandbox', 'live'] as const).map((w) => (
        <button key={w} type="button" aria-pressed={w === where} onClick={() => pick(w)}>
          {w === 'live' ? 'Live' : 'Sandbox'}
        </button>
      ))}
    </div>
  ) : null;
/** What a call of a function was last given, for the form that calls it. */
export const calledWith = new Map<string, { input?: string; person?: string }>();

// ---------- why ----------

export function Because({ why, open }: { why: BackendWhy; open: Go }) {
  return (
    <div className={`bk-find ${why.allowed ? 'ok' : 'bad'}`}>
      <span aria-hidden="true">{why.allowed ? '✓' : '✕'}</span>
      <div>
        {why.says}
        {why.rule && <small className="muted">“{why.rule}”</small>}
        {why.id && (
          <button className="link" onClick={() => open({ id: why.id })}>
            {why.id.startsWith('policy/') ? `Open the rule ${why.name}` : 'Open that setting'}
          </button>
        )}
      </div>
    </div>
  );
}

const ACT_WORD: [BackendAct, string][] = [
  ['read', 'read'],
  ['write', 'change'],
  ['delete', 'delete'],
  ['list', 'list'],
];
/** One question about access, answered with the rule that decides. */
export function AskWhy({ proj, dir, st, open }: PartProps & { open: Go }) {
  const [where, setWhere] = useState<BackendWhere>(st.box ? 'sandbox' : 'live');
  const [person, setPerson] = useState(st.box?.people[0]?.name ?? '');
  const [email, setEmail] = useState('');
  const [action, setAction] = useState<BackendAct>('read');
  const [path, setPath] = useState('');
  const [why, setWhy] = useState<BackendWhy | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ask = async () => {
    setBusy(true);
    const r = await askBackend(proj, dir, { q: 'why', where, person: (where === 'live' ? email.trim() : person) || undefined, action, path: path.trim() });
    setBusy(false);
    setWhy(r.why ?? null);
    setProblem(r.ok ? null : (r.error ?? 'It could not be found out.'));
  };
  return (
    <form
      className="bk-try"
      onSubmit={(e) => {
        e.preventDefault();
        void ask();
      }}
    >
      <div className="wk-row">
        <h3>Ask about one case</h3>
        <span className="grow" />
        <Where where={where} pick={(w) => (setWhere(w), setWhy(null))} st={st} />
      </div>
      <div className="wk-row bk-ask">
        May
        {where === 'live' ? (
          <input value={email} placeholder="visitor, or an email address" aria-label="Who" autoComplete="off" onChange={(e) => setEmail(e.target.value)} />
        ) : (
          <select value={person} aria-label="Who" onChange={(e) => setPerson(e.target.value)}>
            {st.box?.people.map((p) => <option key={p.name}>{p.name}</option>)}
            <option value="">somebody not signed in</option>
          </select>
        )}
        <select value={action} aria-label="Do what" onChange={(e) => setAction(e.target.value as BackendAct)}>
          {ACT_WORD.map(([id, word]) => (
            <option key={id} value={id}>
              {word}
            </option>
          ))}
        </select>
        <input className="grow" value={path} placeholder="/posts/1" aria-label="The place of the data" spellCheck={false} onChange={(e) => setPath(e.target.value)} />
        <button className="ghost bordered small" disabled={busy || !path.trim()}>
          {busy ? 'Looking…' : 'Ask'}
        </button>
      </div>
      {problem && <Problem text={problem} />}
      {why && <Because why={why} open={open} />}
    </form>
  );
}

// ---------- what went wrong ----------

const title = (w: BackendWrong) => (w.kind === 'run' ? `${w.what} failed` : w.kind === 'refused' ? `Refused: ${w.what}` : `Error: ${w.what}`);
const wrongNote = (w: BackendWrong, where: BackendWhere, why?: BackendWhy) =>
  [
    `${title(w)}, ${where === 'live' ? 'in the live app' : 'in the sandbox'}${w.who ? `, for ${w.who.includes('@') ? 'a signed-in person' : w.who}` : ''}${w.count > 1 ? `, ${w.count} times` : ''}.`,
    w.text,
    w.reason ? `Reason given: ${w.reason}` : '',
    w.fix ? `What XCiteDB says would help: ${w.fix}` : '',
    why ? why.says : '',
    w.input ? `Input:\n${w.input}` : '',
    w.logs.length ? `It logged:\n${w.logs.map((l) => `[${l.level}] ${l.text}`).join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n')
    // Who it was is nobody's business but the user's.
    .replaceAll(w.who?.includes('@') ? w.who : '\0', 'a signed-in person');

function WrongLine({ w, where, p, open: go }: { w: BackendWrong; where: BackendWhere; p: PartProps; open: Go }) {
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState<BackendWhy | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ask = async () => {
    setBusy(true);
    const r = await askBackend(p.proj, p.dir, { q: 'why', where, person: w.whoId, path: w.path!, action: w.action ?? 'read', reason: w.reason });
    setBusy(false);
    setWhy(r.why ?? null);
    setProblem(r.ok ? null : (r.error ?? 'It could not be found out.'));
  };
  const again = () => {
    calledWith.set(w.fn!, { ...calledWith.get(w.fn!), ...(w.input ? { input: w.input } : {}), person: where === 'live' ? (w.who ?? '') : (w.who ?? calledWith.get(w.fn!)?.person) });
    go({ id: `function/${w.fn}`, view: where === 'live' ? 'liveRuns' : 'runs' });
  };
  return (
    <li className="bad">
      <button className="bk-run" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <b>{title(w)}</b>
        <span className="muted">{[times(w.count), ago(w.at), w.who && `as ${w.who}`, !open && w.text.split('\n')[0]].filter(Boolean).join(' · ')}</span>
      </button>
      {open && (
        <div className="bk-run-body">
          <pre className="err">{w.text}</pre>
          {w.fix && <span className="muted">{w.fix}</span>}
          {w.input && (
            <details>
              <summary className="muted">What it was called with</summary>
              <pre>{w.input}</pre>
            </details>
          )}
          {w.logs.length > 0 ? <pre>{logText(w.logs)}</pre> : w.kind === 'run' && <span className="muted">It logged nothing.</span>}
          {why && <Because why={why} open={go} />}
          {problem && <Problem text={problem} />}
          <div className="wk-row">
            {w.kind === 'refused' && w.path && !why && (
              <button className="ghost bordered small" disabled={busy} onClick={() => void ask()}>
                {busy ? 'Looking…' : 'Why?'}
              </button>
            )}
            <button className="ghost bordered small" title="Writes a message for an agent with all of this; nothing is sent until you send it" onClick={() => askAgent(p.dir, 'Find out why this goes wrong and fix the cause.', `Fix: ${title(w)}`, [{ title: title(w), text: wrongNote(w, where, why ?? undefined) }])}>
              Fix this
            </button>
            {w.kind === 'run' && (
              <button className="ghost small" onClick={again}>
                {where === 'live' ? 'Run it on a copy of live…' : 'Try it again…'}
              </button>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

export function Wrong({ open, where: wanted, ...p }: PartProps & { open: Go; where?: BackendWhere }) {
  const { proj, dir, st, version, back } = p;
  const [where, setWhere] = useState<BackendWhere>(st.box && (wanted ?? 'sandbox') === 'sandbox' ? 'sandbox' : st.live ? 'live' : 'sandbox');
  const [list, setList] = useState<BackendWrong[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(async () => {
    const r = await askBackend(proj, dir, { q: 'wrong', where });
    setProblem(r.ok ? null : (r.error ?? 'It could not be read.'));
    if (r.wrong) setList(r.wrong);
  }, [proj, dir, where]);
  useEffect(() => {
    let off = false;
    setList(null);
    void askBackend(proj, dir, { q: 'wrong', where }).then((r) => {
      if (off) return;
      setProblem(r.ok ? null : (r.error ?? 'It could not be read.'));
      setList(r.wrong ?? []);
    });
    return () => {
      off = true;
    };
  }, [proj, dir, where, version]);
  return (
    <div className="bk-one">
      <div className="bk-head">
        <button className="ghost small bk-back" onClick={back}>
          ← All
        </button>
        <h2>What went wrong</h2>
        <span className="grow" />
        <Where where={where} pick={setWhere} st={st} />
        <button className="ghost small" title="Look again" aria-label="Look again" onClick={() => void load()}>
          ↻
        </button>
      </div>
      <p className="muted">Functions that failed and requests that were refused in the last seven days, {where === 'live' ? 'in the live app' : 'in the sandbox'}.</p>
      {problem && <Problem text={problem} />}
      {!list ? (
        <div className="muted">Reading…</div>
      ) : list.length ? (
        <ul className="bk-runs">
          {list.map((w) => (
            <WrongLine key={`${where} ${w.key}`} w={w} where={where} p={p} open={open} />
          ))}
        </ul>
      ) : (
        !problem && <p>Nothing went wrong.</p>
      )}
    </div>
  );
}

// ---------- keeping a call ----------

/** Turns a call that was just tried in the sandbox into a test. */
export function Keep({ proj, dir, fn, input, person, failed, done }: { proj: string; dir: string; fn: string; input: string; person?: string; failed: boolean; done: (note?: string) => void }) {
  const [name, setName] = useState('');
  const [expect, setExpect] = useState<'answer' | 'works' | 'fails'>(failed ? 'fails' : 'answer');
  const [needs, setNeeds] = useState<string[]>([]);
  const [outside, setOutside] = useState('');
  const [have, setHave] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => void askBackend(proj, dir, { q: 'calls' }).then((r) => setHave((r.calls?.profiles ?? []).map((p) => p.name))), [proj, dir]);
  const keep = async () => {
    setBusy(true);
    setProblem(null);
    const r = await askBackend(proj, dir, { q: 'keepCall', name, fn, person, input, needs, outside: outside || undefined, expect });
    setBusy(false);
    if (!r.ok) return setProblem(r.error ?? 'It could not be kept.');
    done(r.note);
  };
  return (
    <div className="bk-keep">
      <label>
        What should happen, in a few words
        <input autoFocus value={name} placeholder="A note can be saved" onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        It is right when it
        <select value={expect} onChange={(e) => setExpect(e.target.value as typeof expect)}>
          <option value="answer">gives this answer, apart from what differs each time</option>
          <option value="works">works, whatever it answers</option>
          <option value="fails">fails with this error</option>
        </select>
      </label>
      <label>
        Data of the sandbox it needs, one path on each line
        <Lines value={needs.length ? needs : undefined} usual="none: a test begins with no data" set={(l) => setNeeds(l ?? [])} />
      </label>
      {have.length > 0 && (
        <label>
          Other services
          <select value={outside} onChange={(e) => setOutside(e.target.value)}>
            <option value="">nothing is sent to them</option>
            {have.map((p) => (
              <option key={p} value={p}>
                answer as {p} says
              </option>
            ))}
          </select>
        </label>
      )}
      {problem && <Problem text={problem} />}
      <div className="wk-row">
        <button type="button" className="primary small" disabled={busy || !name.trim()} onClick={() => void keep()}>
          {busy ? 'Trying it twice…' : 'Keep as a test'}
        </button>
        <button type="button" className="ghost small" onClick={() => done()}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// ---------- tests ----------

const results = new Map<string, Map<string, BackendCallResult>>();
const ON_LIVE = { same: 'ready to use', other: 'live has another version', none: 'not on live yet', unknown: '' };

export function Tests({ proj, dir, st, version, back, open, base }: PartProps & { open: Go; base?: string }) {
  const [all, setAll] = useState<BackendCalls | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [sure, setSure] = useState<string | null>(null);
  const [, redraw] = useState(0);
  const came = results.get(dir) ?? new Map<string, BackendCallResult>();
  useEffect(() => {
    let off = false;
    void askBackend(proj, dir, { q: 'calls' }).then((r) => {
      if (off) return;
      setProblem(r.ok ? null : (r.error ?? 'The tests could not be read.'));
      if (r.calls) setAll(r.calls);
    });
    return () => {
      off = true;
    };
  }, [proj, dir, version]);
  const run = async (what: string, ids?: string[], record?: boolean) => {
    setBusy(what);
    setProblem(null);
    setSure(null);
    const r = await askBackend(proj, dir, { q: 'runCalls', ids, record });
    // The files may have changed since they were read.
    const now = await askBackend(proj, dir, { q: 'calls' });
    setBusy(null);
    if (now.calls) setAll(now.calls);
    if (!r.ok) return setProblem(r.error ?? 'They could not be run.');
    results.set(dir, new Map([...(ids ? came : []), ...(r.results ?? []).map((x): [string, BackendCallResult] => [x.id, x])]));
    redraw((n) => n + 1);
  };
  const act = async (ask: Parameters<typeof askBackend>[2]) => {
    setBusy('act');
    setSure(null);
    const r = await askBackend(proj, dir, ask);
    setBusy(null);
    setProblem(r.ok ? null : (r.error ?? 'It did not work.'));
    if (r.calls) setAll(r.calls);
  };
  const makeUp = async () => {
    const names = new Set(all!.profiles.map((p) => p.name));
    let name = 'made-up';
    for (let i = 2; names.has(name); i++) name = `made-up-${i}`;
    const outbound = Object.fromEntries([...all!.hosts.map((h) => [h, { mode: 'mock', mock: { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' } }]), ['*', { mode: 'deny' }]]);
    const r = await askBackend(proj, dir, { q: 'savePart', path: `${base ?? 'xcitedb'}/control-plane/profiles/${name}.json`, text: `${JSON.stringify({ description: 'What other services answer in tests', outbound, secrets: { '*': 'stub' } }, null, 2)}\n`, hash: '' });
    if (!r.ok) return setProblem(r.error ?? 'It could not be made.');
    open({ id: `profile/${name}` });
  };
  const calls = all?.calls ?? [];
  const bad = calls.filter((c) => came.get(c.id)?.ok === false).length;
  const ran = calls.filter((c) => came.has(c.id)).length;
  return (
    <div className="bk-one bk-status">
      <div className="bk-head">
        <button className="ghost small bk-back" onClick={back}>
          ← All
        </button>
        <h2>Tests</h2>
        {ran > 0 && <span className={bad ? 'bad' : 'ok'}>{bad ? `${bad} of ${ran} failed` : `${ran === 1 ? 'It is' : `All ${ran} are`} as expected`}</span>}
        <span className="grow" />
        {calls.length > 0 && st.live && (
          <button className="primary small" disabled={!!busy} onClick={() => void run('all')}>
            {busy === 'all' ? 'Running…' : 'Run all'}
          </button>
        )}
      </div>
      {problem && <Problem text={problem} />}
      {!st.live && <p className="muted">lightshell needs the live key of this project to run tests, as XCiteDB makes the sessions for them with it. You can give it one under “What is deployed”.</p>}
      {!all ? (
        !problem && <div className="muted">Reading…</div>
      ) : calls.length ? (
        <>
          <p className="muted">Calls of your functions, with what should come of them. Each runs against your files as they are now, in a session of its own that begins empty. The sandbox and live are not touched.</p>
          <ul className="bk-runs">
            {calls.map((c) => (
              <TestLine key={c.id} c={c} r={came.get(c.id)} busy={busy} canRun={!!st.live} run={() => void run(c.id, [c.id])} drop={() => void act({ q: 'dropCall', id: c.id })} proj={proj} dir={dir} open={open} />
            ))}
          </ul>
        </>
      ) : (
        <section>
          <p>A test is a call of a function, with what should come of it. Try a function and press “Keep as a test”, or have an agent write some. Publishing runs them first.</p>
          <button className="ghost bordered small" onClick={() => askAgent(dir, 'Write tests for the backend functions as kept calls in xcitedb/calls: for each function what should work, and what must be refused. Then run them.', 'Write backend tests')}>
            Ask for tests
          </button>
        </section>
      )}
      {all && (all.hosts.length > 0 || all.profiles.length > 0 || all.recorded.length > 0) && (
        <section>
          <h3>Other services</h3>
          <p className="muted">
            Nothing is sent to other services in a test{all.hosts.length ? `, such as ${all.hosts.slice(0, 4).join(', ')}` : ''}. A set of made-up answers can stand in for them.
          </p>
          <ul className="bk-rows bk-wide">
            {all.profiles.map((p) => (
              <li key={p.name}>
                <div>
                  <button className="link" onClick={() => open({ id: `profile/${p.name}` })}>
                    {p.name}
                  </button>
                  <span className="muted">{ON_LIVE[p.live]}</span>
                </div>
                {(p.live === 'none' || p.live === 'other') && (
                  <button className="ghost bordered small" disabled={!!busy} title="XCiteDB takes them from the live project. They change nothing there: only a session that asks for them uses them" onClick={() => void act({ q: 'putProfile', name: p.name })}>
                    Put it on live
                  </button>
                )}
              </li>
            ))}
            {all.recorded.map((r) => (
              <li key={r.plugin}>
                <div>
                  <span>Plugin {r.plugin}</span>
                  <span className="muted">{r.count ? `${r.count} recorded answer${r.count === 1 ? '' : 's'}, which tests use` : 'no recorded answers, so tests that need it fail'}</span>
                </div>
              </li>
            ))}
          </ul>
          <div className="wk-row">
            {all.hosts.length > 0 && (
              <button className="ghost bordered small" onClick={() => void makeUp()}>
                New set of made-up answers
              </button>
            )}
            {all.recorded.length > 0 && calls.length > 0 && st.live && (
              <button className="ghost bordered small" disabled={!!busy} onClick={() => setSure('record')}>
                {busy === 'record' ? 'Recording…' : 'Record what plugins answer…'}
              </button>
            )}
            {all.recorded.some((r) => r.count) && (
              <button className="ghost small" disabled={!!busy} onClick={() => setSure('forget')}>
                Forget the recorded answers…
              </button>
            )}
          </div>
          {sure === 'record' && <Sure text="This runs all tests with the project's real secrets, and really asks the plugins and other services. That may cost money. No mail is sent." yes="Record" go={() => void run('record', undefined, true)} no={() => setSure(null)} />}
          {sure === 'forget' && <Sure text="Tests that use them fail until they are recorded again." yes="Forget them" go={() => void act({ q: 'forgetAnswers' })} no={() => setSure(null)} />}
        </section>
      )}
    </div>
  );
}

const Sure = ({ text, yes, go, no }: { text: string; yes: string; go: () => void; no: () => void }) => (
  <div className="bk-sure" role="alert">
    <span>{text}</span>
    <button className="primary small" onClick={go}>
      {yes}
    </button>
    <button className="ghost small" onClick={no}>
      Cancel
    </button>
  </div>
);

function TestLine({ c, r, busy, canRun, run, drop, proj, dir, open: go }: { c: BackendCalls['calls'][number]; r?: BackendCallResult; busy: string | null; canRun: boolean; run: () => void; drop: () => void; proj: string; dir: string; open: Go }) {
  const [open, setOpen] = useState(false);
  const [sure, setSure] = useState(false);
  const bad = !!c.problem || r?.ok === false;
  const why = c.problem ?? r?.why;
  return (
    <li className={bad ? 'bad' : ''}>
      <button className="bk-run" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <span className={`bk-mark ${bad ? 'bad' : r ? 'ok' : ''}`} aria-label={bad ? 'Failed' : r ? 'As expected' : 'Not run yet'}>
          {bad ? '✕' : r ? '✓' : '·'}
        </span>
        <b>{c.name}</b>
        <span className="muted">{[c.fn, bad ? why?.split('\n')[0] : c.expects].filter(Boolean).join(' · ')}</span>
      </button>
      {open && (
        <div className="bk-run-body">
          {why && <pre className="err">{why}</pre>}
          {!c.problem && (
            <span className="muted">
              {c.as ?? 'Somebody not signed in'} calls <button className="link" onClick={() => go({ id: `function/${c.fn}` })}>{c.fn}</button>, and it {c.expects}.{c.outside ? ` Other services answer as ${c.outside} says.` : ''}
            </span>
          )}
          {c.input && c.input !== '{}' && <pre>{c.input}</pre>}
          {r?.got && !why?.includes(r.got) && (
            <>
              <span className="muted">It gave</span>
              <pre>{r.got}</pre>
            </>
          )}
          {!!r?.logs.length && <pre>{logText(r.logs)}</pre>}
          <div className="wk-row">
            {canRun && !c.problem && (
              <button className="ghost bordered small" disabled={!!busy} onClick={run}>
                {busy === c.id ? 'Running…' : 'Run'}
              </button>
            )}
            {bad && (
              <button
                className="ghost bordered small"
                onClick={() => askAgent(dir, 'This backend test fails. Find out whether the function or the test is wrong, and put that right.', `Fix: ${c.name}`, [{ title: `${c.name} fails`, text: [`The test “${c.name}” of ${c.fn}, in ${c.file}, fails.`, why, `Called with:\n${c.input}`, r?.got && `It gave:\n${r.got}`, r?.logs.length ? `It logged:\n${r.logs.map((l) => `[${l.level}] ${l.text}`).join('\n')}` : ''].filter(Boolean).join('\n') }])}
              >
                Fix this
              </button>
            )}
            <button className="ghost small" onClick={() => conn.send({ type: 'fsReveal', proj, path: c.file, base: dir })}>
              Open the file
            </button>
            {!c.id.endsWith('/') && (
              <button className="ghost small" onClick={() => setSure(true)}>
                Remove…
              </button>
            )}
          </div>
          {sure && <Sure text="It is taken out of the file. Git can bring it back if it was committed." yes="Remove it" go={drop} no={() => setSure(false)} />}
        </div>
      )}
    </li>
  );
}

// ---------- what other services answer ----------

type Out = { mode?: string; mock?: { status?: number; headers?: Record<string, string>; body?: string } };
/** The form of a profile: what each host does in a test. */
export function ProfileForm({ text, yaml, onChange }: { text: string; yaml: boolean; onChange: (t: string) => void }) {
  const [host, setHost] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  let v: { outbound?: Record<string, Out>; secrets?: Record<string, string> };
  try {
    v = (readValue(text, yaml) ?? {}) as typeof v;
  } catch (err) {
    return <Problem text={`The file cannot be read as it is: ${(err as Error).message.split('\n')[0]} Put it right in the file itself.`} />;
  }
  const set = (path: string[], value: unknown) => {
    try {
      onChange(setValue(text, path, value, yaml));
      setProblem(null);
    } catch (err) {
      setProblem((err as Error).message);
    }
  };
  const out = v.outbound ?? {};
  const hosts = Object.keys(out).filter((h) => h !== '*');
  const MODES: [string, string][] = [
    ['mock', 'gives a made-up answer'],
    ['deny', 'is refused'],
    ['real', 'is really asked'],
  ];
  const mode = (h: string, m: string) => set(['outbound', h], m === 'mock' ? { mode: 'mock', mock: out[h]?.mock ?? { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' } } : { mode: m });
  return (
    <div className="bk-form">
      {hosts.map((h) => (
        <div key={h} className="bk-host">
          <div className="wk-row">
            <code>{h}</code>
            <span className="grow" />
            <select value={out[h]?.mode ?? 'deny'} aria-label={`What ${h} does`} onChange={(e) => mode(h, e.target.value)}>
              {MODES.map(([id, word]) => (
                <option key={id} value={id}>
                  {word}
                </option>
              ))}
            </select>
            <button type="button" className="x" aria-label={`Remove ${h}`} onClick={() => set(['outbound', h], undefined)}>
              ×
            </button>
          </div>
          {out[h]?.mode === 'mock' && (
            <div className="bk-mock">
              <input type="number" aria-label="Status" title="Status" value={out[h].mock?.status ?? 200} onChange={(e) => set(['outbound', h, 'mock', 'status'], Number(e.target.value))} />
              <textarea aria-label={`What ${h} answers`} rows={Math.min(12, Math.max(2, (out[h].mock?.body ?? '').split('\n').length))} value={out[h].mock?.body ?? ''} spellCheck={false} onChange={(e) => set(['outbound', h, 'mock', 'body'], e.target.value)} />
            </div>
          )}
        </div>
      ))}
      <div className="bk-host wk-row">
        <input value={host} placeholder="api.example.com" aria-label="Another host" spellCheck={false} onChange={(e) => setHost(e.target.value)} />
        <button
          type="button"
          className="ghost bordered small"
          disabled={!/^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+$/i.test(host.trim()) || host.trim().toLowerCase() in out}
          onClick={() => {
            mode(host.trim().toLowerCase(), 'mock');
            setHost('');
          }}
        >
          Add a host
        </button>
      </div>
      <label>
        <span>Every other host</span>
        <select value={out['*']?.mode ?? 'deny'} onChange={(e) => mode('*', e.target.value)}>
          <option value="deny">is refused</option>
          <option value="real">is really asked</option>
          {out['*']?.mode === 'mock' && <option value="mock">gives a made-up answer</option>}
        </select>
      </label>
      <label>
        <span>
          Secrets
          <small>For a service that is really asked, the real ones are needed.</small>
        </span>
        <select value={v.secrets?.['*'] ?? 'stub'} onChange={(e) => set(['secrets', '*'], e.target.value)}>
          <option value="stub">are made up</option>
          <option value="real">are the real ones</option>
          {v.secrets?.['*'] === 'test' && <option value="test">are those meant for tests</option>}
        </select>
      </label>
      {problem && <Problem text={problem} />}
    </div>
  );
}

// ---------- versions ----------

export function Versions({ proj, dir, st, version, name, places }: PartProps & { name: string; places: BackendWhere[] }) {
  const [where, setWhere] = useState<BackendWhere>(places[0]);
  const [list, setList] = useState<BackendVersion[] | null>(null);
  const [diff, setDiff] = useState<{ n: number; diff?: CpDiff } | null>(null);
  const [sure, setSure] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [went, setWent] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let off = false;
    setDiff(null);
    setSure(null);
    void askBackend(proj, dir, { q: 'versions', where, name }).then((r) => {
      if (off) return;
      setProblem(r.ok ? null : (r.error ?? 'Its versions could not be read.'));
      setList(r.versions ?? null);
    });
    return () => {
      off = true;
    };
  }, [proj, dir, where, name, version]);
  const compare = async (n: number) => {
    if (diff?.n === n) return setDiff(null);
    setDiff({ n });
    const r = await askBackend(proj, dir, { q: 'versionDiff', where, name, n });
    setDiff((d) => (d?.n === n ? { n, diff: r.diff ?? { files: [], take: false, note: r.error } } : d));
  };
  const go = async (n: number) => {
    setBusy(true);
    const r = await askBackend(proj, dir, { q: 'goBack', where, name, n });
    setBusy(false);
    setSure(null);
    setProblem(r.ok ? null : (r.error ?? 'It did not work.'));
    if (r.versions) (setList(r.versions), setWent(n));
  };
  const active = list?.find((v) => v.active);
  const place = where === 'live' ? 'live' : 'the sandbox';
  return (
    <div className="bk-differs">
      <div className="wk-row">
        <span className="muted">XCiteDB keeps the code of the last deploys. Going back changes what runs right away, and not your files.</span>
        <span className="grow" />
        {places.length > 1 && <Where where={where} pick={(w) => (setWhere(w), setList(null), setWent(null))} st={st} />}
      </div>
      {problem && <Problem text={problem} />}
      {went !== null && !active?.mine && (
        <div className="bk-live">
          Version {went} runs in {place} now. The next deploy brings the code of your files again. To keep the old code, take it into your files under “Differences”.
        </div>
      )}
      {!list && !problem && <div className="muted">Reading…</div>}
      <ul className="bk-rows bk-wide">
        {list?.map((v) => (
          <li key={v.n}>
            <div>
              <span>
                Version {v.n} {v.active && <b className="ok">runs now</b>}
              </span>
              <span className="muted">{[v.mine && 'the same as your files', v.at && `first deployed ${ago(v.at)}`].filter(Boolean).join(', ')}</span>
            </div>
            {!v.active && (
              <>
                <button className="ghost small" aria-expanded={diff?.n === v.n} onClick={() => void compare(v.n)}>
                  What differs
                </button>
                <button className="ghost bordered small" disabled={busy} onClick={() => (where === 'live' ? setSure(v.n) : void go(v.n))}>
                  {active && v.n > active.n ? 'Run this one' : 'Go back to it'}{where === 'live' ? '…' : ''}
                </button>
              </>
            )}
            {sure === v.n && <Sure text={`People who use the app get version ${v.n} of ${name} at once.`} yes="Do it" go={() => void go(v.n)} no={() => setSure(null)} />}
            {diff?.n === v.n && (
              <div className="bk-whole">
                {!diff.diff && <span className="muted">Comparing…</span>}
                {diff.diff?.note && <span className="muted">{diff.diff.note}</span>}
                {diff.diff?.files.map((f) => (
                  <div key={f.name}>
                    <div className="muted">− what runs now, + version {v.n}</div>
                    <DiffView text={f.diff} file={f.name} />
                  </div>
                ))}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
