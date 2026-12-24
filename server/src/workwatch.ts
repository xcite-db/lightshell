// What an agent's session is seen doing, and the report it is asked for when it says nothing.
//
// Two ways of knowing how the work on an item goes that do not depend on what the agent writes in
// the conversation:
//
//   Watching. Every agent reports its tool calls to lightshell, so each tab's turn can be summed
//   up as it happens: how many calls, which files it changed, what it is at now, what failed.
//
//   Asking. A report costs a round of the model, so it is not asked for at every step, but at
//   three moments: when the work on an item begins (half a minute in, with nothing recorded yet),
//   when a turn that changed things ends with steps still open or nothing recorded, and by the
//   clock, once the agent has worked on its item for a while (five minutes unless the project
//   says otherwise) since where it stands was last recorded. An agent that can be spoken to in the
//   middle of a turn and held at the end of one (Claude, by hooks) is told then to record it. Any
//   other agent gets one more message when its turn is over, outside the conversation, and its
//   answer is read here and written to the item.
//
// The words are the same for every agent; only how they reach it differs.

import { createHash } from 'node:crypto';
import type { WorkActivity, WorkItem, WorkProgress } from './protocol.js';
import { formatProgress } from './work.js';

/** Tools that change the checkout, by the names the agents here give them. */
const CHANGES = /^(edit|write|multiedit|notebookedit|delete|bash|powershell|shell|apply_patch)$/i;
const RUNS = /^(bash|powershell|shell)$/i;
const WRITES_FILE = /^(edit|write|multiedit|notebookedit|delete|apply_patch)$/i;

const str = (x: unknown): string => (typeof x === 'string' ? x : '');

/** A tool call in a few words: "Edit src/app.ts", "Bash npm test". */
export function toolLabel(name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const about = str(i.file_path) || str(i.path) || str(i.notebook_path) || str(i.command) || str(i.pattern) || str(i.url) || str(i.query) || str(i.description);
  const short = name.replace(/^mcp__/, '').replace(/__/g, ' ');
  return `${short}${about ? ` ${about.replace(/\s+/g, ' ').slice(0, 80)}` : ''}`;
}

/** What one tab's agent is seen doing, turn by turn. */
export class TurnWatch {
  private cur: WorkActivity | undefined;
  private last: WorkActivity | undefined;
  /** Calls of this turn that may have changed the checkout. */
  changing = 0;
  /** How long the turns before this one worked since where the item stands was last recorded. */
  private before = 0;
  /** When that was recorded, if during this turn; and when the agent was last told to. */
  private recordedAt = 0;
  private toldAt = 0;

  /** The user said something to the agent: it starts a turn, or reaches one that is under way. */
  ask(text: string): void {
    const now = Date.now();
    const line = (text.split('\n').find((l) => l.trim()) ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (!line) return;
    if (this.cur) this.cur.then = line;
    else this.cur = { since: now, at: now, tools: 0, files: [], failed: 0, asked: line };
  }

  /** The agent said something in the conversation. */
  say(text: string): void {
    const said = text.replace(/\s+/g, ' ').trim();
    if (!said) return;
    const now = Date.now();
    const c = (this.cur ??= { since: now, at: now, tools: 0, files: [], failed: 0 });
    c.said = said.length > 400 ? `${said.slice(0, 399)}…` : said;
    c.at = now;
  }

  /** Answers the file the call writes when it is the first file the turn writes. */
  tool(name: string, input: unknown): string | undefined {
    const now = Date.now();
    const c = (this.cur ??= { since: now, at: now, tools: 0, files: [], failed: 0 });
    c.tools++;
    c.at = now;
    c.last = toolLabel(name, input);
    c.recent = [...(c.recent ?? []), c.last].slice(-6);
    // The same command again and again is what being stuck often looks like.
    if (RUNS.test(name)) {
      const n = (this.runs.get(c.last) ?? 0) + 1;
      this.runs.set(c.last, n);
      this.lastRun = c.last;
      if (n >= 3 && n >= (c.again?.what === c.last ? 0 : (c.again?.times ?? 0))) c.again = { what: c.last, times: n, failed: this.fails.get(c.last) ?? 0 };
    } else this.lastRun = '';
    if (CHANGES.test(name)) this.changing++;
    if (RUNS.test(name)) this.shell = true;
    const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const file = str(i.file_path) || str(i.path) || str(i.notebook_path);
    if (file && WRITES_FILE.test(name)) c.wroteAt = now;
    if (!file || !WRITES_FILE.test(name) || c.files.includes(file) || c.files.length >= 50) return undefined;
    c.files.push(file);
    return this.wrote++ ? undefined : file;
  }
  /**
   * Files git shows changed since the turn that began at `since`, which no call was seen writing:
   * a shell command changes files as well as an edit does. Answers the first, when it is the first
   * file the turn under way is known to have changed.
   */
  found(since: number, files: string[]): string | undefined {
    const c = this.cur?.since === since ? this.cur : this.last?.since === since ? this.last : undefined;
    const add = c ? files.filter((f) => !c.files.includes(f)).slice(0, Math.max(0, 50 - c.files.length)) : [];
    if (!c || !add.length) return undefined;
    c.files.push(...add);
    if (c !== this.cur) return undefined;
    c.wroteAt = Date.now();
    return this.wrote++ ? undefined : add[0];
  }
  /** The turn ran a shell command, which may have changed any file. */
  shell = false;
  /** Files of the project written in this turn that are not the queue's own. */
  private wrote = 0;
  /** A file that does not count as the turn's work: the next one is the first. */
  notWork(): void {
    this.wrote = 0;
  }

  failed(): void {
    if (!this.cur) return;
    this.cur.failed++;
    if (!this.lastRun) return;
    this.fails.set(this.lastRun, (this.fails.get(this.lastRun) ?? 0) + 1);
    if (this.cur.again?.what === this.lastRun) this.cur.again.failed = this.fails.get(this.lastRun)!;
  }
  private runs = new Map<string, number>();
  private fails = new Map<string, number>();
  private lastRun = '';

  /** How long the agent has worked since where its item stands was last recorded, in ms. */
  worked(now = Date.now()): number {
    return this.before + (this.cur ? Math.max(0, now - Math.max(this.cur.since, this.recordedAt)) : 0);
  }

  /** Where the item stands was recorded just now. */
  recorded(): void {
    this.before = 0;
    this.recordedAt = Date.now();
  }

  /** Whether it was recorded during the turn under way. */
  get recordedNow(): boolean {
    return this.recordedAt > 0;
  }

  /** Whether the agent may be told now, in the middle of a turn, to record it; says no for a while after a yes. */
  tell(after: number, now = Date.now(), gap = after): boolean {
    if (this.worked(now) < after || now - this.toldAt < Math.max(gap, 60_000)) return false;
    this.toldAt = now;
    return true;
  }

  /** The turn is over. Says how many of its calls may have changed something. */
  end(): number {
    const n = this.changing;
    this.changing = 0;
    this.wrote = 0;
    this.shell = false;
    this.runs.clear();
    this.fails.clear();
    this.lastRun = '';
    this.before = this.worked(this.cur?.at);
    this.recordedAt = 0;
    if (this.cur) this.last = { ...this.cur, over: true };
    this.cur = undefined;
    return n;
  }

  /** The turn under way, or the one before it. */
  view(): WorkActivity | undefined {
    return this.cur ?? this.last;
  }
}

/** What an item's progress comes to, to tell later whether it was written again. */
export const progressSum = (p: WorkProgress | undefined): string => (p ? createHash('sha1').update(JSON.stringify([p.steps, p.problems, p.standing])).digest('hex').slice(0, 12) : '');

const recorded = (w: WorkItem): string => (w.progress ? `What is recorded now:\n${formatProgress(w.progress).join('\n')}` : 'Nothing is recorded yet.');

/** For an agent held at the end of its turn, which has the tools of the work queue. */
export function holdAsk(w: WorkItem): string {
  return [
    `Before you stop: this turn changed things while item ${w.id} ("${w.title}") of the work queue is yours, and its recorded progress was not updated.`,
    `Call the progress tool of the work queue for item ${w.id} now. ${WHAT_TO_SAY} If the work on the item is finished, mark every step done and say so there. ${recorded(w)}`,
    'Then stop. This is bookkeeping the user sees elsewhere: say nothing about it in your answer.',
  ].join('\n');
}

/** For an agent that can be told something in the middle of a turn. */
export function tellAsk(w: WorkItem, minutes: number, now = false): string {
  const why = now
    ? `the user is looking at item ${w.id} ("${w.title}") of the work queue and wants to know how it is going`
    : `you have been at item ${w.id} ("${w.title}") of the work queue for ${minutes} minute${minutes === 1 ? '' : 's'} since its progress was last recorded, and the user may be wondering how it goes`;
  return `A note from the development environment, not from the user: ${why}. ${now ? 'Now' : 'At a point that suits you'}, call the progress tool of the work queue once for item ${w.id}, then carry on. ${WHAT_TO_SAY} ${recorded(w)}\nDo not mention this in your answer.`;
}

/** What a record of progress is to answer: what someone asking "how are you doing?" wants to know. */
export const WHAT_TO_SAY =
  'Give the steps as the parts and milestones the work really has, each with whether it is done, breaking a long one into its parts so that the one you are on shows. Keep the words of the steps that are recorded already, and add to them instead of writing the list anew: the user follows it. As a problem, give anything that is holding the work up, such as a bug you have been chasing: what it is, what you tried, and what you will try next. In where things stand, say what you are doing right now and, if it is taking long, why.';

/** How long into the work on an item with nothing recorded its agent is told to record the steps. */
export const START_AFTER = 30_000;

/** For an agent that began on an item and recorded nothing of it yet. */
export function startAsk(w: WorkItem): string {
  return `A note from the development environment, not from the user: item ${w.id} ("${w.title}") of the work queue is yours and nothing is recorded yet of how it goes, so the user cannot see that it has begun. As soon as you know the steps, call the progress tool of the work queue once for item ${w.id} (the steps you plan, with whether each is done, and a sentence on where things stand), then carry on. Do not mention this in your answer.`;
}

/** What starts the message of `reportAsk`, for an agent that wants to know it is not the user. */
export const REPORT_MARK = 'PROGRESS REPORT';

/** For an agent asked in a message of its own, whose answer is read by `parseReport`. */
export function reportAsk(w: WorkItem): string {
  return [
    `${REPORT_MARK} for item ${w.id} ("${w.title}") of the project's work queue.`,
    'This message is from the development environment, not from the user, and your answer is not shown in the conversation: it is recorded with the item, where the user sees how the work is going and a later session carries on from it.',
    'Do no more work now and change no files. Answer with only these lines, as many of each as it takes, the steps in order:',
    'STANDING: one or two sentences on where things stand',
    'DONE: a step that is finished',
    'TODO: a step still to do',
    'PROBLEM: something unexpected that stands in the way (leave out when there is none)',
    '',
    recorded(w),
  ].join('\n');
}

/** Reads an answer to `reportAsk`. Undefined when it holds nothing of the kind. */
export function parseReport(text: string): WorkProgress | undefined {
  const p: WorkProgress = { steps: [], problems: [], standing: '' };
  for (const raw of text.split('\n')) {
    const m = /^\s*(?:[-*]\s*)?\**(STANDING|DONE|TODO|PROBLEM)\**\s*:\s*(.+?)\s*$/i.exec(raw);
    if (!m) continue;
    const said = m[2].replace(/\*+$/, '').trim();
    if (!said) continue;
    switch (m[1].toUpperCase()) {
      case 'STANDING':
        p.standing = p.standing ? `${p.standing} ${said}` : said;
        break;
      case 'DONE':
        p.steps.push({ text: said, done: true });
        break;
      case 'TODO':
        p.steps.push({ text: said, done: false });
        break;
      default:
        if (!/^(none|no|nothing|n\/a)\.?$/i.test(said)) p.problems.push(said);
    }
  }
  return p.steps.length || p.standing ? p : undefined;
}

/** What an agent working through the queue is told with each item: nobody is there to answer, and how to say the item is over. */
export function runNote(item: number, commit: boolean): string {
  return [
    'You are working through the queue unattended: the user is not watching, and the next item is sent to you when this one is over. Do this item only.',
    commit ? `When it is finished and checked, commit the work for it, naming item ${item} in the message. Do not push.` : 'Do not commit: the user looks at the changes first.',
    `Do not ask a question and wait: nobody answers before the turn ends. End your last message with a line of its own, exactly \`ITEM DONE\` when the item is finished, or \`ITEM BLOCKED: \` and the reason when it cannot be finished without the user (a decision that is theirs, something missing, a failure you cannot get past).`,
  ].join('\n');
}
