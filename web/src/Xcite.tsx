// Connecting a project to XCiteDB: an offer in the form for new projects, and the box that signs
// in or up and has the server set the project's folder up. It shows only when asked for.

import { useEffect, useState, type FormEvent } from 'react';
import type { XciteAsk, XciteMade, XciteState } from '../../server/src/protocol.ts';
import { conn, type XciteAnswer } from './conn.ts';
import { hub } from './hub.ts';

const HIDE_KEY = 'lightshell.xcitedb.hideOffer';
const SITE = 'https://xcitedb.net';

/** One line in the form for a new project. Off unless ticked, and gone for good when it is not wanted. */
export function XciteOffer({ on, setOn }: { on: boolean; setOn: (on: boolean) => void }) {
  const [hidden, setHidden] = useState(() => localStorage.getItem(HIDE_KEY) === '1');
  if (hidden) return null;
  return (
    <div className="xcite-offer">
      <label className="check">
        <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} />
        Connect it to XCiteDB
      </label>
      <div className="muted">
        Optional: a database with user sign-in, permissions and version history, set up for your agent to use.{' '}
        <a href={SITE} target="_blank" rel="noreferrer">
          About XCiteDB
        </a>
        {' · '}
        <button
          type="button"
          className="link"
          title="Leave this out of the form. Ctrl+K still has “Connect to XCiteDB”."
          onClick={() => {
            localStorage.setItem(HIDE_KEY, '1');
            setOn(false);
            setHidden(true);
          }}
        >
          Don’t offer this
        </button>
      </div>
    </div>
  );
}

type Step = 'signIn' | 'signUp' | 'code' | 'verify' | 'approval';
const NEW_ORG = '+';

const setUpPrompt = (made: XciteMade, told: string) =>
  `This project is now connected to XCiteDB (project ${made.id}). Read the XCiteDB section of ${told} and the guide it names, then set the project up to use it: ` +
  'look at what is here, and propose what to store in XCiteDB and how, before you write any code.';

export function XciteBox({ proj, name, root, onClose }: { proj: string; name: string; root: string; onClose: () => void }) {
  const [state, setState] = useState<XciteState | null>(null);
  const [step, setStep] = useState<Step>('signIn');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [org, setOrg] = useState('');
  const [newOrg, setNewOrg] = useState('');
  const [title, setTitle] = useState(name);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [made, setMade] = useState<XciteMade | null>(null);

  const take = (r: XciteAnswer) => {
    if (r.state) {
      setState(r.state);
      const orgs = r.state.orgs ?? [];
      setOrg((cur) => (orgs.some((o) => o.id === cur) ? cur : (orgs[0]?.id ?? NEW_ORG)));
      if (r.state.email) setPassword('');
    }
    if (r.made) setMade(r.made);
    if (r.need) setStep(r.need);
    if (r.note) setNote(r.note);
    // Asked to confirm once more, by a sign-in from the page that asks for it.
    else if (r.need === 'verify' && step === 'verify') setNote('XCiteDB says the link has not been opened yet.');
  };
  const ask = async (a: XciteAsk): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setProblem(null);
    setNote(null);
    const r = await conn.xcite(proj, a);
    setBusy(false);
    if (r.ok) take(r);
    else setProblem(r.error ?? 'That did not work.');
    return r.ok;
  };
  useEffect(() => {
    void ask({ q: 'state' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proj]);
  useEffect(() => {
    // Work under way goes on in the server; the box stays to say how it ended.
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [busy, onClose]);

  const signedIn = !!state?.email;
  const go = (s: Step) => {
    setStep(s);
    setProblem(null);
    setNote(null);
  };
  const connect = async () => {
    const fresh = org === NEW_ORG;
    if (await ask({ q: 'connect', name: title, org: fresh ? undefined : org, newOrg: fresh ? newOrg : undefined })) return;
    // An organization may have been made before it failed, or the session may have ended.
    const r = await conn.xcite(proj, { q: 'state' });
    if (r.ok) take(r);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (signedIn) return void connect();
    if (step === 'code') return void ask({ q: 'code', code });
    if (step === 'signUp') return void ask({ q: 'signUp', email, password, org: newOrg });
    void ask({ q: 'signIn', email, password });
  };

  const site = state?.server ?? SITE;
  const ready = signedIn ? !!title.trim() && (org !== NEW_ORG || !!newOrg.trim()) : step === 'code' ? !!code.trim() : step === 'approval' ? false : !!email.trim() && !!password && (step !== 'signUp' || !!newOrg.trim());
  const action = signedIn ? 'Connect' : step === 'signUp' ? 'Create account' : step === 'verify' ? 'I opened the link' : 'Sign in';
  const doing = signedIn ? 'Connecting…' : step === 'signUp' ? 'Creating…' : 'Signing in…';
  const told = made?.told[0] ?? 'CLAUDE.md';

  return (
    <div className="palette-back">
      <div className="card xcite-box" role="dialog" aria-modal="true" aria-label="Connect to XCiteDB">
        <h1>{made ? 'Connected to XCiteDB' : `Connect “${name}” to XCiteDB`}</h1>
        {made ? (
          <>
            <ul className="xcite-made">
              <li>
                Project “{made.name}” on{' '}
                <a href={site} target="_blank" rel="noreferrer">
                  {site.replace(/^https?:\/\//, '')}
                </a>
              </li>
              <li>
                {made.box ? 'A sandbox to work in, with two made-up people to try the app as; its keys are' : 'Keys are'} in <code>.env.local</code>, which git ignores
              </li>
              {made.client && (
                <li>
                  <code>@xcitedbs/client</code> installed
                </li>
              )}
              {made.told.length > 0 && <li>Your agent is told how to use it, in {made.told.join(' and ')}</li>}
            </ul>
            <p>The key that can change live data is kept by lightshell, out of the project's files. Publish is what uses it.</p>
            {made.warning && (
              <div className="msg error" role="alert">
                {made.warning}
              </div>
            )}
            <div className="actions">
              <button type="button" className="ghost" onClick={onClose}>
                Close
              </button>
              <button
                type="button"
                className="primary"
                title="Writes the request into an agent tab. You read it and send it."
                onClick={() => {
                  hub.askClaude(setUpPrompt(made, told), { cwd: root, title: 'Set up XCiteDB' });
                  onClose();
                }}
              >
                Ask Claude to set it up
              </button>
            </div>
          </>
        ) : state?.connected ? (
          <>
            <p>
              This project has XCiteDB keys in <code>.env.local</code> already. To connect it anew, remove the XCITEDB lines there first.
            </p>
            <div className="actions">
              <button type="button" className="primary" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : (
          <form className="project-form" onSubmit={submit}>
            {!state && !problem && <div className="muted">One moment…</div>}
            {signedIn && (
              <>
                <div className="muted">
                  Signed in as {state.email}.{' '}
                  <button type="button" className="link" disabled={busy} onClick={() => void ask({ q: 'signOut' }).then(() => go('signIn'))}>
                    Sign out
                  </button>
                </div>
                <label>
                  Organization
                  <select value={org} onChange={(e) => setOrg(e.target.value)}>
                    {state.orgs?.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name}
                      </option>
                    ))}
                    <option value={NEW_ORG}>New organization…</option>
                  </select>
                </label>
                {org === NEW_ORG && (
                  <label>
                    Name of the new organization
                    <input value={newOrg} onChange={(e) => setNewOrg(e.target.value)} />
                  </label>
                )}
                <label>
                  Project name on XCiteDB
                  <input value={title} onChange={(e) => setTitle(e.target.value)} />
                </label>
                <div className="muted">
                  This makes the project and a sandbox to work in, writes the sandbox's keys to <code>.env.local</code>, installs the client, and adds a section to CLAUDE.md. Nothing is committed.
                </div>
              </>
            )}
            {state && !signedIn && (step === 'signIn' || step === 'signUp') && (
              <>
                <div className="seg" role="group" aria-label="Your XCiteDB account">
                  <button type="button" aria-pressed={step === 'signIn'} onClick={() => go('signIn')}>
                    I have an account
                  </button>
                  <button type="button" aria-pressed={step === 'signUp'} onClick={() => go('signUp')}>
                    Create an account
                  </button>
                </div>
                <label>
                  Email
                  <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus autoComplete="off" />
                </label>
                <label>
                  Password
                  <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
                </label>
                {step === 'signUp' && (
                  <label>
                    Organization
                    <input value={newOrg} onChange={(e) => setNewOrg(e.target.value)} placeholder="Your company, or your own name" />
                  </label>
                )}
                <div className="muted">Your password goes to {site.replace(/^https?:\/\//, '')} and is not kept by lightshell.</div>
              </>
            )}
            {!signedIn && step === 'code' && (
              <label>
                Code from your authenticator app
                <input value={code} onChange={(e) => setCode(e.target.value)} autoFocus inputMode="numeric" autoComplete="one-time-code" />
              </label>
            )}
            {!signedIn && step === 'verify' && (
              <>
                <p>Confirm your email address: open the link XCiteDB sent to {email}, then come back here.</p>
                <div className="muted">
                  No email?{' '}
                  <button type="button" className="link" disabled={busy} onClick={() => void ask({ q: 'resend', email }).then((ok) => ok && setNote('Sent again, if the account is waiting for it. It can take a minute.'))}>
                    Send it again
                  </button>
                  . You can also close this and connect later with Ctrl+K.
                </div>
              </>
            )}
            {!signedIn && step === 'approval' && <p>Your account was made, and an administrator of XCiteDB has to approve it first. Connect the project later with Ctrl+K, “Connect to XCiteDB”.</p>}
            {note && <div className="muted">{note}</div>}
            {problem && (
              <div className="msg error" role="alert">
                {problem}
              </div>
            )}
            <div className="actions">
              {!signedIn && (step === 'code' || step === 'verify') && (
                <button type="button" className="ghost" disabled={busy} onClick={() => go('signIn')}>
                  Back
                </button>
              )}
              <button type="button" className="ghost" disabled={busy} title="The project stays as it is" onClick={onClose}>
                Not now
              </button>
              {state && (signedIn || step !== 'approval') && (
                <button type="submit" className="primary" disabled={!ready || busy}>
                  {busy ? doing : action}
                </button>
              )}
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
