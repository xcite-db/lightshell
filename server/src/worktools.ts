// The tools a Claude tab gets for the project's work queue.
//
// The queue is plain files (see work.ts), so an agent can do all of this without tools; these
// spare it from knowing the folder and the file format, and work from inside a worktree too.
// Other agents get the same through AgentStart.work, wrapped in whatever they take tools as.

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { WorkApi } from './work.js';

export const WORK_SERVER = 'work';
const name = (t: string) => `mcp__${WORK_SERVER}__${t}`;

/** Reading the queue needs no approval. */
export const WORK_READ_ONLY = new Set([name('list'), name('brief')]);
/** Keeping the record of one's own work needs none either: it changes only the queue's files. */
export const WORK_RECORD = new Set([name('progress'), name('note'), name('add')]);

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const failed = (err: unknown) => ({ content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }], isError: true });

const INSTRUCTIONS = [
  "These tools read and add to the project's work queue, which the user sees in a Work tab: the things to do, each with a status (todo, doing, review, done) and tags.",
  'When you come across work that is outside what you were asked to do, add it as an item instead of doing it.',
  'Statuses are set by the user and by what git shows, not by you; use note to record what you did or found on an item.',
  'While you work on an item, keep its progress up to date with the progress tool: the steps before you start, each step as it is finished, and any unexpected problem as it turns up. The user watches it to see how the work is going, and a later session carries on from it.',
  'Plans are the lines of work of the project; each item can belong to one. Use brief to read where a plan or an item stands before carrying on with it.',
].join(' ');

export function workTools(work: WorkApi) {
  return createSdkMcpServer({
    name: WORK_SERVER,
    version: '1.0.0',
    instructions: INSTRUCTIONS,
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
                .map((w) => [`#${w.id} [${w.status}] ${w.title}${w.tags.length ? ` (${w.tags.join(', ')})` : ''}${w.plan ? ` — plan ${w.plan}` : ''}`, w.body ? w.body.slice(0, 1500) : '', `file: ${w.file}`].filter(Boolean).join('\n'))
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
        { title: z.string().describe('One line saying what is to be done.'), body: z.string().optional().describe('The details, in Markdown: what, where and why.'), tags: z.array(z.string()).optional().describe('Topics, such as "auth" or "docs".'), plan: z.string().optional().describe('The name of the plan it belongs to, when it is part of one.') },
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
        'Record where the work on an item stands, replacing what was recorded before: every step with whether it is done, and what unexpectedly stands in the way. Call it before starting, after each step, and when a problem turns up or is solved.',
        {
          item: z.number().int().describe("The item's number."),
          steps: z.array(z.object({ text: z.string().describe('The step, in a few words.'), done: z.boolean() })).describe('All the steps in order, done and not done.'),
          problems: z.array(z.string()).optional().describe('Unexpected problems being dealt with now; leave out the solved ones.'),
          standing: z.string().optional().describe('One or two sentences on the state of things, when the steps do not say it.'),
        },
        async ({ item, steps, problems, standing }) => {
          try {
            await work.progress(item, { steps, problems: problems ?? [], standing: standing ?? '' });
            return text('Recorded.');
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
    ],
  });
}
