// Keeps a project's work queue and plans as GitHub issues too, for a project that asks for it
// (.lightshell/settings.json, "github": { "mirror": true }).
//
// The files stay what the queue is; the issues are a copy that others can see, talk about and
// close. Each item and each plan gets one issue. What is sent: the title, the text with the
// progress as a task list, and whether it is open. What is taken back: only whether the issue is
// open, so closing an issue on GitHub finishes the item and reopening it puts it back in the queue.
// An issue that was there before the item (one put in the queue from the Issues tab) keeps its own
// text; only its being open or closed is shared.
//
// Which side changed is told from `mirrored` in the item's heading: what the two agreed on last.

import { createHash } from 'node:crypto';
import { ghIssueCreate, ghIssueEdit, ghIssueState, ghIssueStates } from './github.js';
import type { WorkItem, WorkPlan } from './protocol.js';
import { formatProgress, listPlans, listWork, updatePlan, updateWork } from './work.js';

const sum = (s: string): string => createHash('sha1').update(s).digest('hex').slice(0, 12);
/** `mirrored` is "open|closed HASH"; the hash is "-" for an issue whose text is not lightshell's. */
const read = (m: string | undefined): { open?: boolean; hash?: string } => {
  const [state, hash] = (m ?? '').split(' ');
  return state === 'open' || state === 'closed' ? { open: state === 'open', hash } : {};
};
const write = (open: boolean, hash: string): string => `${open ? 'open' : 'closed'} ${hash}`;

function itemText(w: WorkItem, plan: WorkPlan | undefined): string {
  return [
    ...(w.body ? [w.body, ''] : []),
    ...(w.progress ? ['### Progress', '', ...formatProgress(w.progress), ''] : []),
    '---',
    `*Item ${w.id} of the work queue (\`${w.file}\`)${plan ? ` · plan: ${plan.issue ? `#${plan.issue}` : plan.title}` : ''} · ${w.status}${w.tags.length ? ` · ${w.tags.join(', ')}` : ''}*`,
  ].join('\n');
}

function planText(p: WorkPlan, items: WorkItem[]): string {
  const mine = items.filter((w) => w.plan === p.id);
  return [
    ...(p.body ? [p.body, ''] : []),
    ...(mine.length ? ['### Items', '', ...mine.map((w) => `- [${w.status === 'done' ? 'x' : ' '}] ${w.issue ? `#${w.issue}` : w.title}${w.issue ? '' : ` (item ${w.id})`}`), ''] : []),
    '---',
    `*A plan of the work queue (\`${p.file}\`) · ${p.status}*`,
  ].join('\n');
}

export interface Mirrored {
  /** Something in the files changed. */
  changed: boolean;
  /** What was done, in a sentence. */
  text: string;
}

/** Brings the issues and the files in line. `root` is where gh runs: the project's folder. */
export async function mirrorWork(root: string): Promise<Mirrored> {
  const first = await pass(root);
  if (!first.took) return first;
  // What was taken from GitHub changed the files, and so what the issues should say.
  await pass(root);
  return first;
}

async function pass(root: string): Promise<Mirrored & { took: boolean }> {
  const issues = await ghIssueStates(root);
  const count = { opened: 0, closed: 0, reopened: 0, updated: 0, finished: 0, requeued: 0 };
  let changed = false;
  let took = false;

  /** One item or plan against its issue: returns what to remember, or undefined when nothing is to be kept. */
  const one = async (
    what: { issue?: number; mirrored?: string; open: boolean; title: string; text: string },
    took: (open: boolean) => Promise<void>,
  ): Promise<{ issue: number; mirrored: string } | undefined> => {
    const hash = sum(`${what.title}\n${what.text}`);
    if (!what.issue) {
      // What is finished before it was ever mirrored needs no issue.
      if (!what.open) return undefined;
      const made = await ghIssueCreate(root, what.title, what.text);
      if (!made.number) return undefined;
      count.opened++;
      return { issue: made.number, mirrored: write(true, hash) };
    }
    const there = issues.get(what.issue);
    if (!there) return undefined;
    const was = read(what.mirrored);
    // An issue met for the first time: its state is what was agreed, and its text is its own.
    const wasOpen = was.open ?? there.open;
    const ours = was.hash ?? '-';
    let open = there.open;
    if (what.open !== wasOpen && there.open === wasOpen) {
      await ghIssueState(root, what.issue, what.open);
      if (what.open) count.reopened++;
      else count.closed++;
      open = what.open;
    } else if (there.open !== wasOpen && what.open === wasOpen) {
      await took(there.open);
    }
    let kept = ours;
    if (ours !== '-' && ours !== hash) {
      await ghIssueEdit(root, what.issue, what.title, what.text);
      count.updated++;
      kept = hash;
    }
    const mirrored = write(open, kept);
    return mirrored === what.mirrored ? undefined : { issue: what.issue, mirrored };
  };

  // Plans first, so that an item can name its plan's issue.
  let items = await listWork(root);
  for (const p of await listPlans(root)) {
    const keep = await one({ issue: p.issue, mirrored: p.mirrored, open: p.status !== 'done', title: `Plan: ${p.title}`, text: planText(p, items) }, async (open) => {
      await updatePlan(root, p.id, { status: open ? 'active' : 'done' });
      changed = true;
      took = true;
    });
    if (keep) {
      await updatePlan(root, p.id, keep);
      changed = true;
    }
  }
  const plans = await listPlans(root);
  for (const w of items) {
    const keep = await one({ issue: w.issue, mirrored: w.mirrored, open: w.status !== 'done', title: w.title, text: itemText(w, plans.find((p) => p.id === w.plan)) }, async (open) => {
      await updateWork(root, w.id, open ? { status: 'todo', tab: null, branch: null, base: null, note: 'Its issue was reopened on GitHub.' } : { status: 'done', note: 'Its issue was closed on GitHub.' });
      if (open) count.requeued++;
      else count.finished++;
      changed = true;
      took = true;
    });
    if (keep) {
      await updateWork(root, w.id, keep);
      changed = true;
    }
  }
  // The plans' lists name the issues their items have just been given.
  if (count.opened) {
    items = await listWork(root);
    for (const p of await listPlans(root)) {
      const text = planText(p, items);
      const hash = sum(`Plan: ${p.title}\n${text}`);
      const was = read(p.mirrored);
      if (!p.issue || was.open === undefined || !was.hash || was.hash === '-' || was.hash === hash) continue;
      await ghIssueEdit(root, p.issue, `Plan: ${p.title}`, text);
      await updatePlan(root, p.id, { mirrored: write(was.open, hash) });
    }
  }

  const said = [
    count.opened && `${count.opened} issue${count.opened === 1 ? '' : 's'} opened`,
    count.updated && `${count.updated} updated`,
    count.closed && `${count.closed} closed`,
    count.reopened && `${count.reopened} reopened`,
    count.finished && `${count.finished} item${count.finished === 1 ? '' : 's'} finished because the issue was closed`,
    count.requeued && `${count.requeued} put back in the queue because the issue was reopened`,
  ].filter(Boolean);
  return { changed, took, text: said.length ? `${said.join(', ')}.` : 'The issues and the queue already agree.' };
}
