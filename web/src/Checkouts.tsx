// All the work in a project's repository at once: every checkout (the project's folder and its
// worktrees) with what is not committed and not in the default branch, the agents working in each,
// and the branches that are not checked out anywhere.

import { useState } from 'react';
import type { CheckoutState, CheckoutUser, LooseBranch, ProjectView } from '../../server/src/protocol.ts';
import { ago } from './Changes.tsx';
import { useConn } from './conn.ts';
import { hub } from './hub.ts';

const count = (n: number, what: string) => `${n} ${n === 1 ? what : `${what}s`}`;
export const folderOf = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
export const branchOf = (w: { branch?: string; head?: string; path: string }): string => w.branch || (w.head ? `at ${w.head}` : folderOf(w.path));

/** The agents of a checkout, by the names of their tabs; a click shows the tab. */
export function Users({ project, users, all }: { project: ProjectView; users: CheckoutUser[]; all?: boolean }) {
  const c = useConn();
  const known = users.flatMap((u) => {
    const t = project.tabs.find((x) => x.id === u.tab);
    return t ? [{ ...u, t }] : [];
  });
  const here = known.filter((u) => u.now);
  // Who was here before matters when nobody is here now, or when all of it is asked for.
  const before = known.filter((u) => !u.now && u.at).slice(0, all ? 8 : here.length ? 0 : 1);
  if (!here.length && !before.length) return <span className="muted">no session</span>;
  return (
    <>
      {[...here, ...before].map((u) => (
        <button
          key={u.tab}
          className={`co-user${u.now ? '' : ' past'}`}
          title={`${u.now ? (u.t.busy ? 'Is working here now' : 'Works here') : 'Worked here earlier; is in another checkout now'}${u.at ? `\nLast seen working here ${ago(u.at)}` : ''}\nClick to go to its tab`}
          onClick={() => hub.showTab(u.tab)}
        >
          {u.now && u.t.busy ? <span className="spinner" /> : <span aria-hidden="true">{c.agentOf(project.id, u.tab).glyph}</span>}
          <span className="co-user-name">{u.t.title}</span>
          {!u.now && u.at ? <span className="muted">{ago(u.at)}</span> : null}
        </button>
      ))}
    </>
  );
}

/** What a checkout holds that is not where it is going yet. */
export function Standing({ w, main, brief }: { w: CheckoutState; main?: string; brief?: boolean }) {
  const side = !!main && !!w.branch && w.branch !== main;
  return (
    <>
      {w.files ? (
        <span className="co-files" title={`${count(w.files, 'file')} changed and not committed`}>
          ●{w.files}
          {brief ? '' : ' uncommitted'}
        </span>
      ) : null}
      {side && w.own ? (
        <span className="co-own" title={`${count(w.own, 'commit')} on this branch that ${w.own === 1 ? 'is' : 'are'} not in ${main}`}>
          +{count(w.own, 'commit')}
        </span>
      ) : null}
      {side && w.merged && !w.files ? (
        <span className="muted" title={`Everything committed here is in ${main}`}>
          all in {main}
        </span>
      ) : null}
      {w.ahead ? <span title={`${count(w.ahead, 'commit')} to push`}>↑{w.ahead}</span> : null}
      {w.behind ? <span title={`${count(w.behind, 'commit')} to pull`}>↓{w.behind}</span> : null}
      {w.merging ? <span className="co-files">merging</span> : null}
      {!w.files && !w.own && !w.ahead && !w.behind && !w.merging && !(side && w.merged) ? <span className="muted">clean</span> : null}
    </>
  );
}

/** The row over a Changes tab: which checkout or branch it shows, and what the others hold. */
export function CheckoutRail({
  project,
  at,
  branch,
  onCheckout,
  onBranch,
}: {
  project: ProjectView;
  /** The folder of the checkout shown. */
  at: string | undefined;
  /** The branch shown by itself, when it is not a checkout. */
  branch?: string;
  onCheckout: (w: CheckoutState) => void;
  onBranch: (b: LooseBranch) => void;
}) {
  const c = useConn();
  const o = c.overview.get(project.id);
  const [merged, setMerged] = useState(false);
  if (!o?.ok || (o.checkouts.length < 2 && !o.branches.length)) return null;
  const open = o.branches.filter((b) => !b.merged);
  const done = o.branches.filter((b) => b.merged);
  const showDone = merged || done.some((b) => b.name === branch);
  const loose = (b: LooseBranch) => (
    <div key={b.name} className={`co-card loose${branch === b.name ? ' current' : ''}`}>
      <button className="co-pick" aria-pressed={branch === b.name} title={`${b.name} is not checked out anywhere.\n${b.subject ?? ''}\nClick to see what it adds to ${o.defaultBranch}`} onClick={() => onBranch(b)}>
        <span className="co-name">⑂ {b.name}</span>
        <span className="co-line">
          {b.own ? <span className="co-own">+{count(b.own, 'commit')}</span> : <span className="muted">all in {o.defaultBranch}</span>}
        </span>
      </button>
      <span className="co-line co-who muted">{b.date ? ago(b.date) : ''}</span>
    </div>
  );
  return (
    <div className="co-rail" role="group" aria-label="Checkouts and branches of this repository">
      {o.checkouts.map((w) => {
        const current = !branch && w.path === at;
        return (
          <div key={w.path} className={`co-card${current ? ' current' : ''}`}>
            <button className="co-pick" aria-pressed={current} disabled={w.missing} title={`${w.path}\n${w.missing ? 'The folder is gone' : w.subject ?? ''}`} onClick={() => onCheckout(w)}>
              <span className="co-name">
                ⑂ {branchOf(w)} <span className="co-dir">{w.main ? `${folderOf(w.path)} (main folder)` : folderOf(w.path)}</span>
              </span>
              <span className="co-line">{w.missing ? <span className="muted">folder is gone</span> : <Standing w={w} main={o.defaultBranch} />}</span>
            </button>
            <span className="co-line co-who">
              <Users project={project} users={w.users} />
            </span>
          </div>
        );
      })}
      {open.map(loose)}
      {done.length > 0 && (
        <button className="co-more" aria-expanded={showDone} title={`Branches that are not checked out and whose commits are all in ${o.defaultBranch}`} onClick={() => setMerged(!showDone)}>
          {showDone ? '‹ hide' : `${count(done.length, 'other branch').replace('branchs', 'branches')}, all in ${o.defaultBranch}`}
        </button>
      )}
      {showDone && done.map(loose)}
    </div>
  );
}
