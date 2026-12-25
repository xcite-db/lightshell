// The Backend tab: what the project keeps on XCiteDB, in the sandbox of a checkout or live. Live is
// only looked at; what changes it is Publish. Functions and rules are files that agents write, so
// this shows and tries them, and leaves changing them to where that is done.

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { BackendChange, BackendCheck, BackendFolder, BackendFn, BackendRun, BackendView, BackendWhere, ProjectView } from '../../server/src/protocol.ts';
import { askBackend, backendVersion, HOW_WORD, KIND_WORD, runNote, useBackend, type Backend } from './backendData.ts';
import { ago } from './Changes.tsx';
import { conn, useConn } from './conn.ts';
import { hub, useWant, type BackendWant } from './hub.ts';

type TabView = ProjectView['tabs'][number];
type Part = BackendWant['part'];
const PARTS: [Part, string][] = [
  ['data', 'Data'],
  ['people', 'People'],
  ['functions', 'Functions'],
  ['rules', 'Rules'],
];
/** What each tab shows, kept while other tabs are on screen. */
const kept = new Map<string, { part: Part; where: BackendWhere; pick: Partial<Record<Part, string>> }>();

const Empty = ({ children }: { children: ReactNode }) => <div className="bk-empty">{children}</div>;
const Problem = ({ text }: { text: string }) => (
  <div className="msg error" role="alert">
    {text}
  </div>
);

export function BackendPane({ proj, tab, onConnect }: { proj: string; tab: TabView; onConnect: () => void }) {
  const c = useConn();
  const dir = tab.cwd;
  const key = `${proj}#${tab.id}`;
  const st = useBackend(proj, dir);
  const [at, setAt] = useState(() => kept.get(key) ?? { part: 'data' as Part, where: 'sandbox' as BackendWhere, pick: {} });
  const go = (next: Partial<typeof at>) => {
    const v = { ...at, ...next };
    kept.set(key, v);
    setAt(v);
  };
  useWant<BackendWant>(key, (w) => go({ part: w.part, where: w.where ?? 'sandbox', pick: { ...at.pick, [w.part]: w.id } }));
  const [view, setView] = useState<BackendView | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const box = st?.box?.name;
  const where: BackendWhere = at.where === 'live' && st?.live ? 'live' : 'sandbox';
  const can = where === 'live' || !!box;
  const asked = useRef(0);
  const load = useCallback(async () => {
    const n = ++asked.current;
    const r = await askBackend(proj, dir, { q: 'view', where });
    if (n !== asked.current) return;
    setProblem(r.ok ? null : (r.error ?? 'XCiteDB did not answer.'));
    if (r.view) setView(r.view);
  }, [proj, dir, where]);
  const version = backendVersion(proj);
  useEffect(() => {
    setView(null);
    setProblem(null);
  }, [where, dir, box]);
  useEffect(() => {
    if (!can || c.status !== 'online') return;
    void load();
    const again = () => void load();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [load, can, box, version, c.status]);

  const make = async () => {
    setBusy('box');
    setProblem(null);
    const r = await askBackend(proj, dir, { q: 'box' });
    setBusy(null);
    if (!r.ok) setProblem(r.error ?? 'The sandbox could not be made.');
    setNote(r.note ?? null);
  };
  const apply = async () => {
    setBusy('apply');
    const r = await askBackend(proj, dir, { q: 'apply' });
    setBusy(null);
    if (!r.ok) return setProblem(r.error ?? 'The files could not be brought to the sandbox.');
    const n = r.changes?.length ?? 0;
    setNote(n ? `Brought ${n} ${n === 1 ? 'change' : 'changes'} from the files.` : 'The sandbox has everything in the files already.');
  };

  if (!st) return <div className="bk"><Empty>Looking at the backend…</Empty></div>;
  if (!st.connected)
    return (
      <div className="bk">
        <Empty>
          <h2>No backend yet</h2>
          <p>XCiteDB keeps your app's data, signs people in, and runs code for it.</p>
          <button className="primary" onClick={onConnect}>
            Connect to XCiteDB
          </button>
        </Empty>
      </div>
    );
  if (!can)
    return (
      <div className="bk">
        <Empty>
          <h2>Make a safe place to try things</h2>
          <p>
            A sandbox is a separate, empty copy of the backend for this checkout, with two made-up people in it. Nothing you or an agent do there reaches live data.
          </p>
          <p className="muted">The key that can change live data moves from the project's files to lightshell's own folder.</p>
          {problem && <Problem text={problem} />}
          <button className="primary" disabled={!!busy} onClick={() => void make()}>
            {busy ? 'Making it…' : 'Make a sandbox'}
          </button>
          {st.live && (
            <button className="link" onClick={() => go({ where: 'live' })}>
              Look at live data
            </button>
          )}
        </Empty>
      </div>
    );

  const pick = at.pick[at.part];
  const choose = (id: string | undefined) => go({ pick: { ...at.pick, [at.part]: id } });
  const common = { proj, dir, where, st };
  return (
    <div className="bk">
      <div className="bk-bar">
        <div className="seg" role="tablist" aria-label="Parts of the backend">
          {PARTS.map(([id, label]) => (
            <button key={id} role="tab" aria-selected={at.part === id} aria-pressed={at.part === id} onClick={() => go({ part: id })}>
              {label}
            </button>
          ))}
        </div>
        <span className="grow" />
        {where === 'sandbox' && (at.part === 'functions' || at.part === 'rules') && (
          <button className="ghost small" disabled={!!busy} title="Brings the functions and rules in this checkout's files to the sandbox" onClick={() => void apply()}>
            {busy === 'apply' ? 'Updating…' : 'Update from files'}
          </button>
        )}
        <button className="ghost small" title="Read it again" aria-label="Read it again" onClick={() => void load()}>
          ↻
        </button>
        {st.live && (
          <div className="seg" role="group" aria-label="Which data">
            <button aria-pressed={where === 'sandbox'} onClick={() => go({ where: 'sandbox' })}>
              Sandbox
            </button>
            <button className="live" aria-pressed={where === 'live'} title="The published app's data. It can be looked at here, not changed." onClick={() => go({ where: 'live' })}>
              Live
            </button>
          </div>
        )}
      </div>
      {where === 'live' && <div className="bk-live">Live data, to look at only. Publish is what changes functions and rules here.</div>}
      {st.box?.shared && where === 'sandbox' && <div className="bk-live quiet">This sandbox is shared with another checkout.</div>}
      {(problem || note) && (
        <div className="bk-said">
          {problem ? <Problem text={problem} /> : <span className="muted">{note}</span>}
          <button className="x" aria-label="Dismiss" onClick={() => (setProblem(null), setNote(null))}>
            ×
          </button>
        </div>
      )}
      {!view ? (
        !problem && <Empty>Reading…</Empty>
      ) : at.part === 'data' ? (
        <Data key={where + box + version} {...common} view={view} pick={pick} choose={choose} />
      ) : at.part === 'people' ? (
        <People {...common} view={view} />
      ) : at.part === 'functions' ? (
        <Functions {...common} view={view} pick={pick} choose={choose} reload={load} />
      ) : (
        <Rules {...common} view={view} pick={pick} version={version} />
      )}
    </div>
  );
}

interface Common {
  proj: string;
  dir: string;
  where: BackendWhere;
  st: Backend;
  view: BackendView;
}

/** Asking for something to be made: the way everything here comes to be. */
const ask = (dir: string, text: string, title: string, notes?: { title: string; text: string }[]) => hub.askClaude(text, { cwd: dir, title, notes });

// ---------- data ----------

function Folder({ f, depth, pick, choose, kids, open, toggle }: { f: BackendFolder; depth: number; pick?: string; choose: (id: string) => void; kids: Map<string, BackendFolder[]>; open: Set<string>; toggle: (f: BackendFolder) => void }) {
  const shown = open.has(f.path);
  return (
    <li>
      <button
        className={`bk-node${pick === f.path ? ' current' : ''}`}
        style={{ paddingLeft: 10 + depth * 14 }}
        aria-expanded={f.kids ? shown : undefined}
        onClick={() => {
          if (f.doc) choose(f.path);
          if (f.kids && (!f.doc || pick === f.path || !shown)) toggle(f);
        }}
      >
        <span className="caret" aria-hidden="true">
          {f.kids ? (shown ? '▾' : '▸') : ''}
        </span>
        {f.name}
      </button>
      {shown && (
        <ul>
          {(kids.get(f.path) ?? []).map((k) => (
            <Folder key={k.path} f={k} depth={depth + 1} pick={pick} choose={choose} kids={kids} open={open} toggle={toggle} />
          ))}
          {!kids.has(f.path) && <li className="muted bk-node">…</li>}
        </ul>
      )}
    </li>
  );
}

function Data({ proj, dir, where, view, pick, choose }: Common & { pick?: string; choose: (id: string | undefined) => void }) {
  const [kids, setKids] = useState(() => new Map<string, BackendFolder[]>());
  const [open, setOpen] = useState(() => new Set<string>());
  const [doc, setDoc] = useState<{ path: string; text?: string; error?: string } | null>(null);
  const read = async (path: string) => {
    const r = await askBackend(proj, dir, { q: 'folder', where, path });
    if (!r.ok) conn.fail(r.error ?? 'That folder could not be read.');
    setKids((m) => new Map(m).set(path, r.folders ?? []));
  };
  const toggle = (f: BackendFolder) => {
    const next = new Set(open);
    if (next.has(f.path)) next.delete(f.path);
    else {
      next.add(f.path);
      void read(f.path);
    }
    setOpen(next);
  };
  // The folders on the way to the document that is shown are open.
  useEffect(() => {
    if (!pick) return setDoc(null);
    const up = pick.split('/').slice(1, -1).map((_, i, all) => `/${all.slice(0, i + 1).join('/')}`);
    setOpen((o) => new Set([...o, ...up]));
    for (const p of up) if (!kids.has(p)) void read(p);
    let off = false;
    setDoc({ path: pick });
    void askBackend(proj, dir, { q: 'doc', where, path: pick }).then((r) => !off && setDoc({ path: pick, text: r.text, error: r.ok ? undefined : r.error }));
    return () => {
      off = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pick, where]);
  if (!view.folders.length)
    return (
      <Empty>
        <h2>No data yet</h2>
        <p>What your app saves shows up here.</p>
        {where === 'sandbox' && (
          <button className="ghost bordered" onClick={() => ask(dir, 'Add a few realistic examples of the data this app works with to the sandbox, so that I can see its pages filled.', 'Add example data')}>
            Ask for example data
          </button>
        )}
      </Empty>
    );
  return (
    <div className={`bk-two${pick ? ' picked' : ''}`}>
      <ul className="bk-list" aria-label="Data">
        {view.folders.map((f) => (
          <Folder key={f.path} f={f} depth={0} pick={pick} choose={choose} kids={kids} open={open} toggle={toggle} />
        ))}
      </ul>
      <div className="bk-one">
        {!doc ? (
          <Empty>Pick something on the left to see it.</Empty>
        ) : (
          <>
            <div className="bk-head">
              <button className="ghost small bk-back" onClick={() => choose(undefined)}>
                ← All
              </button>
              <h2>{doc.path}</h2>
              <span className="grow" />
              {doc.text !== undefined && where === 'sandbox' && (
                <button className="ghost bordered small" title="Writes a message about it for an agent, for you to finish and send" onClick={() => ask(dir, 'What I want: ', 'About some data', [{ title: doc.path, text: `The document ${doc.path} in the sandbox:\n\`\`\`json\n${doc.text!.slice(0, 8000)}\n\`\`\`` }])}>
                  Ask about this
                </button>
              )}
            </div>
            {doc.error ? <Problem text={doc.error} /> : <pre className="bk-doc">{doc.text ?? 'Reading…'}</pre>}
          </>
        )}
      </div>
    </div>
  );
}

// ---------- people ----------

function People({ view, where, st }: Common) {
  const mine = (p: BackendView['people'][number]) => where === 'sandbox' && st.box?.people.some((x) => x.email === p.email);
  if (!view.people.length) return <Empty>{where === 'live' ? 'Nobody has signed up yet.' : 'Nobody is here.'}</Empty>;
  return (
    <div className="bk-page">
      {where === 'sandbox' && <p className="muted">Made-up people to see the app as. They exist only in this sandbox.</p>}
      <ul className="bk-rows">
        {view.people.map((p) => (
          <li key={p.id}>
            <span className="bk-face" aria-hidden="true">
              {(p.name || '?')[0].toUpperCase()}
            </span>
            <div>
              <b>{p.name}</b>
              <span className="muted">
                {p.email}
                {p.seen ? ` · seen ${ago(Date.parse(p.seen))}` : ''}
              </span>
            </div>
            {mine(p) && (
              <button className="ghost bordered small" title={`Shows the Browser tab as ${p.name}, in a browser of their own`} onClick={() => hub.showAs(p.name)}>
                See the app as {p.name}
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------- functions ----------

function RunLine({ r, name, dir, input, fresh }: { r: BackendRun; name: string; dir: string; input?: string; fresh?: boolean }) {
  const [open, setOpen] = useState(!!fresh);
  return (
    <li className={r.ok ? '' : 'bad'}>
      <button className="bk-run" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="caret" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <b>{r.ok ? 'Worked' : 'Failed'}</b>
        <span className="muted">
          {[ago(r.at), r.who && `as ${r.who}`, r.ms !== undefined && `${r.ms} ms`].filter(Boolean).join(' · ')}
          {!open && r.error ? ` · ${r.error.split('\n')[0]}` : ''}
        </span>
      </button>
      {open && (
        <div className="bk-run-body">
          {r.error && <pre className="err">{r.error}</pre>}
          {r.logs.length > 0 ? (
            <pre>{r.logs.map((l) => `${new Date(l.at).toLocaleTimeString()}  ${l.level === 'info' ? '' : `${l.level}: `}${l.text}`).join('\n')}</pre>
          ) : (
            <span className="muted">It logged nothing.</span>
          )}
          {!r.ok && (
            <button className="ghost bordered small" title="Writes a message for an agent with the error and the log; nothing is sent until you send it" onClick={() => ask(dir, 'Find out why this fails and fix the cause.', `Fix ${name}`, [{ title: `${name} failed`, text: runNote(name, r, input) }])}>
              Fix this
            </button>
          )}
        </div>
      )}
    </li>
  );
}

const inputs = new Map<string, string>();

function OneFunction({ proj, dir, where, st, f, back, reload }: Omit<Common, 'view'> & { f: BackendFn; back: () => void; reload: () => Promise<void> }) {
  const [runs, setRuns] = useState<BackendRun[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [trying, setTrying] = useState(false);
  const [input, setInput] = useState(inputs.get(f.name) ?? '{}');
  const [person, setPerson] = useState(st.box?.people[0]?.name ?? '');
  const [got, setGot] = useState<{ text: string; run: BackendRun; input: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const read = useCallback(async () => {
    const r = await askBackend(proj, dir, { q: 'runs', where, name: f.name });
    if (r.ok) setRuns(r.runs ?? []);
    else setProblem(r.error ?? null);
  }, [proj, dir, where, f.name]);
  useEffect(() => void read(), [read, f.last, f.runs]);
  const run = async () => {
    setBusy(true);
    setProblem(null);
    const r = await askBackend(proj, dir, { q: 'try', name: f.name, input, person: person || undefined });
    setBusy(false);
    if (!r.ok || !r.runs) return setProblem(r.error ?? 'It could not be called.');
    setGot({ text: r.text ?? '', run: r.runs[0], input });
    void read();
    void reload();
  };
  return (
    <div className="bk-one">
      <div className="bk-head">
        <button className="ghost small bk-back" onClick={back}>
          ← All
        </button>
        <h2>{f.name}</h2>
        <span className="grow" />
        <button className="ghost small" onClick={() => conn.send({ type: 'fsReveal', proj, path: `xcitedb/control-plane/functions/${f.name}`, base: dir })}>
          Open its files
        </button>
        {where === 'sandbox' && !trying && (
          <button className="primary small" onClick={() => setTrying(true)}>
            Try it
          </button>
        )}
      </div>
      {f.about && <p>{f.about}</p>}
      {trying && (
        <form
          className="bk-try"
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
        >
          <label>
            Input, as JSON
            <textarea
              rows={Math.min(10, Math.max(3, input.split('\n').length))}
              value={input}
              spellCheck={false}
              onChange={(e) => {
                setInput(e.target.value);
                inputs.set(f.name, e.target.value);
              }}
            />
          </label>
          <div className="wk-row">
            <label className="bk-as">
              as{' '}
              <select value={person} onChange={(e) => setPerson(e.target.value)}>
                {st.box?.people.map((p) => <option key={p.name}>{p.name}</option>)}
                <option value="">somebody not signed in</option>
              </select>
            </label>
            <span className="grow" />
            <button className="primary small" disabled={busy}>
              {busy ? 'Running…' : 'Run'}
            </button>
          </div>
          {got && (
            <div aria-live="polite">
              {got.run.ok ? <pre className="bk-doc">{got.text || '(no answer)'}</pre> : null}
              <ul className="bk-runs">
                <RunLine key={got.run.at} r={got.run} name={f.name} dir={dir} input={got.input} fresh />
              </ul>
            </div>
          )}
        </form>
      )}
      {problem && <Problem text={problem} />}
      <h3>Latest runs</h3>
      {!runs ? (
        !problem && <div className="muted">Reading…</div>
      ) : runs.length ? (
        <ul className="bk-runs">
          {runs.map((r, i) => (
            <RunLine key={`${r.at}-${i}`} r={r} name={f.name} dir={dir} />
          ))}
        </ul>
      ) : (
        <div className="muted">It has not run yet.</div>
      )}
    </div>
  );
}

function Functions({ view, pick, choose, reload, ...rest }: Common & { pick?: string; choose: (id: string | undefined) => void; reload: () => Promise<void> }) {
  const f = view.functions.find((x) => x.name === pick);
  if (!view.functions.length && !view.jobs.length)
    return (
      <Empty>
        <h2>No functions yet</h2>
        <p>A function is code that runs on the backend: to check something, to work with data people may not touch themselves, or to call another service.</p>
        {rest.where === 'sandbox' && (
          <button className="ghost bordered" onClick={() => ask(rest.dir, 'Add a backend function that ', 'Add a function')}>
            Ask for one
          </button>
        )}
      </Empty>
    );
  return (
    <div className={`bk-two${f ? ' picked' : ''}`}>
      <ul className="bk-list" aria-label="Functions">
        {view.functions.map((x) => (
          <li key={x.name}>
            <button className={`bk-node tall${x === f ? ' current' : ''}`} onClick={() => choose(x.name)}>
              <span>{x.name}</span>
              <span className={x.failed ? 'bad' : 'muted'}>{x.failed ? `${x.failed} of ${x.runs} runs failed` : x.last ? `ran ${ago(x.last)}` : 'not run yet'}</span>
            </button>
          </li>
        ))}
        {view.jobs.length > 0 && <li className="bk-sub">Runs by itself</li>}
        {view.jobs.map((j) => (
          <li key={j.id} className="bk-job">
            {j.says}
          </li>
        ))}
      </ul>
      {f ? <OneFunction key={f.name + rest.where} {...rest} f={f} back={() => choose(undefined)} reload={reload} /> : <div className="bk-one"><Empty>Pick a function to try it, or to see how its runs went.</Empty></div>}
    </div>
  );
}

// ---------- rules ----------

const TAB_OF: Partial<Record<BackendChange['kind'], Part>> = { function: 'functions', rule: 'rules', job: 'functions' };
/** What of the backend is among changed files, in words, above the files themselves. */
export function BackendChanges({ changes, dir }: { changes: BackendChange[]; dir?: string }) {
  if (!changes.length) return null;
  return (
    <div className="bk-changes">
      <b>Backend</b>
      <ul>
        {changes.map((x) => (
          <li key={x.kind + x.name}>
            <button className="link" title="Show it in the Backend tab" disabled={!TAB_OF[x.kind] || x.how === 'removed'} onClick={() => hub.openBackend({ part: TAB_OF[x.kind]!, id: x.name }, dir)}>
              {x.kind === 'setting' && x.name === 'settings' ? 'Settings' : `${KIND_WORD[x.kind]} ${x.name}`}
            </button>{' '}
            <span className="muted">
              {HOW_WORD[x.how]}
              {x.says ? `: ${x.says}` : ''}
            </span>
            {x.risky && <span className="badge bad">open to everybody</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What the checks found, in the same shape wherever it is shown. */
export function Access({ check, dir, brief }: { check: BackendCheck; dir: string; brief?: boolean }) {
  const [all, setAll] = useState(!brief);
  const troubles = [...check.bad, ...check.look];
  return (
    <div className="bk-check">
      {check.bad.map((b) => (
        <div key={b} className="bk-find bad">
          <span aria-hidden="true">✕</span> <span>{b}</span>
        </div>
      ))}
      {check.look.map((b) => (
        <div key={b} className="bk-find warn">
          <span aria-hidden="true">?</span> <span>{b}</span>
        </div>
      ))}
      {!troubles.length && (
        <div className="bk-find ok">
          <span aria-hidden="true">✓</span> <span>Nobody can reach what is not theirs.</span>
        </div>
      )}
      <div className="wk-row">
        {brief && (
          <button className="link" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? 'Hide who can do what' : 'Who can do what'}
          </button>
        )}
        {troubles.length > 0 && (
          <button className="ghost bordered small" onClick={() => ask(dir, 'Correct the access rules so that only the right people can reach this. Then check again who can do what.', 'Fix the access rules', [{ title: 'What the access check found', text: troubles.map((t) => `- ${t}`).join('\n') }])}>
            Fix this
          </button>
        )}
      </div>
      {all && (
        <table>
          <thead>
            <tr>
              <th>Data</th>
              <th>Not signed in</th>
              <th>Another signed-in person</th>
            </tr>
          </thead>
          <tbody>
            {check.rows.map((r) => (
              <tr key={r.path}>
                <td>
                  <code>{r.path}</code>
                </td>
                <td>{r.visitor}</td>
                <td>{r.other}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Rules({ proj, dir, where, view, pick, version }: Common & { pick?: string; version: number }) {
  const [check, setCheck] = useState<BackendCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // What was found before the rules changed says nothing any more.
  useEffect(() => setCheck(null), [version, where, dir]);
  const at = useRef<HTMLLIElement>(null);
  useEffect(() => at.current?.scrollIntoView({ block: 'center' }), [pick]);
  const run = async () => {
    setBusy(true);
    const r = await askBackend(proj, dir, { q: 'check' });
    setBusy(false);
    setProblem(r.ok ? null : (r.error ?? 'It could not be checked.'));
    if (r.check) setCheck(r.check);
  };
  const own = view.rules.filter((r) => !r.builtIn);
  const rest = view.rules.filter((r) => r.builtIn);
  const line = (r: BackendView['rules'][number]) => (
    <li key={r.id} ref={r.id === pick ? at : undefined} className={r.id === pick ? 'current' : ''}>
      <details>
        <summary>
          {r.says}
          {r.risky && <span className="badge bad">open to everybody</span>}
        </summary>
        <div className="muted">{r.id}</div>
        <pre className="bk-doc">{r.detail}</pre>
      </details>
    </li>
  );
  return (
    <div className="bk-page">
      {where === 'sandbox' && (
        <section>
          <div className="wk-row">
            <h3>Is it safe?</h3>
            <span className="grow" />
            <button className={`${check ? 'ghost bordered' : 'primary'} small`} disabled={busy} title="Tries to read, change and delete data as somebody who is not signed in and as another person" onClick={() => void run()}>
              {busy ? 'Checking…' : check ? 'Check again' : 'Check who can do what'}
            </button>
          </div>
          {problem && <Problem text={problem} />}
          {check && <Access check={check} dir={dir} />}
        </section>
      )}
      <section>
        <div className="wk-row">
          <h3>Rules of this app</h3>
          <span className="grow" />
          {where === 'sandbox' && (
            <button className="ghost small" title="Writes a message for an agent, for you to finish and send" onClick={() => ask(dir, 'Change the access rules so that ', 'Change the access rules')}>
              Ask for a change
            </button>
          )}
        </div>
        {own.length ? <ul className="bk-rules">{own.map(line)}</ul> : <p className="muted">None yet. Until there are, signed-in people reach only their own private space.</p>}
      </section>
      {rest.length > 0 && (
        <details open={rest.some((r) => r.id === pick) || undefined}>
          <summary className="muted">{rest.length} rules built into XCiteDB</summary>
          <ul className="bk-rules">{rest.map(line)}</ul>
        </details>
      )}
    </div>
  );
}
