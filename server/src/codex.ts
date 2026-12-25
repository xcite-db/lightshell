// Codex (OpenAI's coding agent) as an agent for agent tabs.
//
// It is driven the way OpenAI's own TypeScript SDK drives it: each turn runs
// `codex exec --experimental-json`, with the message on standard input, and reads the events it
// prints, one JSON object per line. The conversation lives in Codex's own thread, which the
// next turn resumes by its id. lightshell does not bundle Codex (the program is several hundred
// megabytes): it uses the `codex` installed on the server, with whatever sign-in that has.
//
// Run this way Codex cannot stop and ask before an action, so what it may do is set up front:
// a sandbox confines it, and each mode below is one setting of that sandbox. The tools for the
// Browser tab and the backend are offered to it over MCP for as long as a turn takes.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { AgentCallbacks, AgentKind, AgentSession, AgentStart } from './agents.js';
import { backendTools, readingOnly } from './backendtools.js';
import { browserTools } from './browsertools.js';
import type { ImageData } from './protocol.js';
import { offer } from './toolset.js';

const RESULT_CHARS = 20_000;
const INSTALL_HINT = 'Codex is not installed on this server. Install it with "npm install -g @openai/codex", sign in with "codex login" in a shell tab, then reload this page.';

/** How to start Codex: a program, and arguments that come before lightshell's own. */
interface Launch {
  file: string;
  args: string[];
}

/** The installed Codex, looked for anew each time so that installing it needs no restart. */
export function findCodex(): Launch | undefined {
  const override = process.env.LIGHTSHELL_CODEX;
  if (override) return { file: override, args: [] };
  const dirs = [...(process.env.PATH ?? '').split(delimiter), join(homedir(), '.local', 'bin')];
  for (const dir of dirs) {
    if (!dir) continue;
    if (process.platform !== 'win32') {
      if (existsSync(join(dir, 'codex'))) return { file: join(dir, 'codex'), args: [] };
      continue;
    }
    if (existsSync(join(dir, 'codex.exe'))) return { file: join(dir, 'codex.exe'), args: [] };
    // npm's launcher on Windows is a batch file; the script it starts is run directly instead.
    const script = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (existsSync(join(dir, 'codex.cmd')) && existsSync(script)) return { file: process.execPath, args: [script] };
  }
  return undefined;
}

/** The sandbox settings of each mode, as arguments to `codex exec`. */
const MODES: Record<string, string[]> = {
  edit: ['--sandbox', 'workspace-write'],
  network: ['--sandbox', 'workspace-write', '--config', 'sandbox_workspace_write.network_access=true'],
  read: ['--sandbox', 'read-only'],
};

type Item = { id?: string; type?: string } & Record<string, unknown>;

const clip = (s: string, max = RESULT_CHARS): string => (s.length > max ? `${s.slice(0, max)}\n… (${(s.length - max).toLocaleString()} more characters)` : s);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Text of what a tool of an MCP server answered. */
function mcpText(item: Item): string {
  const error = (item.error as { message?: unknown } | undefined)?.message;
  if (error) return str(error);
  const content = (item.result as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return '';
  return content.map((b: { type?: string; text?: string }) => (b?.type === 'text' ? str(b.text) : `[${b?.type ?? 'content'}]`)).join('\n');
}

class CodexSession implements AgentSession {
  busy = false;
  authFailed = false;
  private dead = false;
  private child: ChildProcess | undefined;
  private thread: string | undefined;
  /** Whether Codex has answered at all; until then a thread being resumed may turn out to be gone. */
  private heard = false;
  private stopped = false;
  /** Tool entries already made, by item id. */
  private shown = new Set<string>();
  /** How much of each message being written has been passed on. */
  private written = new Map<string, number>();
  private mode: string;
  private model: string | undefined;

  constructor(
    private opts: AgentStart,
    private cb: AgentCallbacks,
  ) {
    this.thread = opts.resume;
    this.mode = opts.mode;
    this.model = opts.model;
  }

  get alive(): boolean {
    return !this.dead;
  }

  send(text: string, images: ImageData[] = []): void {
    if (this.dead) throw new Error('the Codex session has ended');
    if (this.busy) throw new Error('Codex is still working on the previous message');
    const codex = findCodex();
    if (!codex) throw new Error(INSTALL_HINT);
    this.busy = true;
    this.stopped = false;
    const began = Date.now();

    // Pictures are handed over as files, which are removed when the turn is over.
    let scratch: string | undefined;
    const pictures: string[] = [];
    if (images.length) {
      scratch = mkdtempSync(join(tmpdir(), 'lightshell-codex-'));
      images.forEach((img, n) => {
        const file = join(scratch!, `image-${n + 1}.${img.mime.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'}`);
        writeFileSync(file, Buffer.from(img.data, 'base64'), { mode: 0o600 });
        pictures.push(file);
      });
    }

    // The same command line as OpenAI's SDK builds. Nothing can be asked for in this mode.
    const args = [...codex.args, 'exec', '--experimental-json'];
    if (this.model) args.push('--model', this.model);
    args.push(...(MODES[this.mode] ?? MODES.edit), '--cd', this.opts.cwd, '--skip-git-repo-check', '--config', 'approval_policy="never"');
    if (this.thread) args.push('resume');
    for (const p of pictures) args.push('--image', p);
    if (this.thread) args.push('--', this.thread);

    void this.tools().then((t) => {
      if (this.dead) {
        if (scratch) rmSync(scratch, { recursive: true, force: true });
        return t.stop();
      }
      this.run(codex, [...args.slice(0, codex.args.length + 2), ...t.args, ...args.slice(codex.args.length + 2)], t, text, scratch, began);
    });
  }

  /** Offers lightshell's tools for this turn: the arguments and environment that tell Codex of them. */
  private async tools(): Promise<{ args: string[]; env: Record<string, string>; stop(): void }> {
    const args: string[] = [];
    const env: Record<string, string> = {};
    const stops: (() => void)[] = [];
    const sets = [browserTools(this.opts.browser), ...(this.opts.backend ? [backendTools(this.opts.backend)] : [])];
    for (const set of sets) {
      // Without them it works as well as it ever did.
      const o = await offer(this.mode === 'read' ? readingOnly(set) : set).catch(() => undefined);
      if (!o) continue;
      const key = `LIGHTSHELL_${set.name.toUpperCase()}_TOKEN`;
      const at = `mcp_servers.${set.name}`;
      // Nobody can be asked in this mode, so what is not approved beforehand would be refused.
      args.push('--config', `${at}.url="${o.url}"`, '--config', `${at}.bearer_token_env_var="${key}"`, '--config', `${at}.default_tools_approval_mode="approve"`, '--config', `${at}.tool_timeout_sec=180`);
      env[key] = o.secret;
      stops.push(o.stop);
    }
    return { args, env, stop: () => stops.forEach((s) => s()) };
  }

  private run(codex: Launch, args: string[], tools: { env: Record<string, string>; stop(): void }, text: string, scratch: string | undefined, began: number): void {
    const child = spawn(codex.file, args, { cwd: this.opts.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...this.opts.env, ...tools.env } });
    this.child = child;
    if (this.stopped) child.kill(); // stopped before it began
    let stderr = '';
    let failure: string | undefined;
    let finished = false;
    let done = false;

    /** Ends the turn once: with Codex's own word on it, or with why the program went away. */
    const over = (error?: string) => {
      if (done) return;
      done = true;
      this.child = undefined;
      tools.stop();
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      this.written.clear();
      if (this.dead) return; // closed meanwhile; that has been said
      const failed = error ?? failure;
      if (failed && !this.stopped) {
        const signIn = /log ?in|sign ?in|unauthorized|api key|401|credential/i.test(failed);
        if (signIn) this.authFailed = true;
        const text = signIn && !/codex login/.test(failed) ? `${failed}\nCodex may not be signed in on this server: run "codex login" in a shell tab.` : failed;
        // A thread that could not be taken up again is given up, so the next message starts a new one.
        if (this.thread && !this.heard) {
          this.busy = false;
          this.dead = true;
          return this.cb.closed(text);
        }
        this.cb.event({ k: 'error', text });
      }
      this.cb.event({ k: 'result', ok: !failed && !this.stopped, subtype: this.stopped ? 'interrupted' : failed ? 'error' : 'success', ms: Date.now() - began, cost: 0, turns: 1 });
      this.busy = false;
      this.cb.idle();
    };

    child.on('error', (err) => over(`Codex could not be started: ${err.message}`));
    child.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(text);
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      let e: { type?: string; thread_id?: string; item?: Item; error?: { message?: string }; message?: string };
      try {
        e = JSON.parse(line) as typeof e;
      } catch {
        return; // not an event; Codex's own notes go to standard error
      }
      this.heard = true;
      if (e.type === 'thread.started' && e.thread_id) this.started(e.thread_id);
      else if (e.type === 'turn.started' && this.thread) this.started(this.thread);
      else if ((e.type === 'item.started' || e.type === 'item.updated' || e.type === 'item.completed') && e.item) this.item(e.item, e.type === 'item.completed');
      else if (e.type === 'turn.completed') finished = true;
      else if (e.type === 'turn.failed') failure = e.error?.message || 'The turn failed.';
      else if (e.type === 'error') failure = e.message || 'Codex reported an error.';
    });
    child.on('close', (code, signal) => {
      lines.close();
      if (finished || failure || this.stopped) return over();
      // What it wrote for people, without its remark about where the message came from.
      const said = stderr.split('\n').filter((l) => l.trim() && !/^Reading prompt from stdin/.test(l)).join('\n');
      over(said || `Codex ended ${signal ? `on signal ${signal}` : `with code ${code ?? 1}`} before the turn was over.`);
    });
  }

  private reported: string | undefined;
  private started(thread: string): void {
    this.thread = thread;
    if (this.reported === thread) return;
    this.reported = thread;
    this.cb.started({ sessionId: thread, model: this.model ?? '' });
  }

  /** Turns one of Codex's items into conversation entries. `done`: it has reached its final state. */
  private item(item: Item, done: boolean): void {
    const id = str(item.id) || `item-${this.shown.size}`;
    const tool = (name: string, input: unknown) => {
      if (this.shown.has(id)) return;
      this.shown.add(id);
      this.cb.event({ k: 'tool', id, name, input });
    };
    switch (item.type) {
      case 'agent_message': {
        const text = str(item.text);
        if (!done) {
          // Written piece by piece: pass on what is new.
          const had = this.written.get(id) ?? 0;
          if (text.length > had) this.cb.delta(text.slice(had));
          this.written.set(id, text.length);
        } else if (text) this.cb.event({ k: 'text', text });
        return;
      }
      case 'reasoning':
        if (done && str(item.text)) this.cb.event({ k: 'thinking', text: str(item.text) });
        return;
      case 'command_execution': {
        tool('Bash', { command: str(item.command) });
        if (!done) return;
        const code = typeof item.exit_code === 'number' ? item.exit_code : undefined;
        const out = clip(str(item.aggregated_output));
        const bad = item.status === 'failed' || (code !== undefined && code !== 0);
        return this.cb.toolResult(id, code ? `${out}${out && !out.endsWith('\n') ? '\n' : ''}(exit code ${code})` : out, bad);
      }
      case 'file_change': {
        if (!done) return;
        // One entry for each file, so each can be opened from the conversation.
        const changes = Array.isArray(item.changes) ? (item.changes as { path?: unknown; kind?: unknown }[]) : [];
        changes.forEach((c, n) => {
          const one = `${id}:${n}`;
          if (this.shown.has(one)) return;
          this.shown.add(one);
          const name = c.kind === 'add' ? 'Write' : c.kind === 'delete' ? 'Delete' : 'Edit';
          this.cb.event({ k: 'tool', id: one, name, input: { file_path: str(c.path) } });
          this.cb.toolResult(one, item.status === 'failed' ? 'The change could not be applied.' : c.kind === 'add' ? 'created' : c.kind === 'delete' ? 'deleted' : 'changed', item.status === 'failed');
        });
        return;
      }
      case 'mcp_tool_call':
        tool(`mcp__${str(item.server)}__${str(item.tool)}`, item.arguments ?? {});
        if (done) this.cb.toolResult(id, clip(mcpText(item)), item.status === 'failed');
        return;
      case 'web_search':
        tool('WebSearch', { query: str(item.query) });
        if (done) this.cb.toolResult(id, '', false);
        return;
      case 'todo_list': {
        const todos = (Array.isArray(item.items) ? (item.items as { text?: unknown; completed?: unknown }[]) : []).map((t) => ({ content: str(t.text), status: t.completed ? 'completed' : 'pending' }));
        tool('TodoWrite', { todos });
        if (done) this.cb.toolResult(id, todos.map((t) => `${t.status === 'completed' ? '[x]' : '[ ]'} ${t.content}`).join('\n'), false);
        return;
      }
      case 'error': {
        if (!done) return;
        const text = str(item.message);
        if (text) this.cb.event(item.severity === 'warning' ? { k: 'note', text } : { k: 'error', text });
        return;
      }
      default: {
        // Kinds lightshell has no picture for (work handed to other agents, hooks) are shown by name.
        if (!done || !item.type) return;
        const { id: _id, type: _type, ...rest } = item;
        tool(str(item.tool) || item.type, rest);
        this.cb.toolResult(id, str(item.status), item.status === 'failed');
      }
    }
  }

  async interrupt(): Promise<void> {
    if (!this.busy) return;
    this.stopped = true;
    if (!this.child) return;
    this.child.kill();
    const child = this.child;
    setTimeout(() => {
      if (this.child === child) child.kill('SIGKILL');
    }, 3000).unref();
  }

  /** Both take effect with the next message: every turn starts Codex anew. */
  async setMode(mode: string): Promise<void> {
    this.mode = mode;
  }

  async setModel(model: string | undefined): Promise<void> {
    this.model = model;
  }

  close(): void {
    if (this.dead) return;
    this.dead = true;
    this.stopped = true;
    this.child?.kill();
    this.cb.closed();
  }
}

export const codexAgent: AgentKind = {
  id: 'codex',
  name: 'Codex',
  glyph: '◆',
  about: 'Ask Codex (OpenAI) to work on the project',
  images: true,
  modes: [
    { id: 'edit', label: 'Edit the project', hint: 'Codex may change files in the project folder and run commands there, confined by its sandbox, without network access' },
    { id: 'network', label: 'Edit, with network', hint: 'The same, and commands may use the network (to install packages, for example)' },
    { id: 'read', label: 'Read only', hint: 'Codex reads and answers, and changes nothing' },
  ],
  unavailable: () => (findCodex() ? undefined : INSTALL_HINT),
  start: (opts, cb) => new CodexSession(opts, cb),
};
