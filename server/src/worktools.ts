// The tools a Claude tab gets for the project's work queue.
//
// The queue is plain files (see work.ts), so an agent can do all of this without tools; these
// spare it from knowing the folder and the file format, and work from inside a worktree too.
// Other agents get the same through AgentStart.work, wrapped in whatever they take tools as.

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { WorkPlan } from './protocol.js';
import { foundWords, type WorkApi } from './work.js';

export const WORK_SERVER = 'work';
const name = (t: string) => `mcp__${WORK_SERVER}__${t}`;

/** Reading the queue needs no approval. */
export const WORK_READ_ONLY = new Set([name('list'), name('brief')]);
/** Keeping the record of one's own work needs none either: it changes only the queue's files. */
export const WORK_RECORD = new Set([name('progress'), name('note'), name('add'), name('take'), name('plan')]);

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const failed = (err: unknown) => ({ content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }], isError: true });

const instructions = (work: WorkApi): string => [
  "These tools read and add to the project's work queue, which the user sees in a Tasks tab: the things to do, each with a status (todo, doing, review, done) and tags.",
  'When you come across work that is outside what you were asked to do, add it as an item instead of doing it.',
  'Statuses are set by the user and by what git shows, not by you; use note to record what you did or found on an item. The one exception is take: whenever you start on work that is an item of the queue (the user names it, asks for whatever is next, or describes the same work), call take first, so the item is marked as being done by this session and you are told where it stands; when you go through several items, take each as you come to it. The queue and the plans are not only what was formally declared: asking you in the conversation to do something is queueing it, and talking a piece of work through with you is planning it. So work the user asks for in the conversation is in the queue too: when a request means changing the project (a feature, a fix, a refactoring) and is not an item yet, call take with a title for it before you start, then record its progress like any item; when it carries on with an item you had before (more on it, a correction to it), take that item again by its number instead. A question you only answer, or something you only look up, needs no item.',
  'While you work on an item, record its progress with the progress tool: the steps as soon as you know them, at the start of the work, so the user sees it has begun; after that only when something that matters changes (a problem turns up or is solved, the steps change, a large part is finished) or when you are told it is due; and once more when the work is finished, with every step marked done. Do not call it after every small step: each call costs the user time and money. The user watches it to see how the work is going, and a later session carries on from it.',
  'The queue is where the user follows the work, so what is agreed in the conversation belongs in it: when the user and you settle on something to be done later, or the user accepts follow-ups you propose, add them as items; when you settle on a line of work with several steps, write it down with the plan tool and add its steps as items of that plan. Do not add items for passing ideas the user has not agreed to, and do not rewrite plans as a routine.',
  foundWords(work.found ?? 'queue'),
  ...(work.empty
    ? ['This project has no queue yet: the first item or plan you add starts it, as files in .lightshell/ in the project. Start it when there is something to keep there (a plan the user approved, work with several steps, something agreed for later, something broken you came across); a single small request that you simply carry out needs no item.']
    : []),
  'Plans are the lines of work of the project; each item can belong to one. Use brief to read where a plan or an item stands before carrying on with it.',
].join(' ');

/** What an agent is told when the user approved a plan it proposed, which was kept as a plan of the project. */
export const plannedWords = (plan: WorkPlan, fresh: boolean): string =>
  `A note from the development environment, not from the user: the plan the user just approved was ${fresh ? 'saved as' : 'written over'} the plan "${plan.id}" of the project's work queue (${plan.file}), where the user follows the work. ${fresh ? `If its title, "${plan.title}", does not say what the plan is for, give it one that does with the plan tool. ` : ''}Before you start on it, add each of its steps to the queue with the add tool, giving "${plan.id}" as the plan${fresh ? '' : ' (list the queue first: steps that are items already are not added again)'}; then take each item as you come to it and record its progress. Do not mention this in your answer.`;

export function workTools(work: WorkApi) {
  return createSdkMcpServer({
    name: WORK_SERVER,
    version: '1.0.0',
    instructions: instructions(work),
    tools: [
      tool(
        'list',
        "List the items of the project's work queue, with their status, tags and text.",
        { status: z.enum(['todo', 'doing', 'review', 'done']).optional().describe('Only items with this status.'), tag: z.string().optional().describe('Only items with this tag.'), plan: z.string().optional().describe('Only items of the plan with this name.') },
        async ({ status, tag, plan }) => {
          try {
            const items = (await work.list()).filter((w) => (!status || w.status === status) && (!tag || w.tags.includes(tag.toLowerCase())) && (!plan || w.plan === plan));
            const plans = await work.plans();
            const head = plans.length ? `Plans: ${plans.map((p) => `${p.id} ("${p.title}", ${p.status})`).join('; ')}\n\n` : '';
            if (!items.length) return text(`${head}No items.`);
            return text(
              head +
                items
                .map((w) => [`#${w.id} [${w.status}${w.priority ? `, ${w.priority} priority` : ''}] ${w.title}${w.tags.length ? ` (${w.tags.join(', ')})` : ''}${w.plan ? ` — plan ${w.plan}` : ''}`, w.body ? w.body.slice(0, 1500) : '', `file: ${w.file}`].filter(Boolean).join('\n'))
                .join('\n\n'),
            );
          } catch (err) {
            return failed(err);
          }
        },
      ),
      tool(
        'add',
        'Add an item to the work queue, for work that should be done later.',
        { title: z.string().describe('One line saying what is to be done.'), body: z.string().optional().describe('The details, in Markdown: what, where and why.'), tags: z.array(z.string()).optional().describe('Topics, such as "auth" or "docs".'), plan: z.string().optional().describe('The name of the plan it belongs to, when it is part of one.'), priority: z.enum(['high', 'normal', 'low']).optional().describe('How pressing it is; leave out for the ordinary.') },
        async (item) => {
          try {
            const made = await work.add(item);
            return text(`Added as item ${made.id} (${made.file}).`);
          } catch (err) {
            return failed(err);
          }
        },
      ),
      tool(
        'note',
        "Add a line to an item's log: what was done, found or decided.",
        { item: z.number().int().describe("The item's number."), text: z.string().describe('The line to add.') },
        async ({ item, text: line }) => {
          try {
            await work.note(item, line);
            return text('Noted.');
          } catch (err) {
            return failed(err);
          }
        },
      ),
      tool(
        'progress',
        'Record where the work on an item stands: the steps with whether each is done, and what unexpectedly stands in the way. The user follows this list, so keep it steady: use the same words for a step from one record to the next, and add steps instead of rewriting the list. Finished steps recorded before stay in it by themselves; the steps still to do are replaced by the ones you give. Call it once the steps are known, when a problem turns up or is solved, when a large part is finished, and when you are told it is due; not after every small step.',
        {
          item: z.number().int().describe("The item's number."),
          steps: z.array(z.object({ text: z.string().describe('The step, in a few words.'), done: z.boolean() })).describe('The steps in order: the parts and milestones the work really has. All that are still to do, and those finished since the last record; ones recorded as finished before may be left out. A long step is broken into its parts, so that the one being worked on shows.'),
          problems: z.array(z.string()).optional().describe('What is holding the work up now, such as a bug being chased: what it is, what was tried, what is tried next. Leave out the solved ones.'),
          standing: z.string().optional().describe('One or two sentences: what is being done right now and, if it is taking long, why.'),
        },
        async ({ item, steps, problems, standing }) => {
          try {
            const w = await work.progress(item, { steps, problems: problems ?? [], standing: standing ?? '' });
            // What is in the record in other words than were given, so that the next report can use them.
            const given = new Set(steps.map((s) => s.text.trim()));
            const kept = (w.progress?.steps ?? []).filter((s) => s.done && !given.has(s.text));
            return text(kept.length ? `Recorded. These steps were recorded as finished before and stay as they are:\n${kept.map((s) => `- ${s.text}`).join('\n')}` : 'Recorded.');
          } catch (err) {
            return failed(err);
          }
        },
      ),
      tool(
        'brief',
        'Read where a plan or an item stands: what it is for, what is done, what is under way and what comes next. Give one of the two.',
        { plan: z.string().optional().describe("The plan's name."), item: z.number().int().optional().describe("The item's number.") },
        async (what) => {
          try {
            return text(await work.brief(what));
          } catch (err) {
            return failed(err);
          }
        },
      ),
      tool(
        'plan',
        'Write down a plan of the project: a line of work with several steps, as a document saying what is wanted and how. With no name a new plan is made; with the name of one that is there, its text, title or status is replaced. Its steps are items of the queue that name it: add those with the add tool.',
        {
          name: z.string().optional().describe('The name of a plan that is there, to change it; leave out to make a new one.'),
          title: z.string().optional().describe('What the plan is for, in a few words. Needed for a new one.'),
          body: z.string().optional().describe('The plan, in Markdown: what is wanted, the approach, what is out of scope.'),
          status: z.enum(['active', 'paused', 'done']).optional(),
        },
        async (from) => {
          try {
            if (!work.plan) return failed(new Error('This session cannot write plans.'));
            const p = await work.plan(from);
            return text(`${from.name ? 'Changed' : 'Saved as'} the plan "${p.id}" (${p.file}). Give "${p.id}" as the plan of the items that are its steps.`);
          } catch (err) {
            return failed(err);
          }
        },
      ),
      tool(
        'take',
        'Make an item of the work queue yours to work on in this session: the one named, the next to do when none is, or with a title a new one for work the user just asked for. It is marked as being done by this session, and what you need to know to start is returned.',
        {
          item: z.number().int().optional().describe("The item's number; leave out for the next one in the queue, or when giving a title."),
          title: z.string().optional().describe('For work the user just asked for that is not an item yet: one line saying what is to be done. The item is made and taken in one go.'),
          body: z.string().optional().describe('With a title: the details, in Markdown. Left out, what the user wrote is kept.'),
        },
        async ({ item, title, body }) => {
          try {
            if (!work.take) return failed(new Error('This session cannot take items.'));
            return text(await work.take(item, title?.trim() ? { title, body } : undefined));
          } catch (err) {
            return failed(err);
          }
        },
      ),
    ],
  });
}
