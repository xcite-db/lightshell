// Looks through a project that was not built with the work queue for what belongs in it.
//
// Two parts. This file reads what can be read without a model: the documents that hold task lists
// or call themselves a plan, a roadmap or a to-do list, and the TODO and FIXME comments in the
// code. Nothing is written by looking; each document is brought in when the person says so, as a
// plan whose items are the document's open tasks. Bringing in twice adds only what is new.
//
// What takes judgement (what the project is working towards, what its history says is half
// done) is left to an agent: `scanBrief` is the request for it, in the same words for any agent.

import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkScan, WorkScanDoc } from './protocol.js';
import { addPlan, addWork, listPlans, listWork, PLAN_DIR, WORK_DIR } from './work.js';

const MAX_DOCS = 400;
const MAX_BYTES = 400_000;
const MAX_TASKS = 150;

const git = (cwd: string, args: string[]): Promise<string> =>
  new Promise((resolve) => execFile('git', args, { cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (_err, out) => resolve(String(out ?? ''))));

/** Markdown taken off a line, for a title. */
const plain = (s: string): string =>
  s
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const same = (s: string): string => plain(s).toLowerCase().slice(0, 200);
const NAMED = /(^|[/_.-])(todo|roadmap|plan|plans|backlog|tasks|milestones?)([/_.-]|$)/i;
const SKIP = /(^|\/)(node_modules|vendor|third_party|dist|build|\.lightshell)\//;

interface Read {
  file: string;
  title: string;
  open: string[];
  done: number;
}

async function readDoc(root: string, file: string): Promise<Read | undefined> {
  try {
    const path = join(root, file);
    if ((await stat(path)).size > MAX_BYTES) return undefined;
    const text = await readFile(path, 'utf8');
    const open: string[] = [];
    let done = 0;
    let fenced = false;
    for (const line of text.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
      if (fenced) continue;
      const m = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.+)$/.exec(line);
      if (!m) continue;
      if (m[1] !== ' ') done++;
      else if (plain(m[2]) && open.length < MAX_TASKS) open.push(plain(m[2]));
    }
    const named = NAMED.test(file.replace(/\.[^.]+$/, ''));
    if (!open.length && !done && !named) return undefined;
    const heading = /^#\s+(.+)$/m.exec(text)?.[1];
    const name = file.replace(/^.*\//, '').replace(/\.[^.]+$/, '');
    return { file, title: plain(heading ?? '') || name, open, done };
  } catch {
    return undefined;
  }
}

async function docs(root: string): Promise<Read[]> {
  const files = (await git(root, ['ls-files', '-co', '--exclude-standard', '--', '*.md', '*.markdown', '*.txt', '*.org']))
    .split('\n')
    .filter((f) => f && !SKIP.test(`/${f}`) && !/(^|\/)(changelog|license|licence|readme-[a-z]{2})\b/i.test(f))
    // A text file only when its name says what it is.
    .filter((f) => !/\.(txt|org)$/i.test(f) || NAMED.test(f.replace(/\.[^.]+$/, '')))
    .slice(0, MAX_DOCS);
  return (await Promise.all(files.map((f) => readDoc(root, f)))).filter((d): d is Read => !!d);
}

/** What the project holds that could be in the queue. Writes nothing. */
export async function scanWork(root: string): Promise<WorkScan> {
  const [found, items, plans, grep] = await Promise.all([
    docs(root),
    listWork(root),
    listPlans(root),
    git(root, ['grep', '--untracked', '-I', '-c', '-E', '\\b(TODO|FIXME|XXX)\\b', '--', '.', ':!*.md', ':!*.markdown', `:!${WORK_DIR}`, `:!${PLAN_DIR}`, ':!*.lock', ':!*lock.json', ':!*.min.*']),
  ]);
  const have = new Set(items.map((w) => same(w.title)));
  const list: WorkScanDoc[] = found
    .map((d) => {
      const plan = plans.find((p) => same(p.title) === same(d.title));
      return { file: d.file, title: d.title, open: d.open.length, done: d.done, fresh: d.open.filter((t) => !have.has(same(t))).length, plan: plan?.id, some: d.open.slice(0, 5) };
    })
    .sort((a, b) => b.fresh - a.fresh || b.open - a.open || a.file.localeCompare(b.file));
  const todos = grep
    .split('\n')
    .map((l) => /^(.*):(\d+)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m && !SKIP.test(`/${m[1]}`))
    .map((m) => ({ file: m[1], count: Number(m[2]) }))
    .sort((a, b) => b.count - a.count);
  return { docs: list, todoFiles: todos.slice(0, 12), todoTotal: todos.reduce((n, t) => n + t.count, 0), todoIn: todos.length };
}

/** Brings one document in: a plan with its name, and an item for each open task that is not in the queue yet. */
export async function takeDoc(root: string, file: string): Promise<{ plan: string; added: number; text: string }> {
  const d = (await docs(root)).find((x) => x.file === file);
  if (!d) throw new Error(`${file} is not a document with tasks in this project.`);
  const had = (await listPlans(root)).find((p) => same(p.title) === same(d.title));
  const plan = had ?? (await addPlan(root, { title: d.title, body: `Brought in from \`${d.file}\`, which stays the fuller description of this line of work.` }));
  const have = new Set((await listWork(root)).map((w) => same(w.title)));
  let added = 0;
  for (const task of d.open) {
    if (have.has(same(task))) continue;
    have.add(same(task));
    await addWork(root, { title: task, plan: plan.id, note: `Brought in from ${d.file}.` });
    added++;
  }
  return { plan: plan.id, added, text: `${had ? 'The plan was there already' : 'A plan was made'}; ${added} item${added === 1 ? '' : 's'} added${d.open.length - added ? `, ${d.open.length - added} already in the queue` : ''}.` };
}

/** What an agent is asked, to do the part of the scan that takes reading and judgement. */
export async function scanBrief(root: string): Promise<string> {
  const scan = await scanWork(root);
  const plans = await listPlans(root);
  const items = await listWork(root);
  return [
    "Please look through this project and bring its work queue up to date with what you find. The queue is what the user sees in lightshell's Tasks tab; it is plain files in the project's main folder.",
    '',
    'What to read: the README and the documents that describe plans, roadmaps or things to do; the recent history (git log) and the branches that are not merged, for work that is under way or half done; TODO and FIXME comments that mark real work rather than passing remarks; open issues if the project has them at hand.',
    '',
    'What to write:',
    `- For each distinct line of work (a feature area, a migration, a clean-up that will take many steps), a plan: a file ${PLAN_DIR}/<short-name>.md that starts with a heading block between two lines of "---" holding "title: ..." and "status: active", and below it what is wanted and what was decided, in Markdown. Point to the documents that say more instead of copying them.`,
    `- For each thing to do, an item: a file ${WORK_DIR}/NNN-short-words.md (NNN is the next free number, three digits) with a heading block holding "title: ...", "status: todo", "tags: a, b" and "plan: <short-name of its plan>" when it belongs to one, and below it what is to be done, where and why. What is plainly finished gets no item.`,
    '- If you have tools for the work queue, use them (add, list) instead of writing item files by hand.',
    '',
    'Keep it to what someone would really work from: a few plans, items of a size that one session can do, the most pressing first. Do not make an item of every TODO comment. Do not change any other file of the project, and do not start on the work itself.',
    '',
    plans.length || items.length
      ? `The queue already has ${plans.length} plan${plans.length === 1 ? '' : 's'}${plans.length ? ` (${plans.map((p) => p.title).join('; ')})` : ''} and ${items.length} item${items.length === 1 ? '' : 's'}: read them first, add what is missing, and do not repeat what is there.`
      : 'The queue is empty so far.',
    scan.docs.length ? `Documents with task lists or plans that a first look found: ${scan.docs.slice(0, 20).map((d) => `${d.file} (${d.open} open, ${d.done} done)`).join('; ')}.` : '',
    scan.todoTotal ? `TODO and FIXME comments: ${scan.todoTotal} in ${scan.todoIn} files, most in ${scan.todoFiles.slice(0, 6).map((t) => `${t.file} (${t.count})`).join(', ')}.` : '',
    '',
    'When you are done, say in a few lines which plans and items you made and what you left out.',
  ]
    .filter((l, i, all) => l !== '' || all[i - 1] !== '')
    .join('\n');
}
