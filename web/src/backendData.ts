// What the app knows of each checkout's backend on XCiteDB, shared by all that show some of it.

import { useEffect } from 'react';
import type { BackendAnswer, BackendAsk, BackendChange, BackendRun, BackendState, PageProblem } from '../../server/src/protocol.ts';
import { conn, useConn } from './conn.ts';

export type Backend = BackendState;
const states = new Map<string, Backend>();
const version = new Map<string, number>();
const loading = new Map<string, Promise<void>>();
const keyOf = (proj: string, dir: string) => `${proj}@${dir}`;

export const askBackend = (proj: string, dir: string | undefined, ask: BackendAsk): Promise<BackendAnswer> => conn.backend(proj, dir, ask);

export function loadBackend(proj: string, dir: string): Promise<void> {
  const k = keyOf(proj, dir);
  let going = loading.get(k);
  if (!going) {
    going = askBackend(proj, dir, { q: 'state' }).then((r) => {
      loading.delete(k);
      if (!r.ok || !r.state || JSON.stringify(states.get(k)) === JSON.stringify(r.state)) return;
      states.set(k, r.state);
      conn.redraw();
    });
    loading.set(k, going);
  }
  return going;
}

conn.tap((m) => {
  if (m.type !== 'backendChanged') return;
  version.set(m.proj, (version.get(m.proj) ?? 0) + 1);
  for (const k of states.keys()) if (k.startsWith(`${m.proj}@`)) void loadBackend(m.proj, k.slice(m.proj.length + 1));
  conn.redraw();
});

/** The backend of a checkout as last heard; undefined until then. It is looked at again on coming back to the window. */
export function useBackend(proj: string | undefined, dir: string | undefined): Backend | undefined {
  const c = useConn();
  const online = c.status === 'online';
  useEffect(() => {
    if (!proj || !dir || !online) return;
    const look = () => void loadBackend(proj, dir);
    look();
    window.addEventListener('focus', look);
    return () => window.removeEventListener('focus', look);
  }, [proj, dir, online]);
  return proj && dir ? states.get(keyOf(proj, dir)) : undefined;
}
/** Goes up whenever a sandbox, or what is in it, was changed from here. */
export const backendVersion = (proj: string): number => version.get(proj) ?? 0;

/** What the published app was found to be, kept for a few minutes. */
const healths = new Map<string, { at: number; health: NonNullable<BackendAnswer['health']> }>();
export function useHealth(proj: string, on: boolean): NonNullable<BackendAnswer['health']> | undefined {
  useConn();
  useEffect(() => {
    if (!on) return;
    const look = () => {
      if (document.hidden || Date.now() - (healths.get(proj)?.at ?? 0) < 60_000) return;
      void askBackend(proj, undefined, { q: 'health' }).then((r) => {
        if (!r.ok || !r.health) return;
        healths.set(proj, { at: Date.now(), health: r.health });
        conn.redraw();
      });
    };
    look();
    const timer = window.setInterval(look, 5 * 60_000);
    return () => clearInterval(timer);
  }, [proj, on]);
  return healths.get(proj)?.health;
}
export const forgetHealth = (proj: string): void => void healths.delete(proj);

export const KIND_WORD: Record<BackendChange['kind'], string> = { function: 'Function', rule: 'Rule', job: 'Automatic job', setting: 'Setting' };
export const HOW_WORD: Record<BackendChange['how'], string> = { new: 'new', changed: 'changed', removed: 'removed' };

const fence = '```';
/** A problem on a page, as an agent needs it. */
export const problemNote = (p: PageProblem): string =>
  [
    p.text,
    p.url ? `Request: ${p.method} ${p.url}${p.status ? `, answered ${p.status}` : ''}` : '',
    p.reason ? `Reason given: ${p.reason}` : '',
    p.fix ? `What XCiteDB says would help: ${p.fix}` : '',
    p.body ? `The answer:\n${fence}\n${p.body}\n${fence}` : '',
    p.then ? `The page then failed with:\n${fence}\n${p.then}\n${fence}` : '',
    p.logs?.length ? `What the function ${p.fn} logged meanwhile:\n${fence}\n${p.logs.join('\n')}\n${fence}` : '',
  ]
    .filter(Boolean)
    .join('\n');
/** A run of a function that failed, as an agent needs it. */
export const runNote = (name: string, r: BackendRun, input?: string): string =>
  [
    `The function ${name} failed${r.who ? ` when ${r.who} called it` : ''}.`,
    input ? `Input:\n${fence}json\n${input}\n${fence}` : '',
    r.error ? `Error:\n${fence}\n${r.error}\n${fence}` : '',
    r.logs.length ? `It logged:\n${fence}\n${r.logs.map((l) => `[${l.level}] ${l.text}`).join('\n')}\n${fence}` : 'It logged nothing.',
  ]
    .filter(Boolean)
    .join('\n');

/** The function, rule or job that a file of the backend is about. */
export function partOf(path: string): { kind: 'function' | 'rule' | 'job'; name: string } | undefined {
  const m = /(?:^|[\\/])xcitedb[\\/]control-plane[\\/](functions|policies|triggers)[\\/]([^\\/]+)/.exec(path);
  if (!m) return undefined;
  return { kind: m[1] === 'functions' ? 'function' : m[1] === 'policies' ? 'rule' : 'job', name: m[2].replace(/\.(json|ya?ml)$/, '') };
}
