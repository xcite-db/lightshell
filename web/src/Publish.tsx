// Publishing: a panel beside whatever is on screen. It says what will change and what was checked,
// has one button, and then shows how it goes and where the app is.

import { useEffect, useState } from 'react';
import type { BackendChange, PublishLook, PublishRun } from '../../server/src/protocol.ts';
import { Access } from './Backend.tsx';
import { askBackend, forgetHealth, HOW_WORD, KIND_WORD, MANY_WORD, useHealth } from './backendData.ts';
import { ago } from './Changes.tsx';
import { conn } from './conn.ts';
import { hub } from './hub.ts';
import { Panel } from './WorkPanel.tsx';

const MARK = { todo: '○', doing: '', done: '✓', failed: '✕', skipped: '–' } as const;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function Going({ run, dir }: { run: PublishRun; dir: string }) {
  return (
    <section>
      <ul className="pb-steps" aria-live="polite">
        {run.steps.map((s) => (
          <li key={s.id} className={s.state}>
            <span className="pb-mark" aria-hidden="true">
              {s.state === 'doing' ? <span className="spinner" /> : MARK[s.state]}
            </span>
            {s.label}
            {s.note && <span className="muted"> · {s.note}</span>}
          </li>
        ))}
      </ul>
      {run.state !== 'done' && run.tail && <pre className="pb-tail">{run.tail.split('\n').slice(run.state === 'failed' ? -25 : -8).join('\n')}</pre>}
      {run.error && (
        <>
          <div className="msg error" role="alert">
            {run.error}
          </div>
          <button
            className="ghost bordered small"
            onClick={() =>
              hub.askClaude('Publishing did not work. Find the cause and fix it.', {
                cwd: dir,
                title: 'Fix publishing',
                notes: [{ title: 'What went wrong', text: `Step: ${run.steps.find((s) => s.state === 'failed')?.label ?? ''}\n${run.error}\n\nThe end of what it printed:\n\`\`\`\n${run.tail}\n\`\`\`` }],
              })
            }
          >
            Fix this
          </button>
        </>
      )}
    </section>
  );
}

export function PublishPanel({ proj, dir, name, onClose }: { proj: string; dir: string; name: string; onClose: () => void }) {
  const [look, setLook] = useState<PublishLook | null>(null);
  const [run, setRun] = useState<PublishRun | null>(null);
  /** The run is one the user saw end before: what is next is asked anew. */
  const [again, setAgain] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [site, setSite] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const read = async () => {
    setLook(null);
    setProblem(null);
    const r = await askBackend(proj, dir, { q: 'publishLook' });
    if (!r.ok || !r.look) return setProblem(r.error ?? 'It could not be looked at.');
    setLook(r.look);
  };
  useEffect(() => {
    void askBackend(proj, dir, { q: 'publishRun' }).then((r) => {
      if (r.run?.state === 'going') setRun(r.run);
      else void read();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proj, dir]);
  const going = run?.state === 'going';
  useEffect(() => {
    if (!going) return;
    const timer = window.setInterval(() => {
      if (conn.status !== 'online') return;
      void askBackend(proj, dir, { q: 'publishRun' }).then((r) => {
        if (!r.ok || !r.run) return;
        setRun(r.run);
        if (r.run.state !== 'going') forgetHealth(proj);
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [going, proj, dir]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);

  const start = async () => {
    if (!look) return;
    setBusy(true);
    const r = await askBackend(proj, dir, { q: 'publish', name: site ?? look.name, planHash: look.backend?.changes.length ? look.backend.planHash : undefined });
    setBusy(false);
    if (!r.ok || !r.run) return setProblem(r.error ?? 'It could not be started.');
    setAgain(false);
    setRun(r.run);
  };
  const undo = async () => {
    if (!confirm('Show the site as it was the time before? Functions, rules and data stay as they are now.')) return;
    setBusy(true);
    const r = await askBackend(proj, dir, { q: 'publishUndo' });
    setBusy(false);
    if (!r.ok) return setProblem(r.error ?? 'It could not be undone.');
    setNote(r.note ?? null);
    void read();
  };
  const health = useHealth(proj, !!look?.last);
  const showRun = run && !again;
  const unsafe = look?.check?.bad.length ?? 0;
  const changes = look?.backend?.changes ?? [];
  const one = (x: BackendChange) => (
    <li key={x.kind + x.name}>
      <b>
        {KIND_WORD[x.kind]} {x.name}
      </b>{' '}
      <span className="muted">{x.kind === 'agent' || x.kind === 'plugin' ? HOW_WORD[x.how] : (x.says ?? HOW_WORD[x.how])}</span>
      {x.risky && <span className="badge bad">open to everybody</span>}
    </li>
  );
  // A long list is folded by kind, except for what has to be seen before publishing.
  const kinds = changes.length > 12 ? [...new Set(changes.map((x) => x.kind))].map((k) => [k, changes.filter((x) => x.kind === k && !x.risky && x.how !== 'removed')] as const) : [];
  const many = kinds.filter(([, l]) => l.length > 3);
  const few = changes.filter((x) => !many.some(([, l]) => l.includes(x)));

  return (
    <div className="pb">
      <Panel label="Publish" onClose={onClose} head={<b>Publish {name}</b>}>
        {showRun ? (
          <>
            {run.state === 'done' && run.url && (
              <section className="pb-done">
                <h2>It is live</h2>
                <a className="pb-link" href={run.url} target="_blank" rel="noreferrer">
                  {run.url.replace('https://', '')}
                </a>
                <div className="wk-row">
                  <button className="primary small" onClick={() => void navigator.clipboard?.writeText(run.url!).then(() => setNote('Copied.'), () => setNote('It could not be copied here.'))}>
                    Copy the link
                  </button>
                  {note && <span className="muted">{note}</span>}
                </div>
              </section>
            )}
            <Going run={run} dir={dir} />
            {!going && (
              <button
                className="ghost bordered small pb-again"
                onClick={() => {
                  setAgain(true);
                  setNote(null);
                  void read();
                }}
              >
                {run.state === 'failed' ? 'Try again' : 'Back'}
              </button>
            )}
          </>
        ) : problem && !look ? (
          <section>
            <div className="msg error" role="alert">
              {problem}
            </div>
            <button className="ghost bordered small pb-again" onClick={() => void read()}>
              Try again
            </button>
          </section>
        ) : !look ? (
          <div className="muted">
            <span className="spinner" /> Looking at what would change…
          </div>
        ) : (
          <>
            {look.last && (
              <section>
                <a className="pb-link" href={look.last.url} target="_blank" rel="noreferrer">
                  {look.last.url.replace('https://', '')}
                </a>
                <div className="muted">
                  Published {ago(look.last.at)}
                  {health ? ` · ${health.note}` : ''}
                </div>
              </section>
            )}
            <section>
              <h3>What changes</h3>
              <ul className="pb-what">
                <li>
                  <b>Site</b>{' '}
                  <span className="muted">
                    {!look.last ? 'the first time' : look.commits !== undefined ? (look.commits || look.dirty ? [look.commits ? plural(look.commits, 'commit') : '', look.dirty ? `${plural(look.dirty, 'file')} not committed` : ''].filter(Boolean).join(', ') : 'nothing new since the last time') : 'as it is in the files now'}
                    {look.branch ? `, from ${look.branch}` : ''}
                  </span>
                </li>
                {few.map(one)}
                {many.map(([kind, l]) => (
                  <li key={kind}>
                    <details>
                      <summary>
                        <b>{plural(l.length, KIND_WORD[kind].toLowerCase(), MANY_WORD[kind])}</b> <span className="muted">{(['new', 'changed'] as const).map((h) => [l.filter((x) => x.how === h).length, HOW_WORD[h]] as const).filter(([n]) => n).map(([n, word]) => (n === l.length ? word : `${n} ${word}`)).join(', ')}</span>
                      </summary>
                      <ul>{l.map(one)}</ul>
                    </details>
                  </li>
                ))}
                {look.backend && !changes.length && !look.backend.error && (
                  <li>
                    <b>Backend</b> <span className="muted">nothing to change</span>
                  </li>
                )}
              </ul>
              {look.backend?.error && (
                <div className="msg error" role="alert">
                  {look.backend.error}
                </div>
              )}
              {look.backend && <div className="muted">Data in the sandbox is not published. Live data stays as it is.</div>}
            </section>
            {look.check && (
              <section>
                <h3>Who can reach the data</h3>
                <Access check={look.check} dir={dir} brief />
              </section>
            )}
            {look.blocked ? (
              <section className="pb-blocked">
                <h3>First, once</h3>
                <p>
                  {look.host} shows your site to the world. {look.blocked.why}
                </p>
                <div className="wk-row">
                  {look.blocked.command && (
                    <button className="primary small" title={`Puts “${look.blocked.command}” in a shell tab, for you to run`} onClick={() => conn.send({ type: 'shellReveal', proj, text: look.blocked!.command! })}>
                      {/login/.test(look.blocked.command) ? 'Sign in' : 'Install it'} in a shell tab
                    </button>
                  )}
                  <button className="ghost bordered small" onClick={() => void read()}>
                    I have done that
                  </button>
                </div>
              </section>
            ) : (
              <section>
                {!look.linked && (
                  <label className="pb-name">
                    Name of the site on {look.host}
                    <input value={site ?? look.name} spellCheck={false} onChange={(e) => setSite(e.target.value)} />
                  </label>
                )}
                {!look.linked && (
                  <div className="muted">
                    It goes to the {look.host} account {look.account}. {look.host === 'Vercel' && 'Vercel’s free plan is for personal use that makes no money; for a business, use a paid one.'}
                  </div>
                )}
                {problem && (
                  <div className="msg error" role="alert">
                    {problem}
                  </div>
                )}
                <button className={`${unsafe ? 'ghost bordered' : 'primary'} pb-go`} disabled={busy || !!look.backend?.error || !(site ?? look.name).trim()} onClick={() => void start()}>
                  {unsafe ? 'Publish anyway' : look.last ? 'Publish the changes' : 'Publish'}
                </button>
                <div className="muted">{look.test ? <>Runs <code>{look.test}</code> and builds the site first. If either fails, nothing is published.</> : 'Builds the site first. If that fails, nothing is published.'}</div>
              </section>
            )}
            {note && <div className="muted">{note}</div>}
            {look.undo && (
              <button className="link pb-undo" disabled={busy} onClick={() => void undo()}>
                Go back to the version before
              </button>
            )}
          </>
        )}
      </Panel>
    </div>
  );
}
