// One element of the control plane: its file, as a form or as text, and what differs on each server.
// Everything here changes the checkout's files. Only deploying changes a server.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { readValue, setValue } from '../../server/src/jsontext.ts';
import type { BackendRun, BackendWhere, CpDiff, CpFile, CpItem, CpPart, CpSecret, CpStand } from '../../server/src/protocol.ts';
import { calledWith, Keep, ProfileForm, Versions } from './BackendDebug.tsx';
import { askBackend, KIND_WORD, runNote, type Backend } from './backendData.ts';
import { formOf, type Field } from './backendForms.ts';
import { ago, DiffView } from './Changes.tsx';
import { conn } from './conn.ts';
import { hub } from './hub.ts';

export const Problem = ({ text }: { text: string }) => (
  <div className="msg error" role="alert">
    {text}
  </div>
);
/** Asking for something to be made or put right: a message for an agent, for the user to finish and send. */
export const askAgent = (dir: string, text: string, title: string, notes?: { title: string; text: string }[]) => hub.askClaude(text, { cwd: dir, title, notes });

export interface PartProps {
  proj: string;
  dir: string;
  st: Backend;
  /** Goes up when anything of the backend was changed. */
  version: number;
  back: () => void;
}

export const STAND: Record<CpStand['is'], { word: string; mark: string; cls: string }> = {
  same: { word: 'as in the files', mark: '✓', cls: 'ok' },
  new: { word: 'not deployed yet', mark: '+', cls: 'todo' },
  changed: { word: 'the files differ', mark: '●', cls: 'todo' },
  theirs: { word: 'changed on the server', mark: '!', cls: 'warn' },
  gone: { word: 'no longer in the files', mark: '−', cls: 'warn' },
  only: { word: 'only on the server', mark: '○', cls: 'warn' },
  blocked: { word: 'XCiteDB would refuse it', mark: '✕', cls: 'bad' },
  unused: { word: 'the file does nothing', mark: '?', cls: 'warn' },
};

// ---------- what is being written ----------

interface Draft {
  text: string;
  /** What the file was when the writing began. */
  was: string;
  hash: string;
}
const drafts = new Map<string, Draft>();
/** Whether anything of a checkout's control plane was written here and not saved. */
export const unsaved = (dir: string, id?: string): boolean => [...drafts].some(([k, d]) => k.startsWith(`${dir}\n${id ? `${id}\n` : ''}`) && d.text !== d.was);
const isYaml = (path: string) => /\.ya?ml$/.test(path);
const short = (path: string) => path.split(/[\\/]/).pop()!;

function Form({ fields, text, yaml, fallback, onChange }: { fields: Field[]; text: string; yaml: boolean; fallback?: unknown; onChange: (text: string) => void }) {
  const [problem, setProblem] = useState<string | null>(null);
  const read = useMemo(() => {
    try {
      return { v: text.trim() ? readValue(text, yaml) : {} };
    } catch (err) {
      return { error: (err as Error).message.split('\n')[0] };
    }
  }, [text, yaml]);
  if ('error' in read) return <Problem text={`The file cannot be read as it is: ${read.error} Put it right in the file itself.`} />;
  const at = (v: unknown, path: string[]): unknown => path.reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), v);
  const set = (path: string[], value: unknown) => {
    try {
      onChange(setValue(text, path, value, yaml));
      setProblem(null);
    } catch (err) {
      setProblem((err as Error).message);
    }
  };
  return (
    <div className="bk-form">
      {fields.map((f) => {
        const v = at(read.v, f.path);
        const there = at(fallback, f.path);
        const usual = there === undefined || there === null || there === '' || (Array.isArray(there) && !there.length) ? 'not set' : `not set (now ${Array.isArray(there) ? there.join(', ') : there === true ? 'yes' : there === false ? 'no' : String(there)})`;
        const key = f.path.join('.');
        const label = (
          <span>
            {f.label}
            {f.help && <small>{f.help}</small>}
          </span>
        );
        // Something the form was not made for is left to the file.
        const odd = v !== undefined && v !== null && (f.kind === 'lines' ? !Array.isArray(v) || v.some((x) => typeof x === 'object') : typeof v === 'object');
        return (
          <label key={key} className={f.kind === 'lines' ? 'tall' : ''}>
            {label}
            {odd ? (
              <span className="muted">Set in the file</span>
            ) : f.kind === 'yes' || f.kind === 'choice' ? (
              <select value={v === undefined || v === null ? '' : String(v)} onChange={(e) => set(f.path, e.target.value === '' ? undefined : f.kind === 'yes' ? e.target.value === 'true' : e.target.value)}>
                <option value="">{usual}</option>
                {(f.kind === 'yes' ? ([['true', 'yes'], ['false', 'no']] as [string, string][]) : f.options!).map(([id, word]) => (
                  <option key={id} value={id}>
                    {word}
                  </option>
                ))}
                {f.kind === 'choice' && typeof v === 'string' && !f.options!.some(([id]) => id === v) && <option value={v}>{v}</option>}
              </select>
            ) : f.kind === 'lines' ? (
              <Lines value={(v as unknown[] | undefined)?.map(String)} usual={usual} set={(l) => set(f.path, l)} />
            ) : (
              <input
                type={f.kind === 'number' ? 'number' : 'text'}
                value={v === undefined || v === null ? '' : String(v)}
                placeholder={usual}
                spellCheck={false}
                onChange={(e) => set(f.path, e.target.value === '' ? undefined : f.kind === 'number' ? Number(e.target.value) : e.target.value)}
              />
            )}
          </label>
        );
      })}
      {problem && <Problem text={problem} />}
    </div>
  );
}
/** A list, one on each line. An empty line being written is no item yet. */
export function Lines({ value, usual, set }: { value?: string[]; usual: string; set: (l: string[] | undefined) => void }) {
  const [text, setText] = useState((value ?? []).join('\n'));
  const items = (t: string) => t.split('\n').map((l) => l.trim()).filter(Boolean);
  const now = (value ?? []).join('\n');
  useEffect(() => {
    if (items(text).join('\n') !== now) setText(now);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now]);
  return (
    <textarea
      rows={Math.min(12, Math.max(2, text.split('\n').length))}
      value={text}
      placeholder={value ? 'empty' : usual}
      spellCheck={false}
      onChange={(e) => {
        setText(e.target.value);
        const l = items(e.target.value);
        if (l.join('\n') !== now) set(l.length || value ? l : undefined);
      }}
    />
  );
}

function Editor({ proj, dir, item, version, deploy, busy }: PartProps & { item: CpItem; deploy: () => void; busy: boolean }) {
  const [part, setPart] = useState<CpPart | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [pick, setPick] = useState(0);
  const [asText, setAsText] = useState(false);
  const [saving, setSaving] = useState(false);
  const [, redraw] = useState(0);
  const load = useCallback(async () => {
    const r = await askBackend(proj, dir, { q: 'part', id: item.id });
    setProblem(r.ok ? null : (r.error ?? 'It could not be read.'));
    if (r.part) setPart(r.part);
  }, [proj, dir, item.id]);
  useEffect(() => void load(), [load, version]);
  if (!part) return problem ? <Problem text={problem} /> : <div className="muted">Reading…</div>;
  // The code of a function is what one comes for; its manifest is the second.
  const files: CpFile[] = part.files.length ? [...part.files].sort((a, b) => Number(/src\.[tj]s$/.test(b.path)) - Number(/src\.[tj]s$/.test(a.path))) : part.at ? [{ path: part.at, text: '', hash: '' }] : [];
  const file = files[Math.min(pick, files.length - 1)];
  if (!file) return <div className="muted">There is no file for this.</div>;
  const key = `${dir}\n${item.id}\n${file.path}`;
  const kept = drafts.get(key);
  const draft = kept && kept.text !== kept.was ? kept : { text: file.text, was: file.text, hash: file.hash };
  const dirty = draft.text !== draft.was;
  // Someone else saved the file while it was being written here.
  const moved = dirty && draft.hash !== file.hash;
  const doc = /\.(json|ya?ml)$/.test(file.path);
  const form = doc && file.path === (part.files[0]?.path ?? part.at) ? (formOf(item) ?? (item.area === 'profile' ? [] : undefined)) : undefined;
  const write = (text: string) => {
    drafts.set(key, { ...draft, text });
    redraw((n) => n + 1);
  };
  const drop = () => {
    drafts.delete(key);
    redraw((n) => n + 1);
  };
  const save = async (then?: () => void) => {
    setSaving(true);
    const r = await askBackend(proj, dir, { q: 'savePart', path: file.path, text: draft.text, hash: draft.hash });
    setSaving(false);
    if (!r.ok) return setProblem(r.error ?? 'It could not be saved.');
    drafts.delete(key);
    await load();
    then?.();
  };
  return (
    <div className="bk-edit">
      {(files.length > 1 || form) && (
        <div className="wk-row">
          {files.length > 1 && (
            <div className="seg" role="group" aria-label="Files">
              {files.map((f) => (
                <button key={f.path} aria-pressed={f === file} onClick={() => setPick(files.indexOf(f))}>
                  {/manifest\./.test(f.path) ? 'Settings' : /src\.[tj]s$/.test(f.path) ? 'Code' : short(f.path)}
                </button>
              ))}
            </div>
          )}
          <span className="grow" />
          {form && (
            <div className="seg" role="group" aria-label="How to change it">
              <button aria-pressed={!asText} onClick={() => setAsText(false)}>
                Form
              </button>
              <button aria-pressed={asText} onClick={() => setAsText(true)}>
                File
              </button>
            </div>
          )}
        </div>
      )}
      {!part.files.length && <p className="muted">This project has no file for it, so XCiteDB does as it usually does. What you set here makes one.</p>}
      {moved && (
        <div className="bk-live">
          The file was changed meanwhile, by an agent or in another tab.{' '}
          <button className="link" onClick={drop}>
            Drop what I wrote and show it
          </button>
        </div>
      )}
      {form && !asText && item.area === 'profile' ? (
        <ProfileForm key={key} text={draft.text} yaml={isYaml(file.path)} onChange={write} />
      ) : form && !asText ? (
        <Form key={key} fields={form} text={draft.text} yaml={isYaml(file.path)} fallback={part.live ?? part.sandbox} onChange={write} />
      ) : (
        <textarea className="bk-text" aria-label={file.path} value={draft.text} spellCheck={false} rows={Math.min(34, Math.max(8, draft.text.split('\n').length + 1))} onChange={(e) => write(e.target.value)} onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 's') {
            e.preventDefault();
            if (dirty) void save();
          }
        }} />
      )}
      {problem && <Problem text={problem} />}
      <div className="wk-row bk-save">
        <button className="link bk-path" title="Show it in the Files tab" disabled={!file.hash} onClick={() => conn.send({ type: 'fsReveal', proj, path: file.path, base: dir })}>
          {file.path}
        </button>
        <span className="grow" />
        {dirty && (
          <>
            <button className="ghost small" onClick={drop}>
              Undo
            </button>
            <button className="ghost bordered small" disabled={saving || moved} onClick={() => void save()}>
              Save
            </button>
            {item.sandbox !== undefined && (
              <button className="primary small" disabled={saving || moved || busy} title="Saves the file and deploys this checkout's files to its sandbox" onClick={() => void save(deploy)}>
                Save and deploy to sandbox
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ---------- what differs ----------

function Differs({ proj, dir, item, version, where, onLive }: PartProps & { item: CpItem; where: BackendWhere; onLive: () => void }) {
  const [diff, setDiff] = useState<CpDiff | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const s = item[where]!;
  useEffect(() => {
    let off = false;
    setDiff(null);
    void askBackend(proj, dir, { q: 'diff', id: item.id, where }).then((r) => {
      if (off) return;
      setDiff(r.diff ?? null);
      setProblem(r.ok ? null : (r.error ?? 'It could not be compared.'));
    });
    return () => {
      off = true;
    };
  }, [proj, dir, item.id, where, version, s.is]);
  const take = async () => {
    setBusy(true);
    const r = await askBackend(proj, dir, { q: 'take', id: item.id, where });
    setBusy(false);
    if (!r.ok) setProblem(r.error ?? 'It could not be brought into the files.');
  };
  const place = where === 'live' ? 'live' : 'the sandbox';
  return (
    <div className="bk-differs">
      {diff?.files.map((f) => (
        <div key={f.name}>
          <div className="muted">
            {f.name} <span className="bk-legend">− {place}, + your files</span>
          </div>
          <DiffView text={f.diff} file={f.name} />
        </div>
      ))}
      {diff?.note && <p className="muted">{diff.note}</p>}
      {!diff && !problem && <div className="muted">Comparing…</div>}
      {problem && <Problem text={problem} />}
      {diff?.take && (
        <div className="wk-row">
          <button className="ghost bordered small" disabled={busy || unsaved(dir, item.id)} title={unsaved(dir, item.id) ? 'Save or undo what you wrote first' : `Changes your files to what ${place} has. Git shows what changed, and can take it back`} onClick={() => void take()}>
            {item.file ? `Take what ${place} has` : 'Bring it into the files'}
          </button>
          {item.file && where === 'live' && ['new', 'changed', 'theirs'].includes(s.is) && (
            <button className="ghost small" onClick={onLive}>
              Deploy mine to live…
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ---------- how a function ran ----------

function RunLine({ r, name, dir, input, fresh, again }: { r: BackendRun; name: string; dir: string; input?: string; fresh?: boolean; again?: () => void }) {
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
          <div className="wk-row">
            {!r.ok && (
            <button className="ghost bordered small" title="Writes a message for an agent with the error and the log; nothing is sent until you send it" onClick={() => askAgent(dir, 'Find out why this fails and fix the cause.', `Fix ${name}`, [{ title: `${name} failed`, text: runNote(name, r, input) }])}>
              Fix this
            </button>
            )}
            {again && (
              <button className="ghost small" title={r.input ? 'Fills in the form above with what it was called with' : 'XCiteDB does not keep what a function was called with, so that is yours to fill in'} onClick={again}>
                Call it like this again
              </button>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

function Runs({ proj, dir, st, name, where, version }: PartProps & { name: string; where: BackendWhere }) {
  const [runs, setRuns] = useState<BackendRun[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const had = calledWith.get(name);
  const [input, setInput] = useState(had?.input ?? '{}');
  const [person, setPerson] = useState(where === 'live' ? (had?.person?.includes('@') ? had.person : '') : had?.person !== undefined && (!had.person || st.box?.people.some((p) => p.name === had.person)) ? had.person : (st.box?.people[0]?.name ?? ''));
  const [code, setCode] = useState<'live' | 'files'>('live');
  const [got, setGot] = useState<{ text: string; run: BackendRun; input: string; note?: string } | null>(null);
  const [keep, setKeep] = useState(false);
  const [kept, setKept] = useState<string | null>(null);
  const write = (v: { input?: string; person?: string }) => {
    calledWith.set(name, { ...calledWith.get(name), ...v });
    if (v.input !== undefined) setInput(v.input);
    if (v.person !== undefined) setPerson(v.person);
  };
  // What it reads from its input is what it wants to be given.
  useEffect(() => {
    if (calledWith.get(name)?.input !== undefined) return;
    let off = false;
    void askBackend(proj, dir, { q: 'part', id: `function/${name}` }).then((r) => {
      const src = r.part?.files.find((f) => /src\.[tj]s$/.test(f.path))?.text ?? '';
      const names = [...new Set([...src.matchAll(/\binput\??\.([A-Za-z_]\w*)/g)].map((m) => m[1]))].slice(0, 12);
      if (!off && names.length && calledWith.get(name)?.input === undefined) setInput(JSON.stringify(Object.fromEntries(names.map((n) => [n, ''])), null, 2));
    });
    return () => {
      off = true;
    };
  }, [proj, dir, name]);
  const [busy, setBusy] = useState(false);
  const read = useCallback(async () => {
    const r = await askBackend(proj, dir, { q: 'runs', where, name });
    setProblem(r.ok ? null : (r.error ?? 'Its runs could not be read.'));
    if (r.ok) setRuns(r.runs ?? []);
  }, [proj, dir, where, name]);
  useEffect(() => {
    setRuns(null);
    void read();
  }, [read, version]);
  const run = async () => {
    setBusy(true);
    setKeep(false);
    setKept(null);
    const who = person.trim() || undefined;
    const r = await askBackend(proj, dir, where === 'live' ? { q: 'tryCopy', name, input, person: who, code } : { q: 'try', name, input, person: who });
    setBusy(false);
    if (!r.ok || !r.runs) return setProblem(r.error ?? 'It could not be called.');
    setProblem(null);
    setGot({ text: r.text ?? '', run: r.runs[0], input, note: r.note });
    void read();
  };
  return (
    <>
      {(where === 'sandbox' || st.live) && (
        <form
          className="bk-try"
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
        >
          {where === 'live' && <span className="muted">This runs it in a copy of live that is thrown away afterwards. It sees the live data as it is now. Nothing it does reaches live, and nothing is sent to anybody.</span>}
          <label>
            Input, as JSON
            <textarea
              rows={Math.min(10, Math.max(3, input.split('\n').length))}
              value={input}
              spellCheck={false}
              onChange={(e) => write({ input: e.target.value })}
            />
          </label>
          <div className="wk-row">
            <label className="bk-as">
              as{' '}
              {where === 'live' ? (
                <input value={person} placeholder="visitor, or an email address" autoComplete="off" title="Somebody who uses the live app. They are signed in to the copy only, and notice nothing" onChange={(e) => write({ person: e.target.value })} />
              ) : (
                <select value={person} onChange={(e) => write({ person: e.target.value })}>
                  {st.box?.people.map((p) => <option key={p.name}>{p.name}</option>)}
                  <option value="">somebody not signed in</option>
                </select>
              )}
            </label>
            {where === 'live' && (
              <label className="bk-as">
                with{' '}
                <select value={code} onChange={(e) => setCode(e.target.value as typeof code)}>
                  <option value="live">the live code</option>
                  <option value="files">the code in my files</option>
                </select>
              </label>
            )}
            <span className="grow" />
            <button className="primary small" disabled={busy}>
              {busy ? 'Running…' : where === 'live' ? 'Run on a copy of live' : 'Run in the sandbox'}
            </button>
          </div>
          {got && (
            <div aria-live="polite">
              {got.note && <p className="bk-warn">{got.note}</p>}
              {got.run.ok ? <pre className="bk-doc">{got.text || '(no answer)'}</pre> : null}
              <ul className="bk-runs">
                <RunLine key={got.run.at} r={got.run} name={name} dir={dir} input={got.input} fresh />
              </ul>
              {where === 'sandbox' && st.live && !keep && (
                <div className="wk-row">
                  {kept && <span className="ok">{kept}</span>}
                  <button type="button" className="ghost bordered small" title="Runs this call again whenever you like, in a fresh session, and says when something else comes of it" onClick={() => (setKeep(true), setKept(null))}>
                    Keep as a test…
                  </button>
                </div>
              )}
            </div>
          )}
        </form>
      )}
      {keep && got && <Keep proj={proj} dir={dir} fn={name} input={got.input} person={got.run.who} failed={!got.run.ok} done={(note) => (setKeep(false), note && setKept(`Kept: it ${note}.`))} />}
      {problem && <Problem text={problem} />}
      <h3>{where === 'live' ? 'Latest runs, live' : 'Latest runs in the sandbox'}</h3>
      {!runs ? (
        !problem && <div className="muted">Reading…</div>
      ) : runs.length ? (
        <ul className="bk-runs">
          {runs.map((r, i) => (
            <RunLine key={`${r.at}-${i}`} r={r} name={name} dir={dir} again={() => write({ ...(r.input ? { input: r.input } : {}), ...(where === 'live' ? { person: r.whoId ?? '' } : r.who ? { person: r.who } : {}) })} />
          ))}
        </ul>
      ) : (
        <div className="muted">It has not run yet.</div>
      )}
    </>
  );
}

// ---------- the element as a whole ----------

type View = 'edit' | BackendWhere | 'runs' | 'liveRuns' | 'versions';

export function OnePart({ item, view: wanted, busy, deploy, onLive, onCheck, ...p }: PartProps & { item: CpItem; view?: 'runs' | 'liveRuns'; busy: boolean; deploy: () => void; onLive: () => void; onCheck: () => void }) {
  const [picked, setPicked] = useState<View | null>(wanted ?? null);
  const differs = (['sandbox', 'live'] as const).filter((w) => item[w] && !['same', 'unused', 'new'].includes(item[w].is));
  const fn = item.area === 'function';
  const deployed = (['sandbox', 'live'] as const).filter((w) => item[w] && !['new', 'unused', 'blocked'].includes(item[w].is));
  const notes = [...new Set([item.sandbox?.note, item.live?.note].filter((n) => n !== undefined))];
  const views: [View, string][] = [
    ...(item.file || !item.sandbox && !item.live ? ([['edit', item.file ? 'What it is' : 'Set it']] as [View, string][]) : []),
    ...differs.map((w): [View, string] => [w, w === 'live' ? 'Differences with live' : 'Differences with the sandbox']),
    ...(fn && item.sandbox && item.sandbox.is !== 'new' ? ([['runs', 'Try it']] as [View, string][]) : []),
    ...(fn && item.live && item.live.is !== 'new' ? ([['liveRuns', 'Live runs']] as [View, string][]) : []),
    ...(fn && deployed.length ? ([['versions', 'Versions']] as [View, string][]) : []),
  ];
  const view = views.some(([v]) => v === picked) ? picked! : views[0]?.[0];
  return (
    <div className="bk-one">
      <div className="bk-head">
        <button className="ghost small bk-back" onClick={p.back}>
          ← All
        </button>
        <h2>{item.name}</h2>
        <span className="muted">{KIND_WORD[item.area]}</span>
        {item.risky && <span className="badge bad">open to everybody</span>}
        <span className="grow" />
        {item.area === 'policy' && item.sandbox && (
          <button className="ghost bordered small" onClick={onCheck}>
            Check who can do what
          </button>
        )}
        {item.file && (
          <button className="ghost bordered small" title="Writes a message about it for an agent, for you to finish and send" onClick={() => askAgent(p.dir, `Change ${item.file} so that `, `Change ${item.name}`)}>
            Ask for a change
          </button>
        )}
      </div>
      {item.says && <p>{item.says}</p>}
      {item.problem && <Problem text={item.problem} />}
      {(['sandbox', 'live'] as const).map(
        (w) =>
          item[w] && (
            <div key={w} className={`bk-stand ${STAND[item[w].is].cls}`}>
              <span className="bk-mark" aria-hidden="true">
                {STAND[item[w].is].mark}
              </span>
              <div>
                <b>{w === 'live' ? 'Live' : 'Sandbox'}</b> {STAND[item[w].is].word}
                {item[w].at && item[w].is === 'same' ? <span className="muted">, deployed {ago(item[w].at)}</span> : null}
                {[item[w].why, item[w].fix].filter(Boolean).map((t) => (
                  <div key={t}>{t}</div>
                ))}
              </div>
            </div>
          ),
      )}
      {notes.length > 0 && (
        <details className="bk-notes">
          <summary className="muted">What XCiteDB says about it</summary>
          {notes.map((n) => (
            <p key={n}>{n}</p>
          ))}
        </details>
      )}
      {views.length > 1 && (
        <div className="seg bk-views" role="tablist" aria-label="About it">
          {views.map(([v, word]) => (
            <button key={v} role="tab" aria-selected={v === view} aria-pressed={v === view} onClick={() => setPicked(v)}>
              {word}
            </button>
          ))}
        </div>
      )}
      {view === 'edit' ? (
        <Editor {...p} item={item} deploy={deploy} busy={busy} />
      ) : view === 'runs' || view === 'liveRuns' ? (
        <Runs {...p} name={item.name} where={view === 'runs' ? 'sandbox' : 'live'} />
      ) : view === 'versions' ? (
        <Versions {...p} name={item.name} places={deployed} />
      ) : view ? (
        <Differs {...p} item={item} where={view} onLive={onLive} />
      ) : null}
    </div>
  );
}

// ---------- secrets ----------

export function Secrets({ proj, dir, st, version, back }: PartProps) {
  const [all, setAll] = useState<CpSecret[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<{ id: string; where: BackendWhere } | null>(null);
  const [value, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let off = false;
    void askBackend(proj, dir, { q: 'secrets' }).then((r) => {
      if (off) return;
      setProblem(r.ok ? null : (r.error ?? 'They could not be read.'));
      if (r.secrets) setAll(r.secrets);
    });
    return () => {
      off = true;
    };
  }, [proj, dir, version]);
  const send = async (v: string | null) => {
    if (!open) return;
    setBusy(true);
    const r = await askBackend(proj, dir, { q: 'setSecret', where: open.where, id: open.id, value: v });
    setBusy(false);
    setProblem(r.ok ? null : (r.error ?? 'It could not be set.'));
    if (!r.ok) return;
    if (r.secrets) setAll(r.secrets);
    setOpen(null);
    setTyped('');
  };
  const wheres = (['sandbox', 'live'] as const).filter((w) => (w === 'live' ? st.live : st.box));
  // Those the project names come first; the rest XCiteDB could use and nobody asked for.
  const mine = all?.filter((s) => s.from || /^(function:|plugin\.)/.test(s.id) || s.sandbox || s.live) ?? [];
  const rest = all?.filter((s) => !mine.includes(s)) ?? [];
  const row = (s: CpSecret) => (
    <li key={s.id}>
      <div>
        <b>{s.label}</b>
        <span className="muted">
          {s.used}
          {s.from && (s.have ? `. A deploy takes it from ${s.from}` : `. ${s.from} is not set in this checkout`)}
        </span>
      </div>
      {wheres.map((w) => (
        <button key={w} className={`ghost bordered small${s[w] ? '' : ' unset'}`} aria-expanded={open?.id === s.id && open.where === w} title={s[w] ? 'Set. XCiteDB never shows what it is. Click to set it anew' : 'Click to set it'} onClick={() => (setTyped(''), setOpen(open?.id === s.id && open.where === w ? null : { id: s.id, where: w }))}>
          {w === 'live' ? 'Live' : 'Sandbox'}: {s[w] === undefined ? 'unknown' : s[w] ? 'set' : 'not set'}
        </button>
      ))}
      {open?.id === s.id && (
        <form
          className="bk-secret"
          onSubmit={(e) => {
            e.preventDefault();
            void send(value);
          }}
        >
          <input type="password" autoFocus autoComplete="off" value={value} placeholder={`Value for ${open.where === 'live' ? 'live' : 'the sandbox'}`} aria-label={`Value of ${s.label}`} onChange={(e) => setTyped(e.target.value)} />
          <button className="primary small" disabled={busy || !value}>
            {open.where === 'live' ? 'Set it on live' : 'Set it'}
          </button>
          {s[open.where] && (
            <button type="button" className="ghost small" disabled={busy} onClick={() => void send(null)}>
              Clear it
            </button>
          )}
        </form>
      )}
    </li>
  );
  return (
    <div className="bk-one">
      <div className="bk-head">
        <button className="ghost small bk-back" onClick={back}>
          ← All
        </button>
        <h2>Secrets</h2>
      </div>
      <p className="muted">Passwords and keys that functions and plugins need. A value goes straight to XCiteDB. It is not written to any file, and nobody can read it back.</p>
      {problem && <Problem text={problem} />}
      {!all ? (
        !problem && <div className="muted">Reading…</div>
      ) : (
        <>
          {mine.length ? <ul className="bk-rows">{mine.map(row)}</ul> : <p>This project names none.</p>}
          {rest.length > 0 && (
            <details>
              <summary className="muted">{rest.length} more that XCiteDB can use</summary>
              <ul className="bk-rows">{rest.map(row)}</ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}
