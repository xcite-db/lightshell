// Persistent storage: one LMDB environment with named tables.
//
//   projects   <proj>                     -> ProjectMeta (JSON)
//   tabs       <proj>#<tab>               -> TabMeta (JSON)
//   commands   <proj>#<tab>#<seq>         -> CommandRec (JSON)
//   output     <proj>#<tab>#<seq>#<chunk> -> raw output text
//   events     <proj>#<tab>#<seq>         -> ClaudeEvent (JSON), for Claude tabs
//   images     <proj>#<tab>#<seq>#<n>     -> image attached to a user message
//   meta       <name>                     -> settings, token, schema version
//
// <seq> and <chunk> are zero-padded so byte order equals chronological order.
// Everything else in the server goes through the Store interface, so another
// backend can replace LMDB without touching the rest.

import { open, type Database, type RootDatabase } from 'lmdb';
import type { ClaudeEvent, CommandRec, ImageData, ProjectMeta, TabMeta } from './protocol.js';

const SEP = '#';
/** Sorts after every character we put in a key; closes a prefix range. */
const END = '￿';
const PAD = 10;

const pad = (n: number) => String(n).padStart(PAD, '0');
const tabKey = (proj: string, tab: string) => proj + SEP + tab;
const cmdKey = (proj: string, tab: string, seq: number) => tabKey(proj, tab) + SEP + pad(seq);
const outKey = (proj: string, tab: string, seq: number, chunk: number) =>
  cmdKey(proj, tab, seq) + SEP + pad(chunk);

export interface Store {
  getMeta<T>(name: string): T | undefined;
  putMeta(name: string, value: unknown): Promise<void>;

  listProjects(): ProjectMeta[];
  getProject(proj: string): ProjectMeta | undefined;
  putProject(p: ProjectMeta): Promise<void>;
  deleteProject(proj: string): Promise<void>;

  listTabs(proj: string): TabMeta[];
  getTab(proj: string, tab: string): TabMeta | undefined;
  putTab(t: TabMeta): Promise<void>;
  deleteTab(proj: string, tab: string): Promise<void>;

  getCommand(proj: string, tab: string, seq: number): CommandRec | undefined;
  putCommand(proj: string, tab: string, c: CommandRec): Promise<void>;
  /** Newest-first page of commands with seq < before, returned oldest-first. */
  listCommands(proj: string, tab: string, before: number, limit: number): CommandRec[];

  appendOutput(proj: string, tab: string, seq: number, chunk: number, data: string): void;
  /** Removes the oldest stored output of one command, about this many characters of it; says how many went. */
  dropOutput(proj: string, tab: string, seq: number, chars: number): number;
  /** Stored output of one command; only the last maxChars when it is longer. */
  readOutput(
    proj: string,
    tab: string,
    seq: number,
    maxChars: number,
  ): { text: string; clipped: boolean };

  putEvent(proj: string, tab: string, e: ClaudeEvent): void;
  /** Newest-first page of events with seq < before, returned oldest-first. */
  listEvents(proj: string, tab: string, before: number, limit: number): ClaudeEvent[];

  putImage(proj: string, tab: string, seq: number, n: number, image: ImageData): void;
  getImage(proj: string, tab: string, seq: number, n: number): ImageData | undefined;

  /** Resolves once everything written so far is committed to disk. */
  flush(): Promise<void>;
  close(): Promise<void>;
}

export class LmdbStore implements Store {
  private root: RootDatabase;
  private projects: Database<ProjectMeta, string>;
  private tabs: Database<TabMeta, string>;
  private commands: Database<CommandRec, string>;
  private output: Database<string, string>;
  private events: Database<ClaudeEvent, string>;
  private images: Database<ImageData, string>;
  private meta: Database<unknown, string>;

  constructor(path: string) {
    this.root = open({ path, maxDbs: 32 });
    this.projects = this.root.openDB({ name: 'projects', encoding: 'json' });
    this.tabs = this.root.openDB({ name: 'tabs', encoding: 'json' });
    this.commands = this.root.openDB({ name: 'commands', encoding: 'json' });
    this.output = this.root.openDB({ name: 'output', encoding: 'string' });
    this.events = this.root.openDB({ name: 'events', encoding: 'json' });
    this.images = this.root.openDB({ name: 'images', encoding: 'json' });
    this.meta = this.root.openDB({ name: 'meta', encoding: 'json' });
  }

  getMeta<T>(name: string): T | undefined {
    return this.meta.get(name) as T | undefined;
  }

  async putMeta(name: string, value: unknown): Promise<void> {
    await this.meta.put(name, value);
  }

  listProjects(): ProjectMeta[] {
    return [...this.projects.getRange({})].map((e) => e.value);
  }

  getProject(proj: string): ProjectMeta | undefined {
    return this.projects.get(proj);
  }

  async putProject(p: ProjectMeta): Promise<void> {
    await this.projects.put(p.id, p);
  }

  async deleteProject(proj: string): Promise<void> {
    const prefix = proj + SEP;
    await this.root.transaction(() => {
      this.projects.remove(proj);
      this.removePrefix(this.tabs, prefix);
      this.removePrefix(this.commands, prefix);
      this.removePrefix(this.output, prefix);
      this.removePrefix(this.events, prefix);
      this.removePrefix(this.images, prefix);
    });
  }

  listTabs(proj: string): TabMeta[] {
    const prefix = proj + SEP;
    return [...this.tabs.getRange({ start: prefix, end: prefix + END })].map((e) => e.value);
  }

  getTab(proj: string, tab: string): TabMeta | undefined {
    return this.tabs.get(tabKey(proj, tab));
  }

  async putTab(t: TabMeta): Promise<void> {
    await this.tabs.put(tabKey(t.proj, t.id), t);
  }

  async deleteTab(proj: string, tab: string): Promise<void> {
    const prefix = tabKey(proj, tab) + SEP;
    await this.root.transaction(() => {
      this.tabs.remove(tabKey(proj, tab));
      this.removePrefix(this.commands, prefix);
      this.removePrefix(this.output, prefix);
      this.removePrefix(this.events, prefix);
      this.removePrefix(this.images, prefix);
    });
  }

  getCommand(proj: string, tab: string, seq: number): CommandRec | undefined {
    return this.commands.get(cmdKey(proj, tab, seq));
  }

  async putCommand(proj: string, tab: string, c: CommandRec): Promise<void> {
    await this.commands.put(cmdKey(proj, tab, c.seq), c);
  }

  listCommands(proj: string, tab: string, before: number, limit: number): CommandRec[] {
    return this.page(this.commands, proj, tab, before, limit);
  }

  putEvent(proj: string, tab: string, e: ClaudeEvent): void {
    void this.events.put(cmdKey(proj, tab, e.seq), e);
  }

  listEvents(proj: string, tab: string, before: number, limit: number): ClaudeEvent[] {
    return this.page(this.events, proj, tab, before, limit);
  }

  putImage(proj: string, tab: string, seq: number, n: number, image: ImageData): void {
    void this.images.put(outKey(proj, tab, seq, n), image);
  }

  getImage(proj: string, tab: string, seq: number, n: number): ImageData | undefined {
    return this.images.get(outKey(proj, tab, seq, n));
  }

  private page<T>(db: Database<T, string>, proj: string, tab: string, before: number, limit: number): T[] {
    const prefix = tabKey(proj, tab) + SEP;
    // Reverse ranges start at `start` and run down towards `end`.
    const start = Number.isFinite(before) ? cmdKey(proj, tab, before) : prefix + END;
    const out: T[] = [];
    for (const { key, value } of db.getRange({ start, end: prefix, reverse: true })) {
      if (key === start) continue; // `before` itself is excluded
      out.push(value);
      if (out.length >= limit) break;
    }
    return out.reverse();
  }

  appendOutput(proj: string, tab: string, seq: number, chunk: number, data: string): void {
    // Not awaited: lmdb batches these into the next commit.
    void this.output.put(outKey(proj, tab, seq, chunk), data);
  }

  dropOutput(proj: string, tab: string, seq: number, chars: number): number {
    const prefix = cmdKey(proj, tab, seq) + SEP;
    let gone = 0;
    for (const { key, value } of this.output.getRange({ start: prefix, end: prefix + END })) {
      if (gone >= chars) break;
      gone += value.length;
      void this.output.remove(key);
    }
    return gone;
  }

  readOutput(
    proj: string,
    tab: string,
    seq: number,
    maxChars: number,
  ): { text: string; clipped: boolean } {
    const prefix = cmdKey(proj, tab, seq) + SEP;
    const parts: string[] = [];
    let total = 0;
    let clipped = false;
    // Walk backwards so a huge output costs only its tail.
    for (const { value } of this.output.getRange({
      start: prefix + END,
      end: prefix,
      reverse: true,
    })) {
      if (total >= maxChars) {
        clipped = true;
        break;
      }
      parts.push(value);
      total += value.length;
    }
    let text = parts.reverse().join('');
    if (text.length > maxChars) {
      text = text.slice(text.length - maxChars);
      // Start on a line boundary so the first visible line is whole.
      const nl = text.indexOf('\n');
      if (nl >= 0 && nl < 4096) text = text.slice(nl + 1);
      clipped = true;
    }
    return { text, clipped };
  }

  async flush(): Promise<void> {
    await this.root.flushed;
  }

  async close(): Promise<void> {
    await this.root.flushed;
    await this.root.close();
  }

  private removePrefix(db: Database<any, string>, prefix: string): void {
    for (const key of db.getKeys({ start: prefix, end: prefix + END })) db.remove(key);
  }
}
