// A project's work queue: the things to do, each a small Markdown file in the project's folder.
//
//   .lightshell/work/012-fix-the-login-redirect.md
//
//   ---
//   title: Fix the login redirect
//   status: todo
//   tags: auth, ui
//   created: 2026-12-23T18:00:00.000Z
//   ---
//
//   What is to be done, in Markdown.
//
//   ## Log
//
//   - 2026-12-23 12:10 — Given to Claude in tab "claude 3", on branch fix-login.
//
// The files are the queue: nothing about it is kept anywhere else. They can be read, edited and
// committed like any other file, by people and by any agent, with or without lightshell. Lines of
// the heading that lightshell does not know are kept as they are, so other tools can add their own.
//
// The queue is the project's, not a branch's: it is always read from the project's own folder,
// also for work that goes on in a worktree.

import { readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkFilter, WorkItem, WorkPriority, WorkPlan, WorkProgress, WorkSettings, WorkStatus } from './protocol.js';

// (With / on Windows too: git and the texts for agents are given them as they are.)
export const WORK_DIR = '.lightshell/work';
export const PLAN_DIR = '.lightshell/plans';
const SETTINGS_FILE = join('.lightshell', 'settings.json');
const STATUSES: WorkStatus[] = ['todo', 'doing', 'review', 'done'];
const TITLE_CHARS = 200;
const BODY_CHARS = 100_000;
const LOG_HEADING = '## Log';
const PROGRESS_HEADING = '## Progress';
/** The heading's lines lightshell reads; any other line is carried along untouched. */
const KNOWN = new Set(['title', 'status', 'tags', 'created', 'updated', 'rank', 'priority', 'issue', 'plan', 'tab', 'branch', 'base', 'mirrored']);

/** An item as it is in its file, with the heading lines that are not lightshell's. */
interface Stored extends WorkItem {
  extra: [string, string][];
}

export interface WorkPatch {
  title?: string;
  body?: string;
  tags?: string[];
  status?: WorkStatus;
  rank?: number;
  priority?: WorkPriority;
  issue?: number | null;
  plan?: string | null;
  tab?: string | null;
  branch?: string | null;
  base?: string | null;
  /** What was last sent to GitHub for it. */
  mirrored?: string | null;
  /** Where the work stands; null takes it away. */
  progress?: WorkProgress | null;
  /** Progress as an agent reported it: put together with what was recorded before, see mergeProgress. */
  report?: WorkProgress;
  /** A line for the item's log. */
  note?: string;
}

/** What an agent can do with the queue of the project it works in. */
export interface WorkApi {
  list(): Promise<WorkItem[]>;
  plans(): Promise<WorkPlan[]>;
  add(item: { title: string; body?: string; tags?: string[]; plan?: string; priority?: string }): Promise<WorkItem>;
  /** Writes a plan down: a new one, or with `name` another text, title or status for one that is there. */
  plan?(from: { name?: string; title?: string; body?: string; status?: string }): Promise<WorkPlan>;
  /** A plan the user approved in the conversation: it is kept as a plan of the project. Answers what the agent is to do about it. */
  planned?(text: string): Promise<string | undefined>;
  /** The project has no queue and no plans yet. */
  empty?: boolean;
  /** What to do with something broken that is not the item. */
  found?: 'queue' | 'fix';
  /** Makes an item this session's to work on, the one named or the next to do; answers what it needs to know to start. Undefined for a session with no tab. */
  take?(item?: number, fresh?: { title: string; body?: string }): Promise<string>;
  /** Adds a line to an item's log. */
  note(id: number, text: string): Promise<WorkItem>;
  /** Says where the work on an item stands: its steps, and what stands in the way. */
  progress(id: number, progress: WorkProgress): Promise<WorkItem>;
  /** What a session needs to know to carry on with a plan or an item, as text. */
  brief(what: { plan?: string; item?: number }): Promise<string>;
  /**
   * For an agent that can be told something in the middle of a turn ('during', asked after each
   * tool call, so it answers at once) and held at the end of one ('end'): what it is to do then
   * (record where its item stands), or undefined when it owes nothing.
   */
  owed?(when: 'during' | 'end'): Promise<string | undefined>;
}

const oneLine = (s: unknown): string => String(s ?? '').replace(/\s+/g, ' ').trim();

/** A priority as it is kept: nothing for the ordinary. */
export function cleanPriority(p: unknown): WorkPriority | undefined {
  const s = String(p ?? '').trim().toLowerCase();
  return s === 'high' || s === 'low' ? s : undefined;
}
const weight = (w: { priority?: WorkPriority }): number => (w.priority === 'high' ? 0 : w.priority === 'low' ? 2 : 1);

/** Whether an item is one of those a filter means. */
export function matches(w: WorkItem, f: WorkFilter | undefined): boolean {
  return (!f?.tag || w.tags.includes(f.tag.toLowerCase())) && (!f?.plan || w.plan === f.plan) && (!f?.priority || (w.priority ?? 'normal') === f.priority);
}

export function cleanTags(tags: unknown): string[] {
  const list = Array.isArray(tags) ? tags : String(tags ?? '').split(',');
  const out: string[] = [];
  for (const t of list) {
    const tag = oneLine(t).toLowerCase().replace(/^#/, '').replace(/[,\[\]]/g, '').slice(0, 40);
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out.slice(0, 12);
}

function fileName(id: number, title: string): string {
  const words = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  return `${String(id).padStart(3, '0')}${words ? `-${words}` : ''}.md`;
}

const idOf = (name: string): number => Number(/^(\d+)(?:-[^/\\]*)?\.md$/.exec(name)?.[1] ?? 0);

/** The time of a log line: 2026-12-23 14:02, in the server's own time zone. */
function stamp(at = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())} ${p(at.getHours())}:${p(at.getMinutes())}`;
}

/** Reads an item from the text of its file. A file without a heading is an item too: its first line is the title. */
export function parseWork(text: string, id: number, file: string, modified: number): Stored {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const head = new Map<string, string>();
  const extra: [string, string][] = [];
  let at = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.indexOf('---', 1);
    if (end > 0) {
      for (const line of lines.slice(1, end)) {
        const m = /^([A-Za-z][\w.-]*):\s*(.*)$/.exec(line);
        if (!m) continue;
        if (KNOWN.has(m[1])) head.set(m[1], m[2].trim());
        else extra.push([m[1], m[2]]);
      }
      at = end + 1;
    }
  }
  let rest = lines.slice(at);
  const logAt = rest.findLastIndex((l) => l.trim() === LOG_HEADING);
  const log = logAt < 0 ? [] : rest.slice(logAt + 1).map((l) => l.replace(/^\s*[-*]\s+/, '').trim()).filter(Boolean);
  if (logAt >= 0) rest = rest.slice(0, logAt);
  const progAt = rest.findLastIndex((l) => l.trim() === PROGRESS_HEADING);
  const progress = progAt < 0 ? undefined : parseProgress(rest.slice(progAt + 1));
  if (progAt >= 0) rest = rest.slice(0, progAt);
  let body = rest.join('\n').trim();
  let title = head.get('title') ?? '';
  if (!title) {
    // Written by hand without a heading: "# Title" or just a first line.
    const first = body.split('\n')[0] ?? '';
    title = first.replace(/^#+\s*/, '').trim();
    body = body.split('\n').slice(1).join('\n').trim();
  }
  const status = head.get('status')?.toLowerCase() as WorkStatus;
  const time = (v: string | undefined) => {
    const n = v ? Date.parse(v) : NaN;
    return Number.isFinite(n) ? n : modified;
  };
  const rank = Number(head.get('rank'));
  const issue = Number(head.get('issue')?.replace(/^#/, ''));
  return {
    id,
    title: title.slice(0, TITLE_CHARS) || `Item ${id}`,
    status: STATUSES.includes(status) ? status : 'todo',
    tags: cleanTags((head.get('tags') ?? '').replace(/^\[|\]$/g, '')),
    body,
    log,
    created: time(head.get('created')),
    updated: time(head.get('updated') ?? head.get('created')),
    rank: head.get('rank') && Number.isFinite(rank) ? rank : id,
    priority: cleanPriority(head.get('priority')),
    issue: Number.isInteger(issue) && issue > 0 ? issue : undefined,
    plan: head.get('plan') || undefined,
    tab: head.get('tab') || undefined,
    branch: head.get('branch') || undefined,
    base: head.get('base') || undefined,
    mirrored: head.get('mirrored') || undefined,
    progress,
    file,
    extra,
  };
}

/**
 * Where the work stands, from the lines under "## Progress": a task list of the steps, lines that
 * start with "Problem:" for what stands in the way, and anything else as a few words on the state.
 */
export function parseProgress(lines: string[]): WorkProgress | undefined {
  const steps: WorkProgress['steps'] = [];
  const problems: string[] = [];
  const standing: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const step = /^[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    const problem = /^(?:[-*]\s+)?Problem:\s*(.*)$/i.exec(line);
    if (step) steps.push({ text: step[2].trim(), done: step[1] !== ' ' });
    else if (problem) problems.push(problem[1].trim());
    else standing.push(line);
  }
  if (!steps.length && !problems.length && !standing.length) return undefined;
  return { steps, problems, standing: standing.join('\n') };
}

export function formatProgress(p: WorkProgress): string[] {
  return [...(p.standing.trim() ? [p.standing.trim(), ''] : []), ...p.steps.map((x) => `- [${x.done ? 'x' : ' '}] ${oneLine(x.text)}`), ...p.problems.map((x) => `- Problem: ${oneLine(x)}`)];
}

function cleanProgress(p: WorkProgress): WorkProgress | undefined {
  const steps = (Array.isArray(p.steps) ? p.steps : []).map((x) => ({ text: oneLine(x?.text).slice(0, 300), done: !!x?.done })).filter((x) => x.text).slice(0, 200);
  const problems = (Array.isArray(p.problems) ? p.problems : []).map((x) => oneLine(x).slice(0, 600)).filter(Boolean).slice(0, 20);
  const standing = String(p.standing ?? '').trim().slice(0, 2000);
  return steps.length || problems.length || standing ? { steps, problems, standing } : undefined;
}

const SMALL = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'to', 'for', 'with', 'is', 'are', 'it', 'its', 'by', 'at', 'as', 'all']);
const wordsOf = (text: string): string[] => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].filter((w) => !SMALL.has(w));

/** How sure it is that two wordings mean the same step: 0 when they are taken for two. */
function sameStep(a: string, b: string): number {
  const [x, y] = [wordsOf(a), wordsOf(b)];
  if (x.join(' ') === y.join(' ')) return x.length || a === b ? 2 : 0;
  const plain = (w: string[]) => w.filter((t) => !/^\d+$/.test(t)).join(' ');
  // "Phase 1" and "Phase 2" are two steps, however much alike.
  if (plain(x) === plain(y)) return 0;
  const both = x.filter((w) => y.includes(w)).length;
  const alike = (2 * both) / (x.length + y.length);
  // One is the other with something said after it.
  const within = Math.min(x.length, y.length) >= 3 && both === Math.min(x.length, y.length);
  return within ? Math.max(alike, 0.7) : alike >= 0.7 ? alike : 0;
}

/**
 * What an agent reports, put together with what was recorded before. An agent writes its steps
 * anew each time, and leaves out, sums up or rewords what is behind it, more so once its context
 * was compacted. A finished step is a fact: it stays, in its place and its words, whether or not
 * the report has it. What is still to be done is the agent's plan, and is as the report says.
 */
export function mergeProgress(had: WorkProgress | undefined, now: WorkProgress | undefined): WorkProgress | undefined {
  if (!had || !now) return now ?? had;
  const steps = now.steps.map((s) => ({ ...s }));
  /** For each step there was, the one of the report that is the same. */
  const became = new Map<number, (typeof steps)[number]>();
  const taken = new Set<(typeof steps)[number]>();
  const pairs = had.steps
    .flatMap((o, i) => steps.map((s) => ({ i, s, sure: o.text === s.text ? 3 : o.done && !s.done ? 0 : sameStep(o.text, s.text) })))
    // (A finished step is only opened again by its own words: anything less is more likely another step.)
    .filter((p) => p.sure > 0)
    .sort((a, b) => b.sure - a.sure);
  for (const { i, s } of pairs) {
    if (became.has(i) || taken.has(s)) continue;
    became.set(i, s);
    taken.add(s);
    if (had.steps[i].done && s.done) s.text = had.steps[i].text;
  }
  had.steps.forEach((o, i) => {
    if (became.has(i) || !o.done) return;
    // After the step it came after.
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const before = became.get(j);
      if (!before) continue;
      at = steps.indexOf(before) + 1;
      break;
    }
    const kept = { ...o };
    steps.splice(at, 0, kept);
    became.set(i, kept);
  });
  return { ...now, steps };
}

export function formatWork(w: Stored): string {
  const head: [string, string | number | undefined][] = [
    ['title', oneLine(w.title)],
    ['status', w.status],
    ['tags', w.tags.length ? w.tags.join(', ') : undefined],
    ['created', new Date(w.created).toISOString()],
    ['updated', new Date(w.updated).toISOString()],
    ['rank', w.rank === w.id ? undefined : w.rank],
    ['priority', w.priority],
    ['issue', w.issue],
    ['plan', w.plan],
    ['tab', w.tab],
    ['branch', w.branch],
    ['base', w.base],
    ['mirrored', w.mirrored],
    ...w.extra,
  ];
  const out = ['---', ...head.filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}: ${v}`), '---', ''];
  if (w.body.trim()) out.push(w.body.trim(), '');
  if (w.progress) out.push(PROGRESS_HEADING, '', ...formatProgress(w.progress), '');
  if (w.log.length) out.push(LOG_HEADING, '', ...w.log.map((l) => `- ${l}`), '');
  return out.join('\n');
}

/** The queues being written, by folder: one change at a time, so two never pick the same number. */
const writing = new Map<string, Promise<unknown>>();
function inTurn<T>(root: string, what: () => Promise<T>): Promise<T> {
  const next = (writing.get(root) ?? Promise.resolve()).then(what, what);
  writing.set(root, next.catch(() => undefined));
  return next;
}

async function names(root: string): Promise<string[]> {
  try {
    return (await readdir(join(root, WORK_DIR))).filter((n) => idOf(n) > 0);
  } catch {
    return [];
  }
}

async function read(root: string, name: string): Promise<Stored | undefined> {
  try {
    const path = join(root, WORK_DIR, name);
    const text = await readFile(path, 'utf8');
    return parseWork(text.slice(0, BODY_CHARS * 2), idOf(name), join(WORK_DIR, name).replace(/\\/g, '/'), Date.now());
  } catch {
    return undefined;
  }
}

async function find(root: string, id: number): Promise<{ name: string; item: Stored }> {
  const name = (await names(root)).find((n) => idOf(n) === id);
  const item = name ? await read(root, name) : undefined;
  if (!name || !item) throw new Error(`There is no item ${id} in the work queue.`);
  return { name, item };
}

async function save(root: string, name: string, item: Stored): Promise<void> {
  const dir = join(root, WORK_DIR);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  await writeFile(tmp, formatWork(item), 'utf8');
  await rename(tmp, join(dir, name));
}

const plain = ({ extra: _extra, ...item }: Stored): WorkItem => item;

/** The queue, first what comes first. */
export async function listWork(root: string): Promise<WorkItem[]> {
  const items = (await Promise.all((await names(root)).map((n) => read(root, n)))).filter((x): x is Stored => !!x);
  // A number used twice (two branches each added one) shows both; the file name tells them apart.
  return items.sort((a, b) => weight(a) - weight(b) || a.rank - b.rank || a.id - b.id || a.file.localeCompare(b.file)).map(plain);
}

export async function getWork(root: string, id: number): Promise<WorkItem> {
  return plain((await find(root, id)).item);
}

export function addWork(root: string, from: { title: string; body?: string; tags?: unknown; issue?: number; plan?: string; note?: string; status?: WorkStatus; priority?: unknown }): Promise<WorkItem> {
  return inTurn(root, async () => {
    const title = oneLine(from.title).slice(0, TITLE_CHARS);
    if (!title) throw new Error('An item needs a title.');
    const id = Math.max(0, ...(await names(root)).map(idOf)) + 1;
    const now = Date.now();
    const item: Stored = {
      id,
      title,
      status: from.status && STATUSES.includes(from.status) ? from.status : 'todo',
      tags: cleanTags(from.tags),
      body: String(from.body ?? '').slice(0, BODY_CHARS).trim(),
      log: from.note ? [`${stamp()} — ${oneLine(from.note)}`] : [],
      created: now,
      updated: now,
      rank: id,
      priority: cleanPriority(from.priority),
      issue: Number.isInteger(from.issue) && from.issue! > 0 ? from.issue : undefined,
      plan: oneLine(from.plan) || undefined,
      file: join(WORK_DIR, fileName(id, title)).replace(/\\/g, '/'),
      extra: [],
    };
    await save(root, fileName(id, title), item);
    return plain(item);
  });
}

export function updateWork(root: string, id: number, patch: WorkPatch): Promise<WorkItem> {
  return inTurn(root, async () => {
    const { name, item } = await find(root, id);
    if (patch.title !== undefined) {
      const title = oneLine(patch.title).slice(0, TITLE_CHARS);
      if (!title) throw new Error('An item needs a title.');
      item.title = title;
    }
    if (patch.body !== undefined) item.body = String(patch.body).slice(0, BODY_CHARS).trim();
    if (patch.tags !== undefined) item.tags = cleanTags(patch.tags);
    if (patch.status !== undefined) {
      if (!STATUSES.includes(patch.status)) throw new Error('unknown status');
      item.status = patch.status;
    }
    if (patch.rank !== undefined && Number.isFinite(Number(patch.rank))) item.rank = Number(patch.rank);
    if (patch.priority !== undefined) item.priority = cleanPriority(patch.priority);
    if (patch.issue !== undefined) item.issue = patch.issue && Number.isInteger(patch.issue) && patch.issue > 0 ? patch.issue : undefined;
    if (patch.report) item.progress = mergeProgress(item.progress, cleanProgress(patch.report));
    if (patch.progress !== undefined) item.progress = patch.progress ? cleanProgress(patch.progress) : undefined;
    for (const k of ['plan', 'tab', 'branch', 'base', 'mirrored'] as const) {
      if (patch[k] !== undefined) item[k] = oneLine(patch[k]) || undefined;
    }
    if (patch.note && oneLine(patch.note)) item.log.push(`${stamp()} — ${oneLine(patch.note).slice(0, 2000)}`);
    // What was sent to GitHub is bookkeeping, not a change to the item.
    if (Object.keys(patch).some((k) => k !== 'mirrored' && (patch as Record<string, unknown>)[k] !== undefined)) item.updated = Date.now();
    await save(root, name, item);
    return plain(item);
  });
}

export function removeWork(root: string, id: number): Promise<void> {
  return inTurn(root, async () => {
    const { name } = await find(root, id);
    await rm(join(root, WORK_DIR, name));
  });
}

// ---------- Plans ----------
//
//   .lightshell/plans/portability.md
//
// A plan is a document: what is wanted and how it is to be got, in Markdown under a short heading
// (title, status). Its steps are the items of the queue that name it ("plan: portability"). A
// project can have many; each is the lasting memory of one line of work, which any session can be
// started from and which outlives every session.

const PLAN_STATUSES: WorkPlan['status'][] = ['active', 'paused', 'done'];
const PLAN_KNOWN = new Set(['title', 'status', 'created', 'updated', 'issue', 'mirrored']);

interface StoredPlan extends WorkPlan {
  extra: [string, string][];
}

const planSlug = (name: string): string => /^([a-z0-9][a-z0-9-]*)\.md$/.exec(name)?.[1] ?? '';

function parsePlan(text: string, id: string, file: string, modified: number): StoredPlan {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const head = new Map<string, string>();
  const extra: [string, string][] = [];
  let at = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.indexOf('---', 1);
    if (end > 0) {
      for (const line of lines.slice(1, end)) {
        const m = /^([A-Za-z][\w.-]*):\s*(.*)$/.exec(line);
        if (!m) continue;
        if (PLAN_KNOWN.has(m[1])) head.set(m[1], m[2].trim());
        else extra.push([m[1], m[2]]);
      }
      at = end + 1;
    }
  }
  let body = lines.slice(at).join('\n').trim();
  let title = head.get('title') ?? '';
  if (!title) {
    const first = /^#\s+(.*)$/.exec(body.split('\n')[0] ?? '');
    if (first) {
      title = first[1].trim();
      body = body.split('\n').slice(1).join('\n').trim();
    }
  }
  const status = head.get('status')?.toLowerCase() as WorkPlan['status'];
  const time = (v: string | undefined) => {
    const n = v ? Date.parse(v) : NaN;
    return Number.isFinite(n) ? n : modified;
  };
  const issue = Number(head.get('issue')?.replace(/^#/, ''));
  return {
    id,
    title: title.slice(0, TITLE_CHARS) || id,
    status: PLAN_STATUSES.includes(status) ? status : 'active',
    body,
    created: time(head.get('created')),
    updated: time(head.get('updated') ?? head.get('created')),
    issue: Number.isInteger(issue) && issue > 0 ? issue : undefined,
    mirrored: head.get('mirrored') || undefined,
    file,
    extra,
  };
}

function formatPlan(p: StoredPlan): string {
  const head: [string, string | number | undefined][] = [
    ['title', oneLine(p.title)],
    ['status', p.status],
    ['created', new Date(p.created).toISOString()],
    ['updated', new Date(p.updated).toISOString()],
    ['issue', p.issue],
    ['mirrored', p.mirrored],
    ...p.extra,
  ];
  return ['---', ...head.filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}: ${v}`), '---', '', ...(p.body.trim() ? [p.body.trim(), ''] : [])].join('\n');
}

async function readPlan(root: string, id: string): Promise<StoredPlan | undefined> {
  try {
    const text = await readFile(join(root, PLAN_DIR, `${id}.md`), 'utf8');
    return parsePlan(text.slice(0, BODY_CHARS * 2), id, join(PLAN_DIR, `${id}.md`).replace(/\\/g, '/'), Date.now());
  } catch {
    return undefined;
  }
}

const plainPlan = ({ extra: _extra, ...plan }: StoredPlan): WorkPlan => plan;

async function savePlan(root: string, plan: StoredPlan): Promise<void> {
  const dir = join(root, PLAN_DIR);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${plan.id}.${process.pid}.tmp`);
  await writeFile(tmp, formatPlan(plan), 'utf8');
  await rename(tmp, join(dir, `${plan.id}.md`));
}

/** The plans, those being worked on first, then by name. */
export async function listPlans(root: string): Promise<WorkPlan[]> {
  let found: string[] = [];
  try {
    found = (await readdir(join(root, PLAN_DIR))).map(planSlug).filter(Boolean);
  } catch {
    /* no plans yet */
  }
  const plans = (await Promise.all(found.map((id) => readPlan(root, id)))).filter((x): x is StoredPlan => !!x);
  return plans.sort((a, b) => PLAN_STATUSES.indexOf(a.status) - PLAN_STATUSES.indexOf(b.status) || a.title.localeCompare(b.title)).map(plainPlan);
}

export function addPlan(root: string, from: { title: string; body?: string }): Promise<WorkPlan> {
  return inTurn(root, async () => {
    const title = oneLine(from.title).slice(0, TITLE_CHARS);
    if (!title) throw new Error('A plan needs a title.');
    const base = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '') || 'plan';
    let id = base;
    for (let n = 2; await readPlan(root, id); n++) id = `${base}-${n}`;
    const now = Date.now();
    const plan: StoredPlan = { id, title, status: 'active', body: String(from.body ?? '').slice(0, BODY_CHARS).trim(), created: now, updated: now, file: join(PLAN_DIR, `${id}.md`).replace(/\\/g, '/'), extra: [] };
    await savePlan(root, plan);
    return plainPlan(plan);
  });
}

export function updatePlan(root: string, id: string, patch: { title?: string; body?: string; status?: WorkPlan['status']; issue?: number | null; mirrored?: string | null }): Promise<WorkPlan> {
  return inTurn(root, async () => {
    const plan = planSlug(`${id}.md`) ? await readPlan(root, id) : undefined;
    if (!plan) throw new Error(`There is no plan called ${id}.`);
    if (patch.title !== undefined) {
      const title = oneLine(patch.title).slice(0, TITLE_CHARS);
      if (!title) throw new Error('A plan needs a title.');
      plan.title = title;
    }
    if (patch.body !== undefined) plan.body = String(patch.body).slice(0, BODY_CHARS).trim();
    if (patch.status !== undefined) {
      if (!PLAN_STATUSES.includes(patch.status)) throw new Error('unknown status');
      plan.status = patch.status;
    }
    if (patch.issue !== undefined) plan.issue = patch.issue && Number.isInteger(patch.issue) && patch.issue > 0 ? patch.issue : undefined;
    if (patch.mirrored !== undefined) plan.mirrored = oneLine(patch.mirrored) || undefined;
    if (patch.title !== undefined || patch.body !== undefined || patch.status !== undefined) plan.updated = Date.now();
    await savePlan(root, plan);
    return plainPlan(plan);
  });
}

/** Removes a plan's document. Its items stay in the queue, belonging to no plan. */
export function removePlan(root: string, id: string): Promise<void> {
  return inTurn(root, async () => {
    if (!planSlug(`${id}.md`) || !(await readPlan(root, id))) throw new Error(`There is no plan called ${id}.`);
    await rm(join(root, PLAN_DIR, `${id}.md`));
  });
}

// ---------- Settings ----------

/** Minutes of work after which an agent is asked where its item stands, unless the project says otherwise. */
export const REPORT_AFTER = 5;

/** What the project has set for its work: kept in the project too, so everyone who works on it has the same. */
export async function readSettings(root: string): Promise<WorkSettings> {
  try {
    const raw = JSON.parse(await readFile(join(root, SETTINGS_FILE), 'utf8')) as { test?: unknown; report?: unknown; reportAfter?: unknown; found?: unknown; github?: { mirror?: unknown } };
    return { found: raw.found === 'fix' ? 'fix' : 'queue', test: typeof raw.test === 'string' && raw.test.trim() ? raw.test.trim().slice(0, 500) : undefined, mirror: raw.github?.mirror === true, report: raw.report !== false, reportAfter: typeof raw.reportAfter === 'number' && raw.reportAfter >= 0 ? Math.min(raw.reportAfter, 600) : REPORT_AFTER };
  } catch {
    return { mirror: false, report: true, reportAfter: REPORT_AFTER, found: 'queue' };
  }
}

/** The same setting read at once, for a session that is being started. */
export function foundPolicy(root: string): 'queue' | 'fix' {
  try {
    return (JSON.parse(readFileSync(join(root, SETTINGS_FILE), 'utf8')) as { found?: unknown }).found === 'fix' ? 'fix' : 'queue';
  } catch {
    return 'queue';
  }
}

/** What an agent is told to do with something broken that is not its item. */
export const foundWords = (found: 'queue' | 'fix'): string =>
  [
    'When something turns out broken while you work (a failing test, a bug you notice), which of three kinds it is decides what you do.',
    'Your own change caused it: it is part of your work, fix it.',
    'You did not cause it, but it belongs to what you are at (the item cannot be finished or checked without it, or it is in the very code the item is about): fix it as part of your item, as a step of its own in the item\'s progress, with a problem line there while it is open. Only when that would be large, risky, or a decision that is the user\'s: add it to the work queue as a new item of high priority, record it as a problem on your item, and say that your item waits for it.',
    found === 'fix'
      ? 'It has nothing to do with what you are at: fix it right away when the fix is small and safe, but as work of its own that the user can see: first add it to the work queue as a new item (tag it "bug") and take that item, so it shows as being done; fix it and record its progress with every step done; then go back to what you were at. When it is large, risky, or a decision that is the user\'s, only add the item, do not take it, and carry on.'
      : 'It has nothing to do with what you are at: do not fix it now. Add it to the work queue as a new item saying what fails and how to see it (tag it "bug"), mention it in your answer, and carry on.',
  ].join(' ');

export function writeSettings(root: string, patch: { test?: string | null; mirror?: boolean; report?: boolean; reportAfter?: number; found?: 'queue' | 'fix' }): Promise<WorkSettings> {
  return inTurn(root, async () => {
    const file = join(root, SETTINGS_FILE);
    let raw: Record<string, unknown> = {};
    try {
      raw = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    } catch {
      /* none yet */
    }
    // What other tools keep in the file stays.
    if (patch.test !== undefined) {
      if (patch.test?.trim()) raw.test = patch.test.trim().slice(0, 500);
      else delete raw.test;
    }
    if (patch.found !== undefined) {
      if (patch.found === 'fix') raw.found = 'fix';
      else delete raw.found;
    }
    if (patch.report !== undefined) {
      if (patch.report) delete raw.report;
      else raw.report = false;
    }
    if (patch.reportAfter !== undefined && Number.isFinite(patch.reportAfter) && patch.reportAfter >= 0) {
      if (patch.reportAfter === REPORT_AFTER) delete raw.reportAfter;
      else raw.reportAfter = Math.min(patch.reportAfter, 600);
    }
    if (patch.mirror !== undefined) raw.github = { ...((raw.github as object) ?? {}), mirror: patch.mirror };
    await mkdir(join(root, '.lightshell'), { recursive: true });
    await writeFile(file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
    return readSettings(root);
  });
}

// ---------- What a session is told ----------

const stepsLine = (p: WorkProgress | undefined): string => (p?.steps.length ? `${p.steps.filter((x) => x.done).length} of ${p.steps.length} steps done` : '');

function itemBrief(w: WorkItem, full: boolean): string[] {
  const out = [`- Item ${w.id} [${w.status}]: ${w.title}${w.tags.length ? ` (${w.tags.join(', ')})` : ''}${stepsLine(w.progress) ? ` — ${stepsLine(w.progress)}` : ''}`];
  if (!full) return out;
  if (w.body) out.push('', w.body, '');
  if (w.progress) out.push('Where it stands:', ...formatProgress(w.progress), '');
  if (w.log.length) out.push('What happened so far:', ...w.log.slice(-8).map((l) => `- ${l}`), '');
  return out;
}

/** How an agent is asked to keep the lasting record, in the same words for every agent. */
export const KEEPING = (file: string, found: 'queue' | 'fix' = 'queue'): string =>
  [
    `Keep the record of this work up to date as you go, so that it can be carried on in a new session that remembers nothing of this one. It is the file ${file} in the project's main folder: under "## Progress", a task list of the steps ("- [x] done", "- [ ] still to do"; what is done stays in the list, in its words) and a line "- Problem: ..." for anything unexpected that stands in the way.`,
    'Write the steps once you know them. After that, update the record only when something that matters changes (a problem turns up or is solved, the steps themselves change, a large part is finished) and before you end a long stretch of work: not after every small step. If you have tools for the work queue, use its progress tool for this instead of editing the file.',
    `Keep to what the item asks. When you come across other work that needs doing, do not do it now: add it to the work queue as a new item. ${foundWords(found)} Leave the plan and the other items as they are unless you are asked to plan.`,
  ].join('\n');

/** What a session needs to carry on with a plan, or with one item: the lasting record, written out. */
export async function workBrief(root: string, what: { plan?: string; item?: number }): Promise<string> {
  const items = await listWork(root);
  const { found } = await readSettings(root);
  if (what.item !== undefined) {
    const w = items.find((x) => x.id === what.item);
    if (!w) throw new Error(`There is no item ${what.item} in the work queue.`);
    const plan = w.plan ? (await listPlans(root)).find((p) => p.id === w.plan) : undefined;
    return [
      `Please work on item ${w.id} of this project's work queue: ${w.title}`,
      ...(w.body ? ['', w.body] : []),
      '',
      ...(w.progress ? ['Earlier work on it left this record of where it stands:', ...formatProgress(w.progress), ''] : []),
      ...(w.log.length ? ['What happened so far:', ...w.log.slice(-8).map((l) => `- ${l}`), ''] : []),
      ...(w.issue ? [`It is for GitHub issue #${w.issue}.`] : []),
      ...(plan ? [`It belongs to the plan "${plan.title}" (${plan.file}); read that first.`] : []),
      KEEPING(w.file, found),
    ].join('\n');
  }
  const plan = (await listPlans(root)).find((p) => p.id === what.plan);
  if (!plan) throw new Error(`There is no plan called ${what.plan}.`);
  const mine = items.filter((w) => w.plan === plan.id);
  const of = (s: WorkStatus) => mine.filter((w) => w.status === s);
  const next = of('doing')[0] ?? of('todo')[0];
  return [
    `Please carry on with the plan "${plan.title}" of this project. The plan is the file ${plan.file} in the project's main folder; its steps are the items of the work queue (${WORK_DIR.replace(/\\/g, '/')}/) that name it.`,
    ...(plan.body ? ['', 'The plan:', '', plan.body] : []),
    '',
    `Of its ${mine.length} item${mine.length === 1 ? '' : 's'}, ${of('done').length} ${of('done').length === 1 ? 'is' : 'are'} done.`,
    ...(of('doing').length ? ['', 'Being worked on:', ...of('doing').flatMap((w) => itemBrief(w, true))] : []),
    ...(of('review').length ? ['', 'Waiting to be looked at by the user (do not redo these):', ...of('review').flatMap((w) => itemBrief(w, false))] : []),
    ...(of('todo').length ? ['', 'Still to do, in this order:', ...of('todo').flatMap((w, i) => itemBrief(w, i === 0 && !of('doing').length))] : []),
    '',
    next ? `Carry on with item ${next.id}. ${KEEPING(next.file, found)}` : 'Every item of the plan is done or waiting to be looked at. Say what you think the plan still needs, and add it to the work queue as items of this plan.',
  ].join('\n');
}
