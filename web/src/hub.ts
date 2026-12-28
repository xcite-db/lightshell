// What one tab asks of another: a Claude tab with a request written out, the Changes tab on a
// turn's changes, the Issues tab on an issue. The app fills in the actions; panes call them.

import { useEffect, useSyncExternalStore } from 'react';
import type { ImageData, ProjectView, TabType } from '../../server/src/protocol.ts';

type TabView = ProjectView['tabs'][number];

/** Something for an agent to read beside the message: a request that failed, a log. */
export interface DraftNote {
  title: string;
  text: string;
}

export interface NewTabOptions {
  title?: string;
  /** Agent tabs: which agent; the server's default one when left out. */
  agent?: string;
  /** Claude tabs: text to put in the message box, not sent until the user sends it. */
  draft?: string;
  /** Claude tabs: pictures to attach to that message. */
  images?: ImageData[];
  /** Claude tabs: what goes along with that message, each shown as a chip. */
  notes?: DraftNote[];
  /** Called with the new tab's proj#tab key before it is shown. */
  then?: (key: string) => void;
}

/** What a Changes tab is asked to show. */
export interface ChangesWant {
  /** What a Claude turn changed, between two snapshots. */
  /** `what` names it when it is not a turn: "item 12". */
  turn?: { from: string; to: string; what?: string };
  /** The commits that changed this file. */
  history?: string;
}

/** What an Issues tab is asked to show. */
export interface IssuesWant {
  issue?: number;
  pull?: number;
  /** A workflow run, by its id; or just the runs with `runs`. */
  run?: number;
  runs?: boolean;
  /** A new issue, filled in. `shot`: a screenshot for it is on the clipboard. */
  draft?: { title: string; body: string; shot?: boolean };
}

/** What a Tasks tab is asked to show. */
export interface WorkWant {
  item?: number;
  plan?: string;
}

/** What a Backend tab is asked to show. */
export interface BackendWant {
  /** An element, such as function/hello; `secrets`, `check`, `wrong` or `tests`; unset for how the deploys stand. */
  id?: string;
  /** Of a function, how it ran: in the sandbox, or live. */
  view?: 'runs' | 'liveRuns';
  where?: 'sandbox' | 'live';
}

const wants = new Map<string, unknown>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

/** Leaves a request for the tab with this proj#tab key; it takes it when it is on screen. */
export function want(key: string, w: ChangesWant | IssuesWant | WorkWant | BackendWant): void {
  wants.set(key, { ...w });
  for (const fn of listeners) fn();
}

/** Calls `take` with each request left for this tab, once. */
export function useWant<T>(key: string, take: (w: T) => void): void {
  const w = useSyncExternalStore(subscribe, () => wants.get(key)) as T | undefined;
  useEffect(() => {
    if (w === undefined) return;
    wants.delete(key);
    take(w);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [w]);
}

/** Issues tabs, by proj#tab, in which a comment or a new issue is being written. */
export const writingIssue = new Set<string>();
export function useWriting(key: string, typed: boolean): void {
  useEffect(() => {
    if (typed) writingIssue.add(key);
    return () => void writingIssue.delete(key);
  }, [key, typed]);
}

export const hub = {
  /** Opens a tab in the project on screen. */
  newTab: (_kind: TabType, _cwd?: string, _options?: NewTabOptions): void => undefined,
  /**
   * Writes a request into the message box of a Claude tab working in the checkout of `cwd`,
   * a new tab when there is none, and shows it. Nothing is sent: the user reads it first.
   */
  askClaude: (_text: string, _o: { cwd?: string; title: string; images?: ImageData[]; notes?: DraftNote[] }): void => undefined,
  /** Shows the Changes tab of the checkout `cwd` is in. */
  openChanges: (_cwd?: string, _w?: ChangesWant): void => undefined,
  /** Shows the project's Issues tab. */
  openIssues: (_w: IssuesWant): void => undefined,
  /** Shows the project's Tasks tab, at an item or a plan. */
  openWork: (_w: WorkWant): void => undefined,
  /** Shows the project's Backend tab, on the checkout `cwd` is in. */
  openBackend: (_w?: BackendWant, _cwd?: string): void => undefined,
  /** Shows a Browser tab as a test person sees it. */
  showAs: (_person: string): void => undefined,
  /** Opens the panel that publishes the project. */
  publish: (): void => undefined,
  /** The project's folder in the checkout that is on screen. */
  checkout: (): string | undefined => undefined,
  showTab: (_tab: string): void => undefined,
  /** A Claude tab that is in the middle of a turn in the checkout `cwd` is in. */
  workingClaude: (_cwd: string | undefined): TabView | undefined => undefined,
  /** What the agent of an agent tab is called. */
  agentName: (_tab: TabView): string => 'Claude',
  /** The agent tabs in the checkout `cwd` is in. */
  claudeTabs: (_cwd: string | undefined): TabView[] => [],
};

/** Asks before something that changes files under a Claude that is working there. */
export function mayDisturb(cwd: string | undefined, doing: string): boolean {
  const t = hub.workingClaude(cwd);
  return !t || confirm(`${hub.agentName(t)} is in the middle of a turn in this checkout (tab “${t.title}”). ${doing} now changes files under it. Go on anyway?`);
}

/** The issue a branch was made for, from a name like issue-12-fix-login; 0 when none. */
export const issueOf = (branch: string | undefined): number => Number(/^issue-(\d+)(?:-|$)/.exec(branch ?? '')?.[1] ?? 0);
