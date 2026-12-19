// lightshell server: serves the web client and speaks the WebSocket protocol.
//
//   node dist/index.js [--port 7433] [--host 127.0.0.1 | --lan] [--data <dir>]
//                      [--cert <file> --key <file> [--https-port 7443]] [--trust <networks>]
//   node dist/index.js --set-password | --clear-password      (then exits)
//
// The server binds to localhost unless told otherwise (--lan listens on every
// network interface), and every WebSocket must present the access token or the
// owner's password before it can do anything. Plain HTTP is answered only for
// this computer and the networks it is directly on; from anywhere else the
// connection has to arrive over HTTPS (or through an SSH tunnel, which arrives
// as this computer).

import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { Auth, readNewPassword } from './auth.js';
import { BrowserHost } from './browser.js';
import { listDir, receiveUpload, serveFile } from './files.js';
import { Manager, type Viewer } from './manager.js';
import { isNearby, parseTrusted } from './net.js';
import type { ClientMsg, ServerMsg } from './protocol.js';
import { selfSigned } from './selfsign.js';
import { detectShell } from './shell.js';
import { LmdbStore } from './store.js';

const VERSION = '0.1.0';

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const port = Number(arg('port', process.env.LIGHTSHELL_PORT ?? '7433'));
const flag = (name: string) => process.argv.includes(`--${name}`);
const host = flag('lan') ? '0.0.0.0' : arg('host', process.env.LIGHTSHELL_HOST ?? '127.0.0.1');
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
  else if (wantHttps && !flag('set-password') && !flag('clear-password')) {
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

const clients = new Set<WebSocket>();
const send = (ws: WebSocket, msg: ServerMsg) => {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
};
const broadcast = (msg: ServerMsg) => {
  const text = JSON.stringify(msg);
  for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(text);
};

const shell = detectShell();
const manager = new Manager(store, shell, broadcast, new BrowserHost(join(dataDir, 'browser-profile')));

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

async function handle(ws: WebSocket, viewer: Viewer, m: ClientMsg): Promise<void> {
  switch (m.type) {
    case 'browserOpen':
      return manager.browserOpen(viewer, m.proj, m.tab, Number(m.width), Number(m.height), m.scale === undefined ? undefined : Number(m.scale));
    case 'browserLeave':
      return manager.browserLeave(viewer, m.proj, m.tab);
    case 'browserNav':
      return manager.browserNav(m.proj, m.tab, m.url === undefined ? undefined : String(m.url), m.action);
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
    case 'createProject':
      return manager.createProject(String(m.name ?? ''), m.root);
    case 'renameProject':
      return manager.renameProject(m.proj, String(m.name ?? ''));
    case 'deleteProject':
      return manager.deleteProject(m.proj);
    case 'createTab':
      await manager.createTab(m.proj, m.title, m.kind, m.cwd === undefined ? undefined : String(m.cwd));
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
      return manager.run(m.proj, m.tab, String(m.text ?? ''));
    case 'complete':
      return send(ws, { type: 'completed', proj: m.proj, tab: m.tab, id: Number(m.id), ...manager.complete(m.proj, m.tab, String(m.text ?? '').slice(0, 20_000), Number(m.pos)) });
    case 'input':
      return manager.input(m.proj, m.tab, String(m.data ?? ''));
    case 'interrupt':
      return manager.interrupt(m.proj, m.tab);
    case 'resize':
      return manager.resize(m.proj, m.tab, Number(m.cols), Number(m.rows));
    case 'claudeSend':
      return manager.claudeSend(m.proj, m.tab, String(m.text ?? ''), m.images ?? []);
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
      return;
    }
    case 'gitStatus':
      return send(ws, await manager.gitStatus(m.proj, m.tab));
    case 'gitDiff':
      return send(ws, await manager.gitDiff(m.proj, m.tab, String(m.path)));
    case 'fsOpen':
      return send(ws, await manager.fsOpen(m.proj, m.tab, m.path === null ? null : String(m.path)));
    default:
      throw new Error('unknown message type');
  }
}

wss.on('connection', (ws) => {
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
            info: { platform: process.platform, home: homedir(), shell: shell.path, version: VERSION, hasPassword: auth.hasPassword },
            // Lets the browser stay signed in without keeping the password.
            token: result.byPassword ? auth.token : undefined,
          });
          send(ws, { type: 'projects', projects: manager.projectsView() });
        });
      return;
    }
    handle(ws, viewer, m).catch((err: unknown) => {
      send(ws, { type: 'error', message: err instanceof Error ? err.message : String(err) });
    });
  });

  ws.on('close', () => {
    clearTimeout(deadline);
    clients.delete(ws);
    manager.browserLeave(viewer);
  });
  ws.on('error', () => ws.close());
});

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  for (const ws of clients) ws.close(1001, 'server stopping');
  http.close();
  https?.close();
  await manager.shutdown();
  await store.close();
  // On Windows a normal exit can wait forever on a terminal helper that has already failed.
  // Everything is saved by now, so end the process outright there.
  if (process.platform === 'win32') process.kill(process.pid);
  process.exit(0);
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
// Lets a parent process (the smoke test) ask for a clean stop on any platform.
process.on('message', (m) => {
  if (m === 'stop') void stop();
});

http.listen(port, host, () => {
  const everywhere = host === '0.0.0.0' || host === '::';
  const local = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  console.log(`lightshell ${VERSION}`);
  console.log(`  data:  ${dataDir}`);
  console.log(`  shell: ${shell.path}`);
  console.log(`  open:  http://${everywhere ? 'localhost' : host}:${port}/#token=${auth.token}`);
  if (!local) {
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
    if (selfMade) {
      console.log('  The HTTPS certificate was made by lightshell, so the browser warns on the first visit.');
      console.log(`  Accept it only if the browser shows this SHA-256 fingerprint (valid until ${selfMade.expires}):`);
      console.log(`    ${selfMade.fingerprint}`);
    }
    console.log(
      https
        ? '  Plain HTTP is answered only on this network; from elsewhere use the HTTPS address or an SSH tunnel.'
        : '  Plain HTTP is answered only on this network. From elsewhere use an SSH tunnel, or add HTTPS with --https.',
    );
  }
  if (https) https.listen(httpsPort, host, () => process.send?.('ready'));
  else process.send?.('ready');
});
