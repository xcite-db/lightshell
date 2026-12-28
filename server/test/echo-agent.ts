// A complete, small agent: it answers each message by repeating it. The smoke test runs it to
// check that agent tabs do not depend on Claude, and it is the file to copy when adding a real
// agent. See server/src/agents.ts for what each part means.
//
//   LIGHTSHELL_AGENTS=server/test/echo-agent.ts npm run dev -w server
//
// A real agent would start its program in `start`, pass each message on in `send`, and turn what
// the program reports into the callbacks used below.

import type { AgentCallbacks, AgentKind, AgentSession, AgentStart } from '../src/agents.js';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

class EchoSession implements AgentSession {
  busy = false;
  alive = true;
  private timer: NodeJS.Timeout | undefined;
  private turns = 0;

  constructor(
    private opts: AgentStart,
    private cb: AgentCallbacks,
  ) {
    // What `resume` is given the next time this tab starts a session.
    cb.started({ sessionId: opts.resume ?? `echo-${Date.now()}`, model: 'echo-1' });
  }

  send(text: string): void {
    this.busy = true;
    // "die" is a program that ends in the middle of its turn.
    if (text === 'die') {
      this.timer = setTimeout(() => {
        this.alive = false;
        this.cb.closed('Echo died');
      }, 300);
      return;
    }
    const began = Date.now();
    // Asked where the work stands (see server/src/workwatch.ts), it answers in the lines asked for.
    const reply = text.startsWith('PROGRESS REPORT')
      ? 'STANDING: Echo wrote what it was told to.\nDONE: Write the file\nTODO: Have it looked at\nPROBLEM: Nothing reads the file yet'
      : // Sent an item while working through the queue, it says how that went, as asked.
        text.includes('working through the queue unattended')
        ? /stuck/.test(text.split('\n')[0])
          ? 'ITEM BLOCKED: echo is stuck'
          : 'Did it.\nITEM DONE'
        : `${this.opts.resume ? 'again' : 'echo'} (${this.opts.mode}): ${text}`;
    this.cb.delta(reply.slice(0, 4));
    // "slow …" leaves time to be interrupted.
    // "shell …" leaves git, slow on some machines, time to note how the folder was before the turn.
    this.timer = setTimeout(() => this.work(text, reply, began), text.startsWith('slow') ? 60_000 : text.startsWith('shell') ? 2000 : 300);
  }

  // "steer …" is read during the turn; anything else waits for the turn to end.
  steer(ref: number, text: string): boolean {
    if (!this.busy || !text.startsWith('steer')) return false;
    setTimeout(() => {
      this.cb.taken(ref);
      this.cb.event({ k: 'text', text: `read meanwhile: ${text}` });
    }, 50);
    return true;
  }

  // "ask …" wants to be allowed before it goes on.
  private asking: { id: string; done: () => void } | undefined;
  decide(id: string, decision: 'allow' | 'always' | 'deny'): boolean {
    if (this.asking?.id !== id) return false;
    const { done } = this.asking;
    this.asking = undefined;
    this.cb.permissionDone(id, decision);
    done();
    return true;
  }

  private work(text: string, reply: string, began: number): void {
    if (text.startsWith('ask ') && !this.asking) {
      this.asking = { id: `call-${++this.turns}`, done: () => this.finish(reply, began, true) };
      return this.cb.permission({ id: this.asking.id, tool: 'Bash', input: { command: text.slice(4) }, always: false });
    }
    // "write NAME" changes a file, as an agent's tool would.
    const file = /^write (\S+)/.exec(text)?.[1];
    if (file) {
      const id = `call-${++this.turns}`;
      this.cb.event({ k: 'tool', id, name: 'Write', input: { file_path: file } });
      writeFileSync(resolve(this.opts.cwd, file), `written by echo: ${text}\n`);
      this.cb.toolResult(id, 'written', false);
    }
    // "shell NAME" changes a file as a command run in a shell would: no call says which file.
    const made = /^shell (\S+)/.exec(text)?.[1];
    if (made) {
      const id = `call-${++this.turns}`;
      this.cb.event({ k: 'tool', id, name: 'Bash', input: { command: `echo made > ${made}` } });
      writeFileSync(resolve(this.opts.cwd, made), `made by echo: ${text}\n`);
      this.cb.toolResult(id, '', false);
    }
    // "calls COMMAND" says it ran that command, without running it.
    const command = /^calls (.+)/.exec(text)?.[1];
    if (command) {
      const id = `call-${++this.turns}`;
      this.cb.event({ k: 'tool', id, name: 'Bash', input: { command } });
      this.cb.toolResult(id, '', false);
    }
    this.finish(reply, began, true);
  }

  private finish(reply: string, began: number, ok: boolean): void {
    clearTimeout(this.timer);
    if (!this.busy) return;
    if (ok) this.cb.event({ k: 'text', text: reply });
    this.cb.event({ k: 'result', ok, subtype: ok ? 'success' : 'interrupted', ms: Date.now() - began, cost: 0, turns: 1 });
    this.busy = false;
    this.cb.idle();
  }

  async interrupt(): Promise<void> {
    this.finish('', Date.now(), false);
  }

  async setMode(mode: string): Promise<void> {
    this.opts = { ...this.opts, mode };
  }

  close(): void {
    clearTimeout(this.timer);
    this.alive = false;
    this.cb.closed();
  }
}

const agent: AgentKind = {
  id: 'echo',
  name: 'Echo',
  glyph: '◌',
  about: 'Repeats what you say; for trying things out',
  modes: [
    { id: 'plain', label: 'Plain', hint: 'Repeats the message' },
    { id: 'loud', label: 'Loud', hint: 'Says so in its answer' },
  ],
  start: (opts, cb) => new EchoSession(opts, cb),
};

export default agent;
