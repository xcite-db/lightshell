// The Backend tab: what the project's backend on XCiteDB is made of, and what of it is deployed. The
// files of the checkout are what counts; the sandbox and live are shown as they stand against them.
// What is changed here is changed in the files, and a deploy brings them to a server.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { BackendChange, BackendCheck, BackendWhere, CpArea, CpItem, CpStand, CpView, ProjectView } from '../../server/src/protocol.ts';
import { askAgent, OnePart, Problem, Secrets, STAND, unsaved, type PartProps } from './BackendPart.tsx';
import { AskWhy, Tests, Wrong } from './BackendDebug.tsx';
import { askBackend, backendVersion, HOW_WORD, KIND_WORD, useBackend } from './backendData.ts';
import { ago } from './Changes.tsx';
import { conn, useConn } from './conn.ts';
import { hub, useWant, type BackendWant } from './hub.ts';

type TabView = ProjectView['tabs'][number];
/** What each tab shows, kept while other tabs are on screen. `id` is an element, or one of the pages below. */
interface At {
  id?: string;
  view?: BackendWant['view'];
  where?: BackendWhere;
  /** Goes up with each request, so that asking for the same again shows it again. */
  n: number;
  /** Looking at what a deploy to live would do. */
  live?: boolean;
}
const kept = new Map<string, At>();
const views = new Map<string, CpView>();

const GROUPS: [CpArea, string][] = [
  ['function', 'Functions'],
  ['helper', 'Helpers'],
  ['trigger', 'Triggers'],
  ['agent', 'Agents'],
  ['plugin', 'Plugins'],
  ['binding', 'Plugin bindings'],
  ['policy', 'Access rules'],
  ['security', 'Security'],
  ['setting', 'Settings'],
  ['profile', 'Profiles'],
  ['index', 'Indexes'],
  ['child', 'Child projects'],
  ['key', 'API keys'],
];
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const Empty = ({ children }: { children: ReactNode }) => <div className="bk-empty">{children}</div>;
const wheresOf = (v: CpView) => (['sandbox', 'live'] as const).filter((w) => v[w]);
const off = (i: CpItem, w?: BackendWhere): boolean => (w ? [w] : (['sandbox', 'live'] as const)).some((x) => i[x] && i[x].is !== 'same');

/** How a server stands, in a few words. */
function sumUp(v: CpView, w: BackendWhere): { text: string; cls: string } {
  if (v[w]?.error) return { text: 'could not be compared', cls: 'bad' };
  if (v.problem) return { text: 'not compared', cls: 'bad' };
  const n = (...is: CpStand['is'][]) => v.items.filter((i) => i[w] && is.includes(i[w].is)).length;
  const [todo, theirs, gone, only, blocked] = [n('new', 'changed'), n('theirs'), n('gone'), n('only'), n('blocked')];
  const said = [blocked && `${blocked} refused`, todo && `${todo} to deploy`, theirs && `${theirs} changed on the server`, gone && `${gone} to remove`, only && `${only} not in your files`].filter(Boolean);
  return said.length ? { text: said.join(', '), cls: blocked ? 'bad' : theirs || gone ? 'warn' : todo ? 'todo' : '' } : { text: 'up to date', cls: 'ok' };
}

export function BackendPane({ proj, tab, onConnect }: { proj: string; tab: TabView; onConnect: () => void }) {
  const c = useConn();
  const dir = tab.cwd;
  const key = `${proj}#${tab.id}`;
  const st = useBackend(proj, dir);
  const [at, setAt] = useState<At>(() => kept.get(key) ?? { n: 0 });
  const go = useCallback(
    (next: Omit<At, 'n'>) =>
      setAt((had) => {
        const v = { ...next, n: had.n + 1 };
        kept.set(key, v);
        return v;
      }),
    [key],
  );
  useWant<BackendWant>(key, (w) => go({ id: w.id, view: w.view, where: w.where }));
  const [view, setView] = useState<CpView | null>(views.get(`${proj}@${dir}`) ?? null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [find, setFind] = useState('');
  const [onlyOff, setOnlyOff] = useState(false);
  const asked = useRef(0);
  const version = backendVersion(proj);
  const connected = !!st?.connected;
  const load = useCallback(async () => {
    const n = ++asked.current;
    const r = await askBackend(proj, dir, { q: 'compare' });
    if (n !== asked.current) return;
    if (!r.view) return setProblem(r.error ?? 'The backend could not be looked at.');
    views.set(`${proj}@${dir}`, r.view);
    setView(r.view);
  }, [proj, dir]);
  useEffect(() => setView(views.get(`${proj}@${dir}`) ?? null), [proj, dir]);
  useEffect(() => {
    if (!connected || c.status !== 'online') return;
    void load();
    const again = () => void load();
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [load, connected, st?.box?.name, st?.live, version, c.status]);

  const make = async () => {
    setBusy('box');
    setProblem(null);
    const r = await askBackend(proj, dir, { q: 'box' });
    setBusy(null);
    if (!r.ok) setProblem(r.error ?? 'The sandbox could not be made.');
    setNote(r.note ?? null);
  };
  const deploy = async (where: BackendWhere, o: { planHash?: string; prune?: boolean; secrets?: boolean } = {}) => {
    setBusy(where);
    setProblem(null);
    setNote(null);
    const r = await askBackend(proj, dir, { q: 'deploy', where, ...o });
    setBusy(null);
    void load();
    if (!r.ok) return setProblem(r.error ?? 'It could not be deployed.');
    const n = r.changes?.length ?? 0;
    const to = where === 'live' ? 'live' : 'the sandbox';
    setNote(n ? `Deployed ${plural(n, 'change')} to ${to}.` : r.note ? null : `${where === 'live' ? 'Live' : 'The sandbox'} had everything already.`);
    if (r.note) setProblem(r.note);
    if (where === 'live') go({ id: at.id });
  };

  const items = useMemo(() => {
    const words = find.toLowerCase().split(/\s+/).filter(Boolean);
    return (view?.items ?? []).filter((i) => (!onlyOff || off(i)) && words.every((w) => `${i.name} ${i.id} ${i.says ?? ''} ${KIND_WORD[i.area]}`.toLowerCase().includes(w)));
  }, [view, find, onlyOff]);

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
  if (!view) return <div className="bk">{problem ? <Empty><Problem text={problem} /></Empty> : <Empty>Comparing your files with what is deployed…</Empty>}</div>;

  const p: PartProps = { proj, dir, st, version, back: () => go({}) };
  const item = view.items.find((i) => i.id === at.id);
  const wheres = wheresOf(view);
  const nOff = view.items.filter((i) => off(i)).length;
  const page = at.live && st.live ? 'live' : item ? 'item' : at.id === 'secrets' || at.id === 'check' || at.id === 'wrong' || at.id === 'tests' ? at.id : 'status';
  const node = (id: string | undefined, label: ReactNode, title?: string) => (
    <button className={`bk-node${(id ?? '') === (page === 'status' ? '' : page === 'live' ? ' ' : (at.id ?? '')) ? ' current' : ''}`} title={title} onClick={() => go({ id })}>
      {label}
    </button>
  );
  return (
    <div className="bk">
      <div className="bk-bar">
        {(['sandbox', 'live'] as const).map((w) => {
          const s = view[w] && sumUp(view, w);
          return (
            <div key={w} className="bk-target">
              <button className="bk-sum" title="Shows everything that differs" onClick={() => go({})}>
                <b>{w === 'live' ? 'Live' : 'Sandbox'}</b> <span className={s?.cls ?? 'muted'}>{s ? s.text : w === 'live' ? 'no key' : 'none yet'}</span>
              </button>
              {w === 'sandbox' && st.box && view.base && (
                <button className="ghost bordered small" disabled={!!busy || !!view.problem} title="Brings this checkout's files to its sandbox. Live is not touched" onClick={() => void deploy('sandbox')}>
                  {busy === 'sandbox' ? 'Deploying…' : 'Deploy to sandbox'}
                </button>
              )}
              {w === 'live' && st.live && view.base && (
                <button className="ghost bordered small" disabled={!!busy || !!view.problem || !!view.live?.error} title="Shows what would change on live first" onClick={() => go({ id: at.id, live: true })}>
                  {busy === 'live' ? 'Deploying…' : 'Deploy to live…'}
                </button>
              )}
            </div>
          );
        })}
        <span className="grow" />
        <button className="ghost small" title="Compare again" aria-label="Compare again" onClick={() => void load()}>
          ↻
        </button>
      </div>
      {(problem || view.problem || note) && (
        <div className="bk-said" aria-live="polite">
          {problem || view.problem ? <Problem text={problem ?? view.problem!} /> : <span className="muted">{note}</span>}
          {(problem || note) && (
            <button className="x" aria-label="Dismiss" onClick={() => (setProblem(null), setNote(null))}>
              ×
            </button>
          )}
        </div>
      )}
      <div className={`bk-two${page === 'status' ? '' : ' picked'}`}>
        <div className="bk-side">
          <div className="bk-find-bar">
            <input type="search" value={find} placeholder="Find" aria-label="Find in the backend" onChange={(e) => setFind(e.target.value)} />
            {nOff > 0 && (
              <button className="ghost small" aria-pressed={onlyOff} title="Only what is not the same everywhere" onClick={() => setOnlyOff(!onlyOff)}>
                Differs ({nOff})
              </button>
            )}
          </div>
          <div className="bk-list" role="navigation" aria-label="The backend">
            {!find && !onlyOff && (
              <>
                {node(undefined, 'What is deployed')}
                {node('secrets', 'Secrets')}
                {(st.box || st.live) && node('check', 'Who can do what')}
                {(st.box || st.live) && node('wrong', 'What went wrong')}
                {(st.box || st.live) && node('tests', 'Tests')}
              </>
            )}
            {GROUPS.map(([area, title]) => {
              const own = items.filter((i) => i.area === area && (i.file || i.sandbox || i.live));
              const unset = onlyOff ? [] : items.filter((i) => i.area === area && !own.includes(i));
              if (!own.length && !unset.length) return null;
              const list = [...own, ...(find ? unset : [])];
              return (
                <details key={area} open={!!find || onlyOff || own.length <= 40 || own.some((i) => i === item) || undefined}>
                  <summary>
                    {title} <span className="muted">{own.length || ''}</span>
                  </summary>
                  <ul>
                    {list.map((i) => (
                      <Row key={i.id} i={i} wheres={wheres} current={i === item && page === 'item'} dirty={unsaved(dir, i.id)} pick={() => go({ id: i.id })} />
                    ))}
                  </ul>
                  {!find && unset.length > 0 && (
                    <details className="bk-unset" open={unset.some((i) => i === item) || undefined}>
                      <summary className="muted">{own.length ? `${unset.length} more that can be set` : `${unset.length} that can be set`}</summary>
                      <ul>
                        {unset.map((i) => (
                          <Row key={i.id} i={i} wheres={[]} current={i === item && page === 'item'} dirty={unsaved(dir, i.id)} pick={() => go({ id: i.id })} />
                        ))}
                      </ul>
                    </details>
                  )}
                </details>
              );
            })}
            {!items.length && <div className="bk-sub">{find ? 'Nothing is called that.' : 'Nothing yet.'}</div>}
          </div>
        </div>
        {page === 'live' ? (
          <ToLive key={at.n} {...p} back={() => go({ id: at.id })} view={view} busy={busy === 'live'} deploy={(o) => void deploy('live', o)} open={(id) => go({ id })} />
        ) : page === 'item' ? (
          <OnePart key={`${item!.id} ${at.n}`} {...p} item={item!} view={at.view} busy={!!busy} deploy={() => void deploy('sandbox')} onLive={() => go({ id: item!.id, live: true })} onCheck={() => go({ id: 'check' })} />
        ) : page === 'secrets' ? (
          <Secrets {...p} />
        ) : page === 'check' ? (
          <Check {...p} open={go} />
        ) : page === 'wrong' ? (
          <Wrong key={at.n} {...p} where={at.where} open={go} />
        ) : page === 'tests' ? (
          <Tests {...p} base={view.base} open={go} />
        ) : (
          <Status {...p} view={view} busy={busy} make={() => void make()} open={(id) => go({ id })} />
        )}
      </div>
    </div>
  );
}

function Row({ i, wheres, current, dirty, pick }: { i: CpItem; wheres: BackendWhere[]; current: boolean; dirty: boolean; pick: () => void }) {
  return (
    <li>
      <button className={`bk-node${current ? ' current' : ''}`} title={i.says} onClick={pick}>
        <span className="bk-name">
          {i.name}
          {dirty && <span title="Not saved"> •</span>}
        </span>
        {i.problem && <span className="bk-mark bad" title={i.problem}>✕</span>}
        {wheres.map((w) => (
          <span key={w} className={`bk-mark ${i[w] ? STAND[i[w].is].cls : ''}`} title={i[w] ? `${w === 'live' ? 'Live' : 'Sandbox'}: ${STAND[i[w].is].word}` : undefined}>
            {i[w] ? STAND[i[w].is].mark : ''}
          </span>
        ))}
      </button>
    </li>
  );
}

// ---------- what is deployed ----------

const KINDS: { is: CpStand['is'][]; title: string; about?: string }[] = [
  { is: ['blocked'], title: 'XCiteDB would refuse' },
  { is: ['theirs'], title: 'Changed on the server since it was deployed', about: 'A deploy puts your files in place of it. Open one to see what was changed, and to take it into your files instead.' },
  { is: ['new'], title: 'Not deployed yet' },
  { is: ['changed'], title: 'Changed in your files' },
  { is: ['gone'], title: 'Deployed, and no longer in your files' },
  { is: ['only'], title: 'On the server, not in your files', about: 'Made there by hand, or left from before. A deploy leaves it alone. Open one to bring it into your files.' },
  { is: ['unused'], title: 'Files that do nothing' },
];

/** The elements in one state, each a way to it. Of many, first how many there are of each kind. */
function Those({ items, where, open }: { items: CpItem[]; where: BackendWhere; open: (id: string) => void }) {
  const one = (i: CpItem) => (
    <li key={i.id}>
      <button className="link" onClick={() => open(i.id)}>
        {KIND_WORD[i.area]} {i.name}
      </button>
      {i.risky && <span className="badge bad">open to everybody</span>}
      {i[where]!.why || i[where]!.fix ? <span className="muted"> {[i[where]!.why, i[where]!.fix].filter(Boolean).join(' ')}</span> : null}
    </li>
  );
  if (items.length <= 12) return <ul>{items.map(one)}</ul>;
  return (
    <ul>
      {GROUPS.map(([a, title]) => [title, items.filter((i) => i.area === a)] as const)
        .filter(([, l]) => l.length)
        .map(([title, l]) =>
          l.length <= 3 ? (
            l.map(one)
          ) : (
            <li key={title}>
              <details>
                <summary>
                  {l.length} {title.toLowerCase()}
                </summary>
                <ul>{l.map(one)}</ul>
              </details>
            </li>
          ),
        )}
    </ul>
  );
}
function Differing({ view, where, open, skip = [] }: { view: CpView; where: BackendWhere; open: (id: string) => void; skip?: CpStand['is'][] }) {
  return (
    <>
      {KINDS.filter((k) => !k.is.some((x) => skip.includes(x))).map((k) => {
        const items = view.items.filter((i) => i[where] && k.is.includes(i[where].is));
        return items.length ? (
          <div key={k.title} className="bk-kind">
            <h4>{k.title}</h4>
            {k.about && <p className="muted">{k.about}</p>}
            <Those items={items} where={where} open={open} />
          </div>
        ) : null;
      })}
    </>
  );
}

function Status({ proj, dir, st, view, busy, make, open }: PartProps & { view: CpView; busy: string | null; make: () => void; open: (id: string) => void }) {
  const nothing = !view.items.some((i) => i.file || i.sandbox || i.live);
  const section = (w: BackendWhere) => {
    const t = view[w];
    if (!t) return null;
    const s = sumUp(view, w);
    return (
      <>
        <p>
          {t.error || view.problem ? null : s.cls === 'ok' ? (nothing ? 'Nothing is there yet.' : 'It has what your files say.') : null}
          {t.at && !t.error && !view.problem ? <span className="muted"> Last deployed {ago(t.at)}.</span> : null}
        </p>
        {t.error && <Problem text={t.error} />}
        {!t.error && <Differing view={view} where={w} open={open} />}
      </>
    );
  };
  return (
    <div className="bk-one bk-status">
      {nothing && (
        <section>
          <h2>Nothing in it yet</h2>
          <p>Functions, access rules and settings of the backend are files in an xcitedb folder. An agent writes them, or you start with a setting on the left.</p>
          <div className="wk-row">
            <button className="ghost bordered small" onClick={() => askAgent(dir, 'Add a backend function that ', 'Add a function')}>
              Ask for a function
            </button>
          </div>
        </section>
      )}
      <section>
        <h2>
          Sandbox {st.box && <small className="muted">{st.box.name}</small>}
        </h2>
        {st.box ? (
          <>
            {st.box.shared && <p className="muted">It is shared with another checkout.</p>}
            {st.own && <p className="muted">Your app uses the keys in its own files, not this sandbox. It is for deploying to and trying functions in.</p>}
            {section('sandbox')}
          </>
        ) : (
          <>
            <p>
              A separate, empty copy of the backend for this checkout, with two made-up people in it. Deploy there first and try things, with nothing reaching live.
              {!st.own && st.connected && ' The app here then uses it too, and the key that can change live moves out of the project’s files.'}
            </p>
            {st.own && !st.live ? (
              <p className="muted">lightshell needs the live key below to make one.</p>
            ) : (
              <button className="primary small" disabled={!!busy} onClick={make}>
                {busy === 'box' ? 'Making it…' : 'Make a sandbox'}
              </button>
            )}
          </>
        )}
      </section>
      <section>
        <h2>
          Live {st.live && st.server && <small className="muted">{st.server.replace(/^https?:\/\//, '')}</small>}
        </h2>
        {st.live ? section('live') : <LiveKey proj={proj} dir={dir} server={st.server} />}
      </section>
    </div>
  );
}

/** For a project whose files have no key that reaches live. */
function LiveKey({ proj, dir, server }: { proj: string; dir: string; server?: string }) {
  const [key, setKey] = useState('');
  const [url, setUrl] = useState(server ?? 'https://xcitedb.net');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <form
      className="bk-key"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        void askBackend(proj, dir, { q: 'liveKey', key, url }).then((r) => {
          setBusy(false);
          setProblem(r.ok ? null : (r.error ?? 'It did not work.'));
        });
      }}
    >
      <p>The files of this project have no live secret key, so what is deployed there cannot be compared. You can give lightshell one: it is kept in lightshell's own folder, out of reach of the project and its agents.</p>
      <label>
        Live secret key
        <input type="password" autoComplete="off" value={key} placeholder="sk_live_…" onChange={(e) => setKey(e.target.value)} />
      </label>
      <label>
        XCiteDB server
        <input value={url} spellCheck={false} onChange={(e) => setUrl(e.target.value)} />
      </label>
      {problem && <Problem text={problem} />}
      <button className="ghost bordered small" disabled={busy || !key.trim()}>
        {busy ? 'Trying it…' : 'Use this key'}
      </button>
    </form>
  );
}

// ---------- to live ----------

function ToLive({ proj, dir, back, view, busy, deploy, open }: PartProps & { view: CpView; busy: boolean; deploy: (o: { planHash?: string; prune?: boolean; secrets?: boolean }) => void; open: (id: string) => void }) {
  const [prune, setPrune] = useState(false);
  const [names, setNames] = useState<{ set: string[]; again: string[] } | null>(null);
  const [send, setSend] = useState(false);
  // What was looked at is what is deployed, even if the list behind it is read again meanwhile.
  const [seen, setSeen] = useState(view);
  useEffect(() => {
    void askBackend(proj, dir, { q: 'secrets' }).then((r) => {
      const have = (r.secrets ?? []).filter((s) => s.from && s.have);
      const set = have.filter((s) => !s.live).map((s) => s.label);
      setNames({ set, again: have.filter((s) => s.live).map((s) => s.label) });
      setSend(set.length > 0);
    });
  }, [proj, dir]);
  const stale = view.live?.planHash !== seen.live?.planHash;
  const n = (...is: CpStand['is'][]) => seen.items.filter((i) => i.live && is.includes(i.live.is));
  const todo = n('new', 'changed', 'theirs');
  const gone = n('gone');
  const behind = seen.sandbox && !seen.sandbox.error ? seen.items.filter((i) => i.live && ['new', 'changed', 'theirs'].includes(i.live.is) && i.sandbox && i.sandbox.is !== 'same') : [];
  const files = [...(names?.set ?? []), ...(names?.again ?? [])];
  return (
    <div className="bk-one bk-status">
      <div className="bk-head">
        <button className="ghost small" onClick={back}>
          ← Back
        </button>
        <h2>Deploy to live</h2>
      </div>
      {todo.length || gone.length || n('blocked').length ? (
        <p>This changes the backend that people use now. Data stays as it is.</p>
      ) : (
        <p>Live has everything that is in your files.</p>
      )}
      {behind.length > 0 && <p className="bk-warn">{behind.length === 1 ? `${behind[0].name} is` : `${behind.length} of these are`} not deployed to the sandbox as they are now, so nobody has tried them there.</p>}
      <Differing view={seen} where="live" open={open} skip={['only', 'unused']} />
      {gone.length > 0 && (
        <label className="bk-tick">
          <input type="checkbox" checked={prune} onChange={(e) => setPrune(e.target.checked)} />
          <span>
            Remove from live what is no longer in the files
            <small className="muted">Left unticked, it stays there and is counted as made by hand from then on.</small>
          </span>
        </label>
      )}
      {files.length > 0 && (
        <label className="bk-tick">
          <input type="checkbox" checked={send} onChange={(e) => setSend(e.target.checked)} />
          <span>
            Set the secrets that this checkout has values for: {files.join(', ')}
            {names!.again.length > 0 && <small className="muted">This replaces the live value of {names!.again.join(', ')}.</small>}
          </span>
        </label>
      )}
      {stale ? (
        <div className="wk-row">
          <span className="bk-warn">The files or live changed since you opened this.</span>
          <button className="primary small" onClick={() => setSeen(view)}>
            Look again
          </button>
        </div>
      ) : (
        (todo.length > 0 || gone.length > 0 || n('blocked').length > 0 || send) && (
          <div className="wk-row">
            <button className="primary" disabled={busy || !names || !seen.live?.planHash} onClick={() => deploy({ planHash: seen.live!.planHash, prune, secrets: send })}>
              {busy ? 'Deploying to live…' : 'Deploy to live'}
            </button>
          </div>
        )
      )}
      {view.script && (
        <p className="muted">
          This project has a deploy command of its own, <code>{view.script}</code>, which may do more, such as building functions first.{' '}
          <button className="link" title="Puts it in the command line of a shell tab, for you to run" onClick={() => conn.send({ type: 'shellReveal', proj, text: view.script! })}>
            Put it in a shell tab
          </button>
        </p>
      )}
    </div>
  );
}

// ---------- who can do what ----------

function Check({ open, ...p }: PartProps & { open: (to: BackendWant) => void }) {
  const { proj, dir, st, version, back } = p;
  const [check, setCheck] = useState<BackendCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // What was found before the rules changed says nothing any more.
  useEffect(() => setCheck(null), [version, dir]);
  const run = async () => {
    setBusy(true);
    const r = await askBackend(proj, dir, { q: 'check' });
    setBusy(false);
    setProblem(r.ok ? null : (r.error ?? 'It could not be checked.'));
    if (r.check) setCheck(r.check);
  };
  return (
    <div className="bk-one">
      <div className="bk-head">
        <button className="ghost small bk-back" onClick={back}>
          ← All
        </button>
        <h2>Who can do what</h2>
        <span className="grow" />
        {st.box && (
          <button className={`${check ? 'ghost bordered' : 'primary'} small`} disabled={busy} onClick={() => void run()}>
            {busy ? 'Trying…' : check ? 'Check again' : 'Check it in the sandbox'}
          </button>
        )}
      </div>
      {st.box && <p className="muted">Tries to read, change and delete data in the sandbox as somebody who is not signed in, and as one person with another's data. The sandbox follows the rules that were deployed to it.</p>}
      {problem && <Problem text={problem} />}
      {check && <Access check={check} dir={dir} />}
      <AskWhy {...p} open={open} />
    </div>
  );
}

/** What of the backend is among changed files, in words, above the files themselves. */
export function BackendChanges({ changes, dir }: { changes: BackendChange[]; dir?: string }) {
  if (!changes.length) return null;
  return (
    <div className="bk-changes">
      <b>Backend</b>
      <ul>
        {changes.map((x) => (
          <li key={x.kind + x.name}>
            <button className="link" title="Show it in the Backend tab" onClick={() => hub.openBackend({ id: `${x.kind}/${x.name}` }, dir)}>
              {KIND_WORD[x.kind]} {x.name}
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
          <button className="ghost bordered small" onClick={() => askAgent(dir, 'Correct the access rules so that only the right people can reach this. Then check again who can do what.', 'Fix the access rules', [{ title: 'What the access check found', text: troubles.map((t) => `- ${t}`).join('\n') }])}>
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
