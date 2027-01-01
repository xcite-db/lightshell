// lightshell server: serves the web client and speaks the WebSocket protocol.
//
//   node dist/index.js [--port 7433] [--lan | --host <address>] [--data <dir>]
//                      [--cert <file> --key <file> [--https-port 7443]] [--trust <networks>]
//   node dist/index.js --set-password | --clear-password      (then exits)
//   node dist/index.js --networks                             (npm run networks; then exits)
//
// The server answers this computer, and other computers only on the networks
// the owner allowed (lan.ts; --lan allows the ones it is on now). --host
// replaces that with one fixed address to listen on. Every WebSocket must
// present the access token or the owner's password before it can do
// anything. Plain HTTP is answered only for
// this computer and the networks it is directly on; from anywhere else the
// connection has to arrive over HTTPS (or through an SSH tunnel, which arrives
// as this computer).

import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { agentInfos, loadAgents } from './agents.js';
import { Auth, readNewPassword } from './auth.js';
import { BrowserHost } from './browser.js';
import { listDir, receiveUpload, serveFile } from './files.js';
import { openPublished } from './publish.js';
import { openSources } from './controlplane.js';
import { openKeys } from './xcitebox.js';
import { Manager, type Viewer } from './manager.js';
import { askYesNo, identify, Lan, type Found } from './lan.js';
import { isLoopback, isNearby, parseTrusted } from './net.js';
import { CHANGE_HINT, networksMenu } from './networks.js';
import type { ClientMsg, ServerMsg } from './protocol.js';
import { selfSigned } from './selfsign.js';
import { detectShell } from './shell.js';
import { LmdbStore } from './store.js';
import { useLocalTools } from './tools.js';
import { buildOf, Updater } from './update.js';

const VERSION = '0.1.0';

useLocalTools();

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const port = Number(arg('port', process.env.LIGHTSHELL_PORT ?? '7433'));
const flag = (name: string) => process.argv.includes(`--${name}`);
const host = arg('host', process.env.LIGHTSHELL_HOST ?? '127.0.0.1');
/** Listening for this computer only; other computers are then let in network by network. */
const perNetwork = host === '127.0.0.1' || host === 'localhost' || host === '::1';
const dataDir = resolve(arg('data', process.env.LIGHTSHELL_DATA ?? join(homedir(), '.lightshell', 'data')));
const certFile = arg('cert', process.env.LIGHTSHELL_CERT ?? '');
const keyFile = arg('key', process.env.LIGHTSHELL_KEY ?? '');
const httpsPort = Number(arg('https-port', process.env.LIGHTSHELL_HTTPS_PORT ?? '7443'));
let trusted: ReturnType<typeof parseTrusted>;
let tls: { cert: Buffer; key: Buffer } | undefined;
/** Set when the certificate is one lightshell made itself. */
let selfMade: { fingerprint: string; expires: string; made: boolean } | undefined;
const wantHttps = flag('https') || process.env.LIGHTSHELL_HTTPS === '1';
try {
  trusted = parseTrusted(arg('trust', process.env.LIGHTSHELL_TRUST ?? ''));
  if (!certFile !== !keyFile) throw new Error('--cert and --key must be given together');
  if (certFile) tls = { cert: readFileSync(certFile), key: readFileSync(keyFile) };
  else if (wantHttps && !flag('set-password') && !flag('clear-password') && !flag('networks')) {
    const made = selfSigned(join(dataDir, 'tls'), detectShell().path);
    tls = made;
    selfMade = made;
  }
} catch (err) {
  console.error(`lightshell: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
const webDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist');

mkdirSync(dataDir, { recursive: true });
const store = new LmdbStore(dataDir);

const auth = await Auth.open(store);

if (flag('set-password') || flag('clear-password')) {
  let failed = false;
  try {
    await auth.setPassword(flag('clear-password') ? null : await readNewPassword());
    console.log(flag('clear-password') ? 'The password is removed.' : 'The password is set.');
    console.log('Browsers that were signed in have to sign in again. Restart the server if it is running.');
  } catch (err) {
    failed = true;
    console.error(`Nothing was changed: ${err instanceof Error ? err.message : String(err)}.`);
  }
  await store.close();
  process.exit(failed ? 1 : 0);
}

if (flag('networks')) {
  const none = () => undefined;
  const menu = new Lan({ store, hasPassword: () => false, identify, listen: async () => none, changed: none, log: none });
  await menu.refresh();
  await networksMenu(menu, auth.hasPassword);
  menu.stop();
  await store.close();
  process.exit(0);
}

if (perNetwork && flag('lan') && !auth.hasPassword) {
  console.log('--lan lets other computers sign in with a password, and none is set yet.');
  try {
    await auth.setPassword(await readNewPassword());
  } catch (err) {
    console.error(`lightshell: ${err instanceof Error ? err.message : String(err)}`);
    await store.close();
    process.exit(2);
  }
}

const clients = new Set<WebSocket>();
/** Browsers on this computer itself; only they see and change which networks are allowed. */
const ownClients = new Set<WebSocket>();
const send = (ws: WebSocket, msg: ServerMsg) => {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
};
/** The tabs each browser has asked about, as proj/tab; what a tab shows is sent only to those. */
const watching = new WeakMap<WebSocket, Set<string>>();
/** What only someone with the tab loaded has a use for: output as it comes, and the state around a conversation. */
const TAB_ONLY = new Set(['output', 'term', 'ttyMode', 'cmdStart', 'claudeDelta', 'claudeTasks', 'claudeContext', 'claudeQueue', 'claudeCommands', 'claudeModels']);

/**
 * What a browser that has not loaded the tab gets of a conversation entry: only the two that mark
 * the tab (a turn ended, an approval is waited for), without the bulk.
 */
function markOnly(msg: Extract<ServerMsg, { type: 'claudeEvent' }>): ServerMsg | undefined {
  const e = msg.event;
  if (e.k === 'result' || (e.k === 'signin' && e.state === 'open')) return msg;
  if (e.k === 'tool' && e.perm === 'pending') return { ...msg, event: { ...e, input: undefined, result: undefined } };
  return undefined;
}

const broadcast = (msg: ServerMsg) => {
  const scoped = msg.type === 'claudeEvent' || TAB_ONLY.has(msg.type);
  const k = scoped ? `${(msg as { proj: string }).proj}/${(msg as { tab: string }).tab}` : '';
  let full: string | undefined;
  let mark: string | null | undefined;
  for (const ws of clients) {
    if (ws.readyState !== ws.OPEN) continue;
    if (!scoped || watching.get(ws)?.has(k)) {
      ws.send((full ??= JSON.stringify(msg)));
      continue;
    }
    if (msg.type !== 'claudeEvent') continue;
    if (mark === undefined) {
      const slim = markOnly(msg);
      mark = slim ? JSON.stringify(slim) : null;
    }
    if (mark) ws.send(mark);
  }
};

const shell = detectShell();
try {
  await loadAgents();
} catch (err) {
  console.error(`lightshell: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
openKeys(dataDir);
openSources(dataDir);
openPublished(dataDir);
const manager = new Manager(store, shell, broadcast, new BrowserHost(join(dataDir, 'browser-profile')));
const updater = new Updater(dataDir, VERSION, broadcast, (code) => void stop(code));
updater.onFail = () => manager.release();

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveStatic(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  let path: string;
  try {
    path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (path === '/') path = '/index.html';
  const file = normalize(join(webDir, path));
  if (!file.startsWith(webDir + sep) || !existsSync(file) || !statSync(file).isFile()) {
    if (!existsSync(join(webDir, 'index.html'))) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('The web client is not built yet. Run: npm run build\n');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found\n');
    return;
  }
  res.writeHead(200, {
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    'cache-control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
  });
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).pipe(res);
}

const TOO_FAR =
  'lightshell answers plain HTTP only on its own network.\n' +
  'From elsewhere, use its HTTPS address, or an SSH tunnel:\n' +
  `  ssh -L ${port}:localhost:${port} you@this-server   then open http://localhost:${port}/\n`;

/** Plain HTTP is for nearby clients only; HTTPS is for anyone. */
const allowed = (req: IncomingMessage, secure: boolean) => secure || isNearby(req.socket.remoteAddress, trusted);

const onRequest = (secure: boolean) => (req: IncomingMessage, res: ServerResponse) => {
  if (!allowed(req, secure)) res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end(TOO_FAR);
  else if (req.url?.startsWith('/fs/')) serveFile(req, res);
  else if (req.url === '/upload') receiveUpload(req, res, auth.token);
  else serveStatic(req, res);
};
const wss = new WebSocketServer({ noServer: true, maxPayload: 48 * 1024 * 1024 });
const onUpgrade = (secure: boolean) => (req: IncomingMessage, socket: Duplex, head: Buffer) => {
  const path = (req.url ?? '').split('?')[0];
  if (path !== '/ws' || !allowed(req, secure)) {
    socket.end(`HTTP/1.1 ${path === '/ws' ? '403 Forbidden' : '404 Not Found'}\r\nConnection: close\r\n\r\n`);
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
};

const http = createServer(onRequest(false));
http.on('upgrade', onUpgrade(false));
const https = tls ? createHttpsServer(tls, onRequest(true)) : undefined;
https?.on('upgrade', onUpgrade(true));

/** Answers on one more address, until the returned function is called. */
function listenOn(address: string): Promise<() => void> {
  const servers = [createServer(onRequest(false)), ...(tls ? [createHttpsServer(tls, onRequest(true))] : [])];
  const open = new Set<Socket>();
  const close = () => {
    for (const s of servers) s.close();
    for (const s of open) s.destroy();
  };
  return new Promise((resolve, reject) => {
    let left = servers.length;
    servers.forEach((s, i) => {
      s.on('upgrade', onUpgrade(i === 1));
      s.on('connection', (socket) => {
        open.add(socket);
        socket.on('close', () => open.delete(socket));
      });
      s.on('error', (err) => {
        close();
        reject(err);
      });
      s.listen(i === 1 ? httpsPort : port, address, () => {
        if (--left === 0) resolve(close);
      });
    });
  });
}

let started = false;
let stopping = false;

const lan = perNetwork
  ? new Lan({
      store,
      hasPassword: () => auth.hasPassword,
      identify,
      listen: async (n) => {
        const close = await listenOn(n.address);
        console.log(`  network "${n.name}": other computers can open http://${n.host ?? n.address}:${port}/`);
        if (n.host) console.log(`      or, where that name is not found: http://${n.address}:${port}/`);
        if (tls) console.log(`      and from anywhere, over HTTPS: https://${n.address}:${httpsPort}/`);
        return () => {
          close();
          if (!stopping) console.log(`  network "${n.name}": closed to other computers`);
        };
      },
      changed: () => {
        for (const ws of ownClients) sendLan(ws);
        noticeNetworks();
      },
      log: (line) => console.log(line),
    })
  : undefined;

function sendLan(ws: WebSocket): void {
  if (lan) send(ws, { type: 'lan', networks: lan.view(), port });
}

const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY;
/** The question on the terminal right now, if any. */
let asking: { id: string; cancel: () => void; withdrawn: boolean } | undefined;
/** Networks already asked about or pointed out since the server started. */
const mentioned = new Set<string>();

/** Brings up a network nobody has decided about: a question on a terminal, a hint otherwise. */
function noticeNetworks(): void {
  if (!lan || !started || stopping) return;
  const fresh = lan.undecided();
  if (asking) {
    // Answered in the web app meanwhile, or the computer left that network.
    if (!fresh.some((n) => n.id === asking!.id)) {
      asking.withdrawn = true;
      asking.cancel();
    }
    return;
  }
  for (const n of fresh) {
    if (mentioned.has(n.id)) continue;
    mentioned.add(n.id);
    if (interactive) return void askAbout(n);
    console.log(`  network "${n.name}" (${n.subnet}) is new, so other computers cannot connect on it.`);
    console.log('  Allow it in the web app on this computer (Network, in the sidebar), or start with --lan.');
  }
}

async function askAbout(n: Found): Promise<void> {
  if (!lan) return;
  console.log(`\nThis computer is on a network lightshell has not been used on: "${n.name}" (${n.subnet}).`);
  const q = askYesNo('Let other computers on it connect? Asked once per network. [y/N] ');
  const mine = (asking = { id: n.id, cancel: q.cancel, withdrawn: false });
  try {
    const yes = await q.answer;
    if (yes === null) {
      // Withdrawn by us: ask again if the network comes back undecided.
      if (mine.withdrawn) mentioned.delete(n.id);
    } else if (!yes) {
      await lan.decide(n.id, false);
      console.log(`Other computers cannot connect on it. ${CHANGE_HINT}`);
    } else {
      if (!auth.hasPassword) {
        console.log('Other computers sign in with a password, and none is set yet.');
        await auth.setPassword(await readNewPassword());
        // The access token changed with it.
        for (const ws of clients) ws.close(4401, 'sign in again');
        console.log('The password is set. Browsers that were signed in have to sign in again.');
        console.log(`  open:  http://localhost:${port}/#token=${auth.token}`);
      }
      await lan.decide(n.id, true);
      console.log(CHANGE_HINT);
    }
  } catch (err) {
    console.error(`Nothing was changed: ${err instanceof Error ? err.message : String(err)}.`);
    console.log(CHANGE_HINT);
  } finally {
    asking = undefined;
    noticeNetworks();
  }
}

async function handle(ws: WebSocket, viewer: Viewer, m: ClientMsg): Promise<void> {
  switch (m.type) {
    case 'displayOpen':
      return manager.displayOpen(viewer, m.proj, m.tab);
    case 'displayLeave':
      return manager.displayLeave(viewer, m.proj);
    case 'displayStart':
      return manager.displayStart(m.proj, Number(m.width), Number(m.height));
    case 'displayStop':
      return manager.displayStop(m.proj);
    case 'displayInput':
      return manager.displayInput(m.proj, m.input);
    case 'browserOpen':
      return manager.browserOpen(viewer, m.proj, m.tab, Number(m.width), Number(m.height), m.scale === undefined ? undefined : Number(m.scale));
    case 'browserLeave':
      return manager.browserLeave(viewer, m.proj, m.tab);
    case 'browserNav':
      return manager.browserNav(m.proj, m.tab, m.url === undefined ? undefined : String(m.url), m.action);
    case 'browserReveal': {
      const tab = await manager.browserTabFor(m.proj);
      // Show the tab first: when the browser cannot start, that is where the reason appears.
      send(ws, { type: 'tabRevealed', proj: m.proj, tab });
      return manager.browserNav(m.proj, tab, String(m.url ?? ''));
    }
    case 'shellReveal':
      return send(ws, { type: 'shellDraft', proj: m.proj, tab: await manager.shellTabFor(m.proj, m.from), text: String(m.text ?? '').slice(0, 20_000) });
    case 'browserResize':
      return manager.browserResize(m.proj, m.tab, Number(m.width), Number(m.height), m.scale === undefined ? undefined : Number(m.scale));
    case 'browserMouse':
      // Input for a page that just went away is not worth an error message.
      return manager
        .browserInput(m.proj, m.tab, {
          mouse: { kind: m.kind, x: Number(m.x), y: Number(m.y), button: m.button, buttons: m.buttons, clicks: m.clicks, dx: m.dx, dy: m.dy, mods: m.mods },
        })
        .catch(() => undefined);
    case 'browserKey':
      return manager
        .browserInput(m.proj, m.tab, { key: { kind: m.kind, key: String(m.key), code: String(m.code ?? ''), mods: m.mods } })
        .catch(() => undefined);
    case 'browserText':
      return manager.browserInput(m.proj, m.tab, { text: String(m.text ?? '') });
    case 'createProject': {
      if (m.id === undefined) return void (await manager.createProject(String(m.name ?? ''), m.root, m));
      // Cloning and GitHub take a while and fail for reasons worth reading: answer the form that asked.
      try {
        const made = await manager.createProject(String(m.name ?? ''), m.root, m);
        return send(ws, { type: 'projectMade', id: Number(m.id), ok: true, ...made });
      } catch (err) {
        return send(ws, { type: 'projectMade', id: Number(m.id), ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    case 'renameProject':
      return manager.renameProject(m.proj, String(m.name ?? ''));
    case 'moveProject':
      try {
        return send(ws, { type: 'projectMoved', id: Number(m.id), ok: true, ...(await manager.moveProject(m.proj, String(m.root ?? ''), m.rename === true)) });
      } catch (err) {
        return send(ws, { type: 'projectMoved', id: Number(m.id), ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    case 'deleteProject':
      return manager.deleteProject(m.proj);
    case 'archiveProject':
      return m.on ? manager.archiveProject(m.proj) : manager.restoreProject(m.proj);
    case 'createTab':
      await manager.createTab(m.proj, m.title, m.kind, m.cwd === undefined ? undefined : String(m.cwd), m.agent === undefined ? undefined : String(m.agent));
      return;
    case 'orderTabs':
      return manager.orderTabs(m.proj, m.order);
    case 'worktrees':
      return send(ws, await manager.worktrees(m.proj));
    case 'worktreeAdd':
      return send(ws, await manager.worktreeAdd(m.proj, String(m.name ?? '')));
    case 'worktreeRemove':
      return send(ws, await manager.worktreeRemove(m.proj, String(m.path ?? ''), !!m.force));
    case 'claudeTaskStop':
      return manager.claudeTaskStop(m.proj, m.tab, String(m.id));
    case 'claudeTaskBackground':
      return manager.claudeTaskBackground(m.proj, m.tab, String(m.id));
    case 'claudeTaskPause':
      return manager.claudeTaskPause(m.proj, m.tab, String(m.id), true);
    case 'claudeTaskResume':
      return manager.claudeTaskPause(m.proj, m.tab, String(m.id), false);
    case 'claudeTaskRemove':
      return manager.claudeTaskRemove(m.proj, m.tab, String(m.id));
    case 'renameTab':
      return manager.renameTab(m.proj, m.tab, String(m.title ?? ''));
    case 'closeTab':
      return manager.closeTab(m.proj, m.tab);
    case 'openTab':
      return send(ws, manager.history(m.proj, m.tab, m.before, m.limit));
    case 'run':
      return manager.run(m.proj, m.tab, String(m.text ?? ''), viewer, m.screen && { width: Number(m.screen.width), height: Number(m.screen.height) });
    case 'complete':
      return send(ws, { type: 'completed', proj: m.proj, tab: m.tab, id: Number(m.id), ...manager.complete(m.proj, m.tab, String(m.text ?? '').slice(0, 20_000), Number(m.pos)) });
    case 'input':
      return manager.input(m.proj, m.tab, String(m.data ?? ''));
    case 'keys':
      return manager.keys(m.proj, m.tab);
    case 'interrupt':
      return manager.interrupt(m.proj, m.tab);
    case 'resize':
      return manager.resize(m.proj, m.tab, Number(m.cols), Number(m.rows));
    case 'cutResume':
      return manager.resumeCut(m.tabs, m.dismiss === true);
    case 'claudeSend':
      return manager.claudeSend(m.proj, m.tab, String(m.text ?? ''), m.images ?? [], m.wait === true);
    case 'claudeUnqueue':
      return manager.claudeUnqueue(m.proj, m.tab, Number(m.id));
    case 'claudeAnswer':
      return manager.claudeAnswer(m.proj, m.tab, String(m.id), m.answers);
    case 'claudeImage':
      return send(ws, manager.claudeImage(m.proj, m.tab, Number(m.seq), Number(m.n)));
    case 'claudeInterrupt':
      return manager.claudeInterrupt(m.proj, m.tab);
    case 'claudePermission':
      return manager.claudePermission(m.proj, m.tab, String(m.id), m.decision);
    case 'claudeModel':
      return manager.claudeModel(m.proj, m.tab, m.model === null ? null : String(m.model));
    case 'claudeSignin':
      return manager.claudeSignin(m.proj, m.tab, m.act);
    case 'claudeMode':
      return manager.claudeMode(m.proj, m.tab, m.mode);
    case 'fsList':
      return send(ws, await manager.fsList(m.proj, m.tab, m.path === undefined ? undefined : String(m.path)));
    case 'fsReveal':
      for (const out of await manager.fsReveal(m.proj, String(m.path ?? ''), m.base, m.from, m.command)) send(ws, out);
      return;
    case 'fsWrite':
      return send(
        ws,
        await manager.fsWrite(m.proj, m.tab, String(m.path), String(m.text ?? ''), m.mtime === undefined ? undefined : Number(m.mtime)),
      );
    case 'fsOp':
      for (const out of await manager.fsOp(m.proj, m.tab, m.op, String(m.path), m.name === undefined ? undefined : String(m.name))) send(ws, out);
      return;
    case 'dirList': {
      const want = m.path === undefined ? homedir() : String(m.path);
      try {
        const list = await listDir(want);
        const folders = list.entries.filter((e) => e.dir).map((e) => ({ name: e.name, path: e.path }));
        return send(ws, { type: 'dirListed', id: Number(m.id), path: list.path, parent: list.parent, folders, truncated: list.truncated });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return send(ws, { type: 'dirListed', id: Number(m.id), path: want, parent: null, folders: [], truncated: false, error });
      }
    }
    case 'setPassword': {
      try {
        await auth.changePassword(m.current, m.password === null ? null : String(m.password));
      } catch (err) {
        return send(ws, { type: 'passwordSet', ok: false, error: err instanceof Error ? err.message : String(err), hasPassword: auth.hasPassword });
      }
      send(ws, { type: 'passwordSet', ok: true, token: auth.token, hasPassword: auth.hasPassword });
      // The access token changed with it: every other browser has to sign in again.
      for (const other of clients) if (other !== ws) other.close(4401, 'sign in again');
      // Networks are served only while a password is set.
      void lan?.refresh();
      return;
    }
    case 'updateCheck':
      return send(ws, { type: 'update', state: await updater.check(!!m.fresh) });
    case 'updateRun': {
      const run = async () => {
        updater.wait(false);
        // Until this server is gone, or the update has failed, no agent starts a new turn.
        manager.hold();
        try {
          await updater.start(!!m.restartOnly, !!m.build);
        } catch (err) {
          manager.release();
          broadcast({ type: 'update', state: updater.state(), problem: err instanceof Error ? err.message : String(err) });
        }
      };
      if (m.cancel) {
        manager.release();
        return updater.wait(false);
      }
      if (m.whenIdle && manager.agentsBusy()) {
        updater.wait(true);
        return manager.hold(() => void run());
      }
      return run();
    }
    case 'lanSet': {
      if (!lan || !ownClients.has(ws)) throw new Error('Which networks are allowed can be changed only on the computer running lightshell.');
      if (m.allow === true && !auth.hasPassword) throw new Error('Set a password first: other computers sign in with it.');
      return lan.decide(String(m.id), m.allow === null ? null : !!m.allow);
    }
    case 'gitStatus':
      return send(ws, await manager.gitStatus(m.proj, m.tab, !!m.quiet));
    case 'gitBranches':
      return send(ws, await manager.gitBranches(m.proj, m.tab, Number(m.id)));
    case 'gitLog':
      return send(ws, await manager.gitLog(m.proj, m.tab, Number(m.id), m.skip === undefined ? undefined : Number(m.skip), m.path === undefined ? undefined : String(m.path)));
    case 'gitOverview':
      return send(ws, await manager.gitOverview(m.proj, Number(m.id)));
    case 'gitBranchWork':
      return send(ws, await manager.gitBranchWork(m.proj, Number(m.id), String(m.branch ?? '')));
    case 'changesDir':
      return manager.changesDir(m.proj, m.tab, String(m.path ?? ''));
    case 'gitShow':
      return send(ws, await manager.gitShow(m.proj, m.tab, Number(m.id), m));
    case 'gitRange':
      return send(ws, await manager.gitRange(m.proj, m.tab, Number(m.id), String(m.from ?? ''), String(m.to ?? '')));
    case 'gitFiles':
      return send(ws, await manager.gitFiles(m.proj, Number(m.id)));
    case 'browserShot':
      return send(ws, await manager.browserShot(m.proj, m.tab, Number(m.id)));
    case 'gitMessage':
      return send(ws, await manager.gitMessage(m.proj, m.tab, Number(m.id), Array.isArray(m.paths) ? m.paths.map(String) : undefined, typeof m.unless === 'string' ? m.unless : undefined));
    case 'gitOp':
      send(ws, await manager.gitOp(m.proj, m.tab, Number(m.id), m.ask ?? ({} as never)));
      return send(ws, await manager.gitStatus(m.proj, m.tab).catch(() => ({ type: 'gitStatus', proj: m.proj, tab: m.tab, files: [], error: 'This tab is gone.' })));
    case 'work':
      return send(ws, await manager.work(String(m.proj), Number(m.id), m.ask));
    case 'xcite':
      return send(ws, await manager.xcite(String(m.proj), Number(m.id), m.ask ?? ({} as never)));
    case 'backend':
      return send(ws, await manager.backend(String(m.proj), Number(m.id), m.dir === undefined ? undefined : String(m.dir), m.ask ?? ({} as never)));
    case 'gh':
      return send(ws, await manager.gh(m.proj, m.tab, Number(m.id), m.ask ?? ({} as never)));
    case 'gitDiff':
      return send(ws, await manager.gitDiff(m.proj, m.tab, String(m.path)));
    case 'fsOpen':
      return send(ws, await manager.fsOpen(m.proj, m.tab, m.path === null ? null : String(m.path)));
    default:
      throw new Error('unknown message type');
  }
}

wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
  // A proxy on this computer would make everyone look local; what it forwards does not count.
  const own = isLoopback(req.socket.remoteAddress) && !req.headers['x-forwarded-for'] && !req.headers.forwarded;
  let authed = false;
  let checking = false;
  const viewer: Viewer = { send: (msg) => send(ws, msg), backlog: () => ws.bufferedAmount };
  const deadline = setTimeout(() => {
    if (!authed) ws.close(4401, 'auth timeout');
  }, 10_000);

  ws.on('message', (raw) => {
    let m: ClientMsg;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: 'error', message: 'malformed message' });
    }
    if (!authed) {
      if (checking) return;
      checking = true;
      void auth
        .check(m.type === 'auth' ? m : {})
        .catch((): { ok: false; message: string } => ({ ok: false, message: 'Sign-in failed on the server.' }))
        .then((result) => {
          checking = false;
          if (!result.ok) {
            send(ws, { type: 'authFailed', message: result.message });
            ws.close(4401, 'not signed in');
            return;
          }
          authed = true;
          clearTimeout(deadline);
          clients.add(ws);
          send(ws, {
            type: 'authOk',
            info: { platform: process.platform, home: homedir(), shell: shell.path, shellKind: shell.kind, version: VERSION, hasPassword: auth.hasPassword, agents: agentInfos(), build: buildOf(webDir, VERSION) },
            // Lets the browser stay signed in without keeping the password.
            token: result.byPassword ? auth.token : undefined,
          });
          send(ws, { type: 'projects', projects: manager.projectsView(), archived: manager.archivedView() });
          if (lan && own) {
            ownClients.add(ws);
            sendLan(ws);
          }
        });
      return;
    }
    // Asking anything about a tab is what makes its content come here from then on.
    const named = m as { proj?: unknown; tab?: unknown };
    if (typeof named.proj === 'string' && typeof named.tab === 'string') {
      let set = watching.get(ws);
      if (!set) watching.set(ws, (set = new Set()));
      set.add(`${named.proj}/${named.tab}`);
    }
    handle(ws, viewer, m).catch((err: unknown) => {
      send(ws, { type: 'error', message: err instanceof Error ? err.message : String(err) });
    });
  });

  ws.on('close', () => {
    clearTimeout(deadline);
    clients.delete(ws);
    ownClients.delete(ws);
    manager.browserLeave(viewer);
    manager.displayLeave(viewer);
  });
  ws.on('error', () => ws.close());
});

async function stop(code = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  asking?.cancel();
  for (const ws of clients) ws.close(1001, 'server stopping');
  lan?.stop();
  http.close();
  https?.close();
  await manager.shutdown();
  await store.close();
  // On Windows a normal exit can wait forever on a terminal helper that has already failed.
  // Everything is saved by now, so end the process outright there.
  if (process.platform === 'win32' && !code) process.kill(process.pid);
  process.exit(code);
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
// The terminal it was started from is closing, which at a shutdown may come before anything else.
process.on('SIGHUP', () => void stop());
// Lets a parent process (the smoke test) ask for a clean stop on any platform.
process.on('message', (m) => {
  if (m === 'stop') void stop();
});

const printCertificate = () => {
  if (!selfMade) return;
  console.log('  The HTTPS certificate was made by lightshell, so the browser warns on the first visit.');
  console.log(`  Accept it only if the browser shows this SHA-256 fingerprint (valid until ${selfMade.expires}):`);
  console.log(`    ${selfMade.fingerprint}`);
};

/** The first look at the networks, and what the terminal should know about them. */
async function startLan(lan: Lan): Promise<void> {
  await lan.refresh();
  if (flag('lan')) {
    const here = lan.view().filter((n) => n.here);
    for (const n of here) if (n.state !== 'allowed') await lan.decide(n.id, true);
    if (!here.length) {
      console.log('  --lan: this computer is not on a network lightshell can recognise (it found no default gateway).');
      console.log('  To listen on every network regardless, use --host 0.0.0.0.');
    }
  }
  const here = lan.view().filter((n) => n.here);
  for (const n of here) {
    if (n.state === 'blocked') console.log(`  network "${n.name}": blocked, so other computers cannot connect on it`);
    else if (n.state === 'allowed' && !auth.hasPassword) {
      console.log(`  network "${n.name}" is allowed, but no password is set, so other computers cannot connect. Set one with --set-password.`);
    }
  }
  if (here.some((n) => n.serving)) {
    printCertificate();
    console.log(
      tls
        ? '  Plain HTTP is answered only on this network; from elsewhere use the HTTPS address or an SSH tunnel.'
        : '  Plain HTTP is answered only on this network. From elsewhere use an SSH tunnel, or add HTTPS with --https.',
    );
  }
  console.log(`  ${CHANGE_HINT}`);
  console.log('  (or Network, at the bottom of the sidebar in the web app on this computer)');
  started = true;
  lan.watch();
  noticeNetworks();
}

http.listen(port, host, async () => {
  const everywhere = host === '0.0.0.0' || host === '::';
  console.log(`lightshell ${VERSION}`);
  console.log(`  data:  ${dataDir}`);
  console.log(`  shell: ${shell.path}`);
  console.log(`  open:  http://${everywhere ? 'localhost' : host}:${port}/#token=${auth.token}`);
  if (lan) await startLan(lan).catch((err: unknown) => console.error(`  networks: ${err instanceof Error ? err.message : String(err)}`));
  else {
    const addresses = everywhere
      ? Object.values(networkInterfaces())
          .flat()
          .filter((a) => a && !a.internal && a.family === 'IPv4')
          .map((a) => a!.address)
      : [host];
    for (const a of addresses) console.log(`  from another computer:  http://${a}:${port}/`);
    console.log(
      auth.hasPassword
        ? '  Sign in there with your password.'
        : '  No password is set, so other computers need the access token above. Set one with --set-password.',
    );
    for (const a of https ? addresses : []) console.log(`  from anywhere (HTTPS):  https://${a}:${httpsPort}/`);
    printCertificate();
    console.log(
      https
        ? '  Plain HTTP is answered only on this network; from elsewhere use the HTTPS address or an SSH tunnel.'
        : '  Plain HTTP is answered only on this network. From elsewhere use an SSH tunnel, or add HTTPS with --https.',
    );
  }
  if (https) https.listen(httpsPort, host, () => process.send?.('ready'));
  else process.send?.('ready');
});
