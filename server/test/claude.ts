// Live test of Claude tabs. It talks to the real Claude service through the
// Claude Code installation on this machine, so it uses a little of that
// account's quota and is not part of `npm test`.
//
//   npm run test:claude -w server

import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { WebSocket } from 'ws';
import type { ClaudeEvent, ClientMsg, ProjectView, ServerMsg } from '../src/protocol.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = mkdtempSync(join(tmpdir(), 'lightshell-claude-'));
const workDir = mkdtempSync(join(tmpdir(), 'lightshell-claude-work-'));
const port = 18433 + Math.floor(Math.random() * 500);

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `\n     ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
}

function startServer(): Promise<{ proc: ChildProcess; token: string }> {
  return new Promise((resolve, reject) => {
    const proc = fork(join(here, '..', 'src', 'index.ts'), ['--port', String(port), '--data', dataDir], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
    });
    let out = '';
    proc.stdout!.on('data', (d) => (out += d));
    proc.on('message', (m) => {
      if (m !== 'ready') return;
      setTimeout(() => {
        const token = /#token=(\S+)/.exec(out)?.[1];
        if (token) resolve({ proc, token });
        else reject(new Error('no token in server output'));
      }, 100);
    });
    proc.on('error', reject);
  });
}

function stopServer(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    proc.on('exit', () => resolve());
    proc.send('stop');
  });
}

class Client {
  projects: ProjectView[] = [];
  events = new Map<number, ClaudeEvent>();
  deltas = '';
  private ws!: WebSocket;
  private waiters: { test: (m: ServerMsg) => boolean; resolve: (m: ServerMsg) => void }[] = [];

  async connect(token: string): Promise<void> {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((res, rej) => {
      this.ws.once('open', res);
      this.ws.once('error', rej);
    });
    this.ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString()) as ServerMsg;
      if (m.type === 'projects') this.projects = m.projects;
      if (m.type === 'claudeEvent') this.events.set(m.event.seq, m.event);
      if (m.type === 'claudeDelta') this.deltas += m.text;
      if (m.type === 'error') console.log(`     server error: ${m.message}`);
      this.waiters = this.waiters.filter((w) => {
        if (!w.test(m)) return true;
        w.resolve(m);
        return false;
      });
    });
    this.send({ type: 'auth', token });
    await this.wait((m) => m.type === 'projects');
  }

  send(m: ClientMsg): void {
    this.ws.send(JSON.stringify(m));
  }

  wait<T extends ServerMsg = ServerMsg>(test: (m: ServerMsg) => boolean, ms = 180_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for a server message')), ms);
      this.waiters.push({
        test,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m as T);
        },
      });
    });
  }

  /** Resolves when the current turn's result event arrives. */
  turn(): Promise<ServerMsg> {
    return this.wait((m) => m.type === 'claudeEvent' && m.event.k === 'result');
  }

  list(): ClaudeEvent[] {
    return [...this.events.values()].sort((a, b) => a.seq - b.seq);
  }

  close(): void {
    this.ws.close();
  }
}

/** A one-colour PNG, built by hand so the test needs no image library. */
function solidPng(w: number, h: number, rgb: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, Buffer.from(rgb))]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: h }, () => row)));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', head),
    chunk('IDAT', pixels),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function main(): Promise<void> {
  let server = await startServer();
  let c = new Client();
  await c.connect(server.token);

  c.send({ type: 'createProject', name: 'claude-test', root: workDir });
  await c.wait((m) => m.type === 'projects' && m.projects.length === 1);
  const proj = c.projects[0].id;
  c.send({ type: 'createTab', proj, kind: 'claude' });
  await c.wait((m) => m.type === 'projects' && m.projects[0].tabs.length === 2);
  const tab = c.projects[0].tabs[1];
  check('claude tab created', tab.type === 'claude' && tab.title === 'claude 1', tab);

  // 1. A plain reply, streamed.
  let done = c.turn();
  c.send({ type: 'claudeSend', proj, tab: tab.id, text: 'Reply with exactly this and nothing else: The word is heliotrope.' });
  await done;
  let ev = c.list();
  check('user message stored', ev[0]?.k === 'user');
  if (ev.some((e) => e.k === 'error' && /not signed in/i.test(e.text))) {
    for (const e of ev) if (e.k === 'error') console.log('\n' + e.text);
    console.log('\nStopped: nothing else can be tested until Claude Code is signed in.');
    failures++;
    await stopServer(server.proc);
    return;
  }
  const reply = ev.find((e) => e.k === 'text');
  check('assistant reply', reply?.k === 'text' && /heliotrope/.test(reply.text), ev);
  check('reply was streamed', /heliotrope/.test(c.deltas), c.deltas);
  const result = ev.find((e) => e.k === 'result');
  check('turn result is ok', result?.k === 'result' && result.ok, result);
  await c.wait((m) => m.type === 'projects' && !m.projects[0].tabs[1].busy, 5000).catch(() => undefined);
  check('session id saved on the tab', !!c.projects[0].tabs[1].sessionId, c.projects[0].tabs[1]);

  // 2. A tool call that needs approval; approve it.
  c.events.clear();
  done = c.turn();
  const ask = c.wait<Extract<ServerMsg, { type: 'claudeEvent' }>>(
    (m) => m.type === 'claudeEvent' && m.event.k === 'tool' && m.event.perm === 'pending',
  );
  c.send({ type: 'claudeSend', proj, tab: tab.id, text: 'Use the Write tool to create a file named note.txt in the current directory containing exactly: approved. Then say done.' });
  const asked = (await ask).event;
  check('approval was requested', asked.k === 'tool' && asked.name === 'Write', asked);
  check('nothing written before approval', !existsSync(join(workDir, 'note.txt')));
  if (asked.k === 'tool') c.send({ type: 'claudePermission', proj, tab: tab.id, id: asked.id, decision: 'allow' });
  await done;
  check('file written after approval', existsSync(join(workDir, 'note.txt')));
  ev = c.list();
  const tool = ev.find((e) => e.k === 'tool');
  check('tool event has decision and result', tool?.k === 'tool' && tool.perm === 'allow' && tool.result !== undefined, tool);

  // 3. A denied tool call.
  c.events.clear();
  done = c.turn();
  const ask2 = c.wait<Extract<ServerMsg, { type: 'claudeEvent' }>>(
    (m) => m.type === 'claudeEvent' && m.event.k === 'tool' && m.event.perm === 'pending',
  );
  c.send({ type: 'claudeSend', proj, tab: tab.id, text: 'Use the Write tool to create denied.txt containing: no. If you are not allowed, just say so and stop.' });
  const asked2 = (await ask2).event;
  if (asked2.k === 'tool') c.send({ type: 'claudePermission', proj, tab: tab.id, id: asked2.id, decision: 'deny' });
  await done;
  check('denied call wrote nothing', !existsSync(join(workDir, 'denied.txt')));

  // 4. A question from Claude, answered through the form.
  c.events.clear();
  done = c.turn();
  const ask3 = c.wait<Extract<ServerMsg, { type: 'claudeEvent' }>>(
    (m) => m.type === 'claudeEvent' && m.event.k === 'tool' && m.event.perm === 'pending',
  );
  c.send({
    type: 'claudeSend',
    proj,
    tab: tab.id,
    text: 'Use the AskUserQuestion tool to ask me exactly one question, "Which colour?", with the options Red and Blue. Then reply with only the colour I chose.',
  });
  const asked3 = (await ask3).event;
  check('question was asked', asked3.k === 'tool' && asked3.name === 'AskUserQuestion', asked3);
  if (asked3.k === 'tool') {
    const q = (asked3.input as { questions?: { question: string }[] }).questions?.[0]?.question ?? '';
    check('question text arrived', !!q, asked3.input);
    c.send({ type: 'claudeAnswer', proj, tab: tab.id, id: asked3.id, answers: { [q]: 'Blue' } });
  }
  await done;
  ev = c.list();
  const qTool = ev.find((e) => e.k === 'tool');
  check('answer stored on the question', qTool?.k === 'tool' && Object.values(qTool.answers ?? {})[0] === 'Blue', qTool);
  const qReply = ev.findLast((e) => e.k === 'text');
  check('Claude received the answer', qReply?.k === 'text' && /blue/i.test(qReply.text), qReply);

  // 5. A message sent while Claude is working waits its turn.
  c.events.clear();
  await c.wait((m) => m.type === 'projects' && !m.projects[0].tabs[1].busy, 5000).catch(() => undefined);
  const firstDone = c.turn();
  const queued = c.wait<Extract<ServerMsg, { type: 'claudeQueue' }>>((m) => m.type === 'claudeQueue' && m.queued.length === 1);
  c.send({ type: 'claudeSend', proj, tab: tab.id, text: 'Reply with only the word alpha.' });
  c.send({ type: 'claudeSend', proj, tab: tab.id, text: 'Reply with only the word beta.' });
  check('second message was queued', (await queued).queued[0].text.includes('beta'));
  await firstDone;
  await c.turn();
  ev = c.list();
  const kinds = ev.filter((e) => e.k === 'user' || e.k === 'result').map((e) => e.k).join(' ');
  check('queued message ran after the first turn', kinds === 'user result user result', kinds);
  const texts = ev.filter((e) => e.k === 'text').map((e) => (e.k === 'text' ? e.text : ''));
  check('both messages were answered in order', /alpha/i.test(texts[0] ?? '') && /beta/i.test(texts.at(-1) ?? ''), texts);

  // 6. An attached image reaches Claude and can be fetched back.
  c.events.clear();
  await c.wait((m) => m.type === 'projects' && !m.projects[0].tabs[1].busy, 5000).catch(() => undefined);
  const png = solidPng(64, 64, [220, 20, 20]).toString('base64');
  done = c.turn();
  c.send({
    type: 'claudeSend',
    proj,
    tab: tab.id,
    text: 'What single colour fills this image? Answer with one word.',
    images: [{ mime: 'image/png', data: png }],
  });
  await done;
  ev = c.list();
  const withImage = ev.find((e) => e.k === 'user');
  check('image recorded on the message', withImage?.k === 'user' && withImage.images?.length === 1, withImage);
  const seen = ev.findLast((e) => e.k === 'text');
  check('Claude saw the image', seen?.k === 'text' && /red/i.test(seen.text), seen);
  const back = c.wait<Extract<ServerMsg, { type: 'claudeImage' }>>((m) => m.type === 'claudeImage');
  c.send({ type: 'claudeImage', proj, tab: tab.id, seq: withImage?.seq ?? 0, n: 0 });
  check('image can be fetched back', (await back).image?.data === png);

  c.close();
  await stopServer(server.proc);

  // ---- restart: history is there and the conversation resumes ----
  server = await startServer();
  c = new Client();
  await c.connect(server.token);
  const hist = c.wait<Extract<ServerMsg, { type: 'claudeHistory' }>>((m) => m.type === 'claudeHistory');
  c.send({ type: 'openTab', proj, tab: tab.id });
  const h = await hist;
  check('conversation survives a restart', h.events.filter((e) => e.k === 'user').length === 7, h.events.map((e) => e.k));

  done = c.turn();
  c.send({ type: 'claudeSend', proj, tab: tab.id, text: 'What was the word I gave you in my first message? Answer with that one word.' });
  await done;
  const recall = c.list().find((e) => e.k === 'text');
  check('resumed session remembers the conversation', recall?.k === 'text' && /heliotrope/i.test(recall.text), recall);

  // ---- slash commands and auto mode ----
  const cmds = c.wait<Extract<ServerMsg, { type: 'claudeHistory' }>>((m) => m.type === 'claudeHistory');
  c.send({ type: 'openTab', proj, tab: tab.id });
  const names = (await cmds).commands.map((x) => x.name);
  check('slash commands are listed', names.includes('compact') && names.includes('clear'), names.length);

  c.events.clear();
  done = c.turn();
  c.send({ type: 'claudeSend', proj, tab: tab.id, text: '/context' });
  await done;
  check('/context shows its output', c.list().some((e) => e.k === 'text' && /context usage/i.test(e.text)), c.list().map((e) => e.k));

  // ---- model choice ----
  const ms = c.wait<Extract<ServerMsg, { type: 'claudeHistory' }>>((m) => m.type === 'claudeHistory');
  c.send({ type: 'openTab', proj, tab: tab.id });
  const models = (await ms).models;
  check('models are listed', models.length > 0, models);
  const other = models.find((m) => /haiku/i.test(m.value + m.name)) ?? models.find((m) => /sonnet/i.test(m.value + m.name));
  if (!other) console.log('skip the model switch check: no Haiku or Sonnet model is offered');
  else {
    const before = c.projects[0].tabs[1].model;
    c.send({ type: 'claudeModel', proj, tab: tab.id, model: other.value });
    c.events.clear();
    done = c.turn();
    c.send({ type: 'claudeSend', proj, tab: tab.id, text: 'Reply with only the word ok.' });
    await done;
    await c.wait((m) => m.type === 'projects' && !!m.projects[0].tabs[1].model && m.projects[0].tabs[1].model !== before, 5000).catch(() => undefined);
    const now = c.projects[0].tabs[1];
    check('the picked model is used for the next message', now.wantModel === other.value && !!now.model && now.model !== before, [before, now.model, other.value]);
    c.send({ type: 'claudeModel', proj, tab: tab.id, model: null });
  }

  // Nobody answers an approval request here, so the file appears only if none was needed.
  c.send({ type: 'claudeMode', proj, tab: tab.id, mode: 'auto' });
  c.events.clear();
  done = c.turn();
  c.send({ type: 'claudeSend', proj, tab: tab.id, text: 'Use the Write tool to create a file named auto.txt in the current directory containing exactly: auto. Then say done.' });
  await done;
  check('auto mode writes a file without asking', existsSync(join(workDir, 'auto.txt')), c.list().map((e) => e.k));

  c.events.clear();
  done = c.turn();
  c.send({ type: 'claudeSend', proj, tab: tab.id, text: '/clear' });
  await done;
  check('/clear leaves a note in the conversation', c.list().some((e) => e.k === 'note' && /cleared/.test(e.text)), c.list().map((e) => e.k));

  c.close();
  await stopServer(server.proc);
}

main()
  .catch((err) => {
    console.error(err);
    failures++;
  })
  .finally(() => {
    for (const d of [dataDir, workDir]) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        /* files may still be mapped on Windows */
      }
    }
    console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
    process.exit(failures ? 1 : 0);
  });
