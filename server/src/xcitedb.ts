// XCiteDB, for projects whose owner wants it: signing in or up, making a project there, and
// setting the project's folder up to use it. Nothing here runs unless the user asks for it, and
// lightshell itself needs none of it: XCiteDB is spoken to over plain HTTP.
//
// The user's password is passed on and not kept. The session it gives is held in memory only, so
// that the next project does not ask again; it is gone when the server stops or on signing out.

import { execFile } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { XciteMade, XciteOrg, XciteState } from './protocol.js';
import { ask, boxOf, keepLive, liveOf, makeBox, shareBox, type Box, type Live } from './xcitebox.js';

export const XCITEDB_URL = (process.env.LIGHTSHELL_XCITEDB_URL?.trim() || 'https://xcitedb.net').replace(/\/+$/, '');
const AUTH = '/api/v1/platform/auth';
export const PACKAGE = '@xcitedbs/client';
const ENV_FILE = '.env.local';
/** Where projects keep their keys, the one that counts first. */
const ENV_FILES = [ENV_FILE, '.env'];
/** How often a sign-up is tried again when the server asks for another proof of work. */
const SIGN_UP_TRIES = 4;

type Json = Record<string, unknown>;
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** What XCiteDB refused: its own words, and the code it gives for the reason. */
class Refusal extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason: string,
    readonly body: Json,
  ) {
    super(message);
  }
}

async function call<T = Json>(method: string, path: string, body?: Json, headers: Record<string, string> = {}): Promise<T> {
  let res: Response;
  let said: string;
  try {
    res = await fetch(XCITEDB_URL + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
      // A password or token goes to the server it was meant for and to no other.
      redirect: 'error',
    });
    said = await res.text();
  } catch {
    throw new Error(`${XCITEDB_URL} could not be reached. Check the server's connection and try again.`);
  }
  let data: unknown;
  try {
    data = said ? JSON.parse(said) : {};
  } catch {
    data = undefined;
  }
  const obj = (data && typeof data === 'object' ? data : {}) as Json;
  if (!res.ok) throw new Refusal((text(obj.message) || `XCiteDB answered with an error (${res.status}).`).slice(0, 600), res.status, text(obj.reason), obj);
  if (data === undefined) throw new Error(`${XCITEDB_URL} gave an answer that is not XCiteDB's.`);
  return data as T;
}

// ---------- the account ----------

interface Session {
  email: string;
  access: string;
  refresh: string;
}
let session: Session | undefined;
/** A sign-in whose password was right and that waits for the code of an authenticator app. */
let halfway: { email: string; token: string } | undefined;

function begin(email: string, r: Json): void {
  if (!text(r.access_token)) throw new Error('XCiteDB did not give a session. Try again.');
  session = { email, access: text(r.access_token), refresh: text(r.refresh_token) };
  halfway = undefined;
}

/** A call as the signed-in user; a session that ran out is renewed once. */
async function mine<T = Json>(method: string, path: string, body?: Json, headers: Record<string, string> = {}): Promise<T> {
  const s = session;
  if (!s) throw new Error('Sign in to XCiteDB first.');
  const go = () => call<T>(method, path, body, { ...headers, Authorization: `Bearer ${s.access}` });
  try {
    return await go();
  } catch (err) {
    if (!(err instanceof Refusal) || err.status !== 401) throw err;
  }
  try {
    const r = await call('POST', `${AUTH}/refresh`, { refresh_token: s.refresh });
    s.access = text(r.access_token);
    s.refresh = text(r.refresh_token) || s.refresh;
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    if (session === s) session = undefined;
    throw new Error('The XCiteDB session has ended. Sign in again.');
  }
  return go();
}

async function orgs(): Promise<XciteOrg[]> {
  const list = await mine<unknown>('GET', '/api/v1/platform/orgs');
  return (Array.isArray(list) ? (list as Json[]) : []).map((o) => ({ id: text(o.org_id), name: text(o.name) || text(o.org_id) })).filter((o) => o.id);
}

/** Who is signed in, and whether the folder is set up already. */
export async function xciteState(root?: string): Promise<XciteState> {
  const state: XciteState = { server: XCITEDB_URL, connected: root ? hasKeys(root) : undefined };
  if (!session) return state;
  try {
    const list = await orgs();
    return session ? { ...state, email: session.email, orgs: list } : state;
  } catch (err) {
    // The session is over: that is the same as not being signed in.
    if (!session) return state;
    throw err;
  }
}

/** Signs in. Answers what is still needed when the password alone is not enough. */
export async function xciteSignIn(email: string, password: string): Promise<'code' | 'verify' | undefined> {
  email = email.trim();
  if (!email || !password) throw new Error('Type your email address and password.');
  halfway = undefined;
  try {
    begin(email, await call('POST', `${AUTH}/login`, { email, password }));
    return undefined;
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    if (err.reason === 'invalid_credentials') throw new Error('The email address or password is not right.');
    if (err.reason === 'email_verification_required') return 'verify';
    if (err.reason === 'mfa_required') {
      if (!Array.isArray(err.body.methods) || !err.body.methods.includes('totp'))
        throw new Error(`This account signs in with a passkey, which works only on ${XCITEDB_URL}. Add an authenticator app to the account there to sign in from here.`);
      halfway = { email, token: text(err.body.mfa_token) };
      return 'code';
    }
    if (err.reason === 'mfa_enrollment_required') throw new Error(`Your organization asks for a second factor, and this account has none yet. Set one up on ${XCITEDB_URL}, then sign in here.`);
    throw err;
  }
}

/** The second half of a sign-in: the code of the authenticator app. */
export async function xciteCode(code: string): Promise<void> {
  if (!halfway) throw new Error('Sign in again.');
  const { email, token } = halfway;
  try {
    begin(email, await call('POST', `${AUTH}/login/mfa`, { mfa_token: token, step_up: { totp: code.replace(/\s/g, '') } }));
  } catch (err) {
    if (err instanceof Refusal && /^totp_/.test(err.reason)) throw new Error('That code is not right. Type the one the app shows now.');
    throw err;
  }
}

export async function xciteSignOut(): Promise<void> {
  const s = session;
  session = halfway = undefined;
  if (s) await call('POST', `${AUTH}/logout`, { refresh_token: s.refresh }, { Authorization: `Bearer ${s.access}` }).catch(() => undefined);
}

/**
 * The proof of work asked of a sign-up: x squared t times over, modulo n. It is done in small
 * pieces, so that the server goes on serving meanwhile.
 */
async function solve(c: Json): Promise<Json | undefined> {
  if (c.required !== true) return undefined;
  const t = Number(c.t ?? 0);
  const hex = /^[0-9a-f]+$/i;
  if (c.alg !== 'rsw-v1' || !hex.test(text(c.n)) || !hex.test(text(c.x)) || !Number.isInteger(t) || t < 0 || t > 5_000_000)
    throw new Error(`XCiteDB asks for a check this lightshell does not know. Sign up on ${XCITEDB_URL}, then sign in here.`);
  const n = BigInt(`0x${text(c.n)}`);
  if (n < 3n) throw new Error('XCiteDB sent a check that cannot be solved. Try again.');
  let y = BigInt(`0x${text(c.x)}`) % n;
  for (let i = 0; i < t; i++) {
    y = (y * y) % n;
    if (i % 1000 === 999) await new Promise((r) => setImmediate(r));
  }
  // As wide as the modulus: leading zeros count.
  const width = 2 * ((n.toString(16).length + 1) >> 1);
  return { challenge_id: c.challenge_id, solution: y.toString(16).padStart(width, '0') };
}

const AGAIN = new Set(['signup_challenge_difficulty_raised', 'signup_challenge_expired', 'signup_challenge_server_restarted']);

/** Makes an account with an organization of its own, and signs in when that can be done at once. */
export async function xciteSignUp(email: string, password: string, org: string): Promise<{ need?: 'code' | 'verify' | 'approval'; note?: string }> {
  email = email.trim();
  org = org.trim();
  if (!email || !password) throw new Error('Type your email address and a password.');
  if (!org) throw new Error('Name your organization. Your own name will do.');
  const body: Json = { email, password, org_action: 'create', org_name: org };
  let proof = await solve(await call('GET', `${AUTH}/signup-challenge`));
  let made: Json;
  for (let tries = 1; ; tries++) {
    try {
      // The link in the confirmation email leads to the site the request names.
      made = await call('POST', `${AUTH}/register`, proof ? { ...body, signup_challenge: proof } : body, { Origin: XCITEDB_URL });
      break;
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      if (err.reason === 'registration_email_taken') throw new Error('There is an account with this email address already. Sign in with it.');
      const next = err.body.challenge;
      if (tries >= SIGN_UP_TRIES || !AGAIN.has(err.reason) || !next || typeof next !== 'object') throw err;
      proof = await solve(next as Json);
    }
  }
  if (made.status === 'pending_approval') return { need: 'approval' };
  if (made.status === 'pending_verification')
    return { need: 'verify', note: made.email_verification === 'send_failed' ? 'The account was made, but the confirmation email could not be sent. Ask for it again in a minute.' : undefined };
  return { need: await xciteSignIn(email, password) };
}

/** Sends the confirmation email again. The answer is the same whether or not there is such an account. */
export async function xciteResend(email: string): Promise<void> {
  await call('POST', `${AUTH}/resend-verification`, { email: email.trim() }, { Origin: XCITEDB_URL });
}

// ---------- the project's folder ----------

const read = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '');
/** Adds text at the end of a file, starting on a line of its own. */
function append(file: string, add: string, mode?: number): void {
  const had = read(file);
  appendFileSync(file, `${!had ? '' : had.endsWith('\n') ? '\n' : '\n\n'}${add}`, { mode });
}

/** Whether the folder has XCiteDB keys. They are shown only once, so they are never written over. */
export const hasKeys = (root: string): boolean => ENV_FILES.some((f) => /^\s*(export\s+)?([A-Z][A-Z0-9_]*_)?XCITEDB_\w+\s*=/m.test(read(join(root, f))));

/** Runs a program in the folder; `code` is undefined when it could not be run at all. */
export function run(cwd: string, program: string, args: string[], timeout = 20_000): Promise<{ code?: number; said: string }> {
  // With this set to production, npm would take the project's development packages away.
  const { NODE_ENV: _, ...env } = process.env;
  return new Promise((resolve) => {
    // On Windows npm is a script, which only a shell can start. Every argument used here is a fixed word.
    execFile(program, args, { cwd, timeout, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024, shell: process.platform === 'win32' && program !== 'git' }, (err, stdout, stderr) => {
      const code = err ? (err as { code?: unknown }).code : 0;
      resolve({ code: typeof code === 'number' ? code : undefined, said: `${stderr}\n${stdout}`.trim() });
    });
  });
}

/** Makes sure git leaves the keys alone, before there are any. */
async function keepOutOfGit(root: string): Promise<void> {
  const repo = (await run(root, 'git', ['rev-parse', '--is-inside-work-tree'])).code === 0;
  if (repo && (await run(root, 'git', ['ls-files', '--error-unmatch', ENV_FILE])).code === 0)
    throw new Error(`${ENV_FILE} is in this project's git repository, so keys written to it would be committed. Take it out first: git rm --cached ${ENV_FILE}`);
  const file = join(root, '.gitignore');
  const ignored = async (name: string) =>
    repo ? (await run(root, 'git', ['check-ignore', '-q', name])).code === 0 : read(file).split(/\r?\n/).some((l) => l.trim().replace(/^\//, '').replace(/\/$/, '') === name);
  const add: string[] = [];
  if (!(await ignored(ENV_FILE))) add.push(ENV_FILE);
  if (!existsSync(join(root, 'node_modules')) && !(await ignored('node_modules'))) add.push('node_modules');
  if (add.length) append(file, `${add.join('\n')}\n`);
  if (!(await ignored(ENV_FILE))) throw new Error(`git would still take ${ENV_FILE} in: see the project's .gitignore. No keys were made.`);
}

/** A value for an env file, quoted when it has to be. */
const quoted = (v: string): string => (/^[\w.:/@+-]*$/.test(v) ? v : !v.includes("'") ? `'${v}'` : JSON.stringify(v));

interface Keys {
  /** Works only inside a test session. */
  dev: string;
  /** Can change live data: it goes to lightshell's own folder, not to the project's. */
  deploy: string;
  /** The live project's, for the published app. */
  browser: string;
}
/** An XCiteDB project made for a folder whose setting up failed after that: the next try goes on with it. */
interface Begun {
  /** The account it was made with. */
  by: string;
  org: string;
  id: string;
  name: string;
  admin?: { email: string; password: string };
  keys: Partial<Keys>;
}
const begun = new Map<string, Begun>();
const underWay = new Set<string>();

/** The app's keys: the sandbox's when there is one, and otherwise those that can do no harm. */
function envText(b: Begun, box: Box | undefined): string {
  const { dev, browser } = b.keys as Keys;
  return [
    `# XCiteDB: the project "${b.name.replace(/\s+/g, ' ')}" (${b.id}). Keep this file out of git.`,
    `XCITEDB_URL=${XCITEDB_URL}`,
    `XCITEDB_PROJECT_ID=${b.id}`,
    ...(box ? [BOX_LINE(box), `XCITEDB_API_KEY=${box.secret}`] : []),
    '# For automated tests. It works only inside a test session, so it cannot change live data.',
    `XCITEDB_TEST_KEY=${dev}`,
    `# For the browser. It may be public.${box ? ' This one is the sandbox\'s; the published app gets the live one.' : ''}`,
    `VITE_XCITEDB_URL=${XCITEDB_URL}`,
    `VITE_XCITEDB_PUBLIC_KEY=${box?.browser ?? browser}`,
    ...(b.admin
      ? ["# The first user of your live app, an admin of it. XCiteDB shows this password only once.", `XCITEDB_ADMIN_EMAIL=${quoted(b.admin.email)}`, `XCITEDB_ADMIN_PASSWORD=${quoted(b.admin.password)}`]
      : []),
    '',
  ].join('\n');
}

const BOX_LINE = (box: Box) => `# The sandbox ${box.name}, a separate copy of the backend for this folder. It has full access there, and none to live data.`;

// ---------- the keys of a checkout ----------

/** The settings of an env file. */
export function envOf(file: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of read(file).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(l);
    if (m) out.set(m[1], /^(['"]).*\1$/.test(m[2]) ? m[2].slice(1, -1) : m[2].replace(/\s+#.*$/, ''));
  }
  return out;
}

/** The XCiteDB project a folder belongs to, as its keys file says. */
export function xciteProject(dir: string): string | undefined {
  return envOf(join(dir, ENV_FILE)).get('XCITEDB_PROJECT_ID') || undefined;
}

const xciteVars = (dir: string) => [...new Map(ENV_FILES.toReversed().flatMap((f) => [...envOf(join(dir, f))]))].filter(([k]) => /XCITEDB/i.test(k));
/** The XCiteDB server that a project's own files name. */
export function serverInFiles(dir: string): string {
  const url = xciteVars(dir).find(([k, v]) => /URL$/i.test(k) && /^https?:\/\/[^/]+/.test(v))?.[1] ?? XCITEDB_URL;
  return url.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
}

/**
 * How a project that was connected by hand reaches live data. Everybody names these variables in
 * their own way, so a key is known by how it begins. It is read where it is, each time it is needed.
 */
function liveInFiles(dir: string): Live | undefined {
  const about = xciteVars(dir);
  const deploy = about.find(([, v]) => /^sk_live_/.test(v))?.[1];
  if (!deploy) return undefined;
  return { url: serverInFiles(dir), deploy, browser: about.find(([, v]) => /^pk_live_/.test(v))?.[1], own: true };
}
/** What a project without an id in its files is kept under. */
const handle = (root: string): string => xciteProject(root) ?? `folder:${resolve(root)}`;
/** What reaches live data for this project: the key kept here, or the one in the project's own files. */
export function liveFor(root: string, dir: string): Live | undefined {
  const had = liveOf(xciteProject(dir) ?? xciteProject(root)) ?? liveOf(handle(root));
  if (had && !had.own) return had;
  // Its owner may have put another key there since.
  return liveInFiles(root) ?? liveInFiles(dir) ?? had;
}
/** Keeps a live key that the user gives for a project which has none in its files. */
export async function giveLiveKey(root: string, key: string, url: string): Promise<void> {
  key = key.trim();
  url = (url.trim() || XCITEDB_URL).replace(/\/+$/, '');
  if (!/^sk_live_[\w.-]+$/.test(key)) throw new Error('That is not a live secret key. Those begin with sk_live_.');
  if (!/^https?:\/\/[^/]+$/.test(url)) throw new Error('That is not the address of an XCiteDB server.');
  await ask({ url, key }, 'GET', '/admin/migrate/status');
  keepLive(handle(root), { url, deploy: key, own: true });
}

/** The name of a variable that holds the public key. Every framework wants another beginning. */
const PUBLIC_VAR = /^[A-Z][A-Z0-9_]*XCITEDB_PUBLIC_KEY$/;
/** The variables of the app that the published one needs too, with the live values. */
export function siteEnv(dir: string): Record<string, string> {
  const live = liveOf(xciteProject(dir));
  if (!live?.browser) return {};
  const out: Record<string, string> = {};
  for (const k of envOf(join(dir, ENV_FILE)).keys()) {
    if (PUBLIC_VAR.test(k)) out[k] = live.browser;
    else if (/^[A-Z][A-Z0-9]*(_PUBLIC)?_XCITEDB_URL$/.test(k)) out[k] = live.url;
  }
  return out;
}
/** Values in the keys file that must never be in what a browser gets. */
export const secretsOf = (dir: string): string[] => [...envOf(join(dir, ENV_FILE))].filter(([k, v]) => v.length >= 12 && /KEY|PASSWORD|SECRET|TOKEN/.test(k) && !PUBLIC_VAR.test(k) && !/PUBLIC|PUBLISHABLE/.test(k)).map(([, v]) => v);

/** Puts a sandbox's keys in place of the ones in a keys file's text, and leaves out the one for live data. */
function withBox(had: string, box: Box): string {
  const out: string[] = [];
  let put = false;
  for (const l of had.split('\n')) {
    const name = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/.exec(l)?.[1];
    if (name === 'XCITEDB_DEPLOY_KEY') {
      if (/^# For deploying\./.test(out.at(-1) ?? '')) out.pop();
      continue;
    }
    if (name === 'XCITEDB_API_KEY') {
      if (/^# The sandbox /.test(out.at(-1) ?? '')) out.pop();
      out.push(BOX_LINE(box), `XCITEDB_API_KEY=${box.secret}`);
      put = true;
      continue;
    }
    out.push(name && PUBLIC_VAR.test(name) ? `${name}=${box.browser}` : l);
  }
  const text = out.join('\n').replace(/\n*$/, '\n');
  return put ? text : `${text}${BOX_LINE(box)}\nXCITEDB_API_KEY=${box.secret}\n`;
}

/** Keeps a new file of a worktree out of git without changing any file of the project. */
export async function excludeQuietly(dir: string): Promise<boolean> {
  const ignored = async () => (await run(dir, 'git', ['check-ignore', '-q', ENV_FILE])).code === 0;
  if (await ignored()) return true;
  const where = (await run(dir, 'git', ['rev-parse', '--git-path', 'info/exclude'])).said.trim();
  if (!where) return false;
  try {
    append(resolve(dir, where), `${ENV_FILE}\n`);
  } catch {
    return false;
  }
  return ignored();
}

/**
 * Gives a checkout a sandbox of its own and puts the sandbox's keys in its keys file. The project's
 * main folder is `root`: another checkout takes its settings from there. Keys for live data that are
 * still in the file move to lightshell. Answers what the user should know, if anything.
 */
export async function giveBox(root: string, dir: string): Promise<string | undefined> {
  root = resolve(root);
  dir = resolve(dir);
  if (underWay.has(dir)) throw new Error('This is being done already.');
  underWay.add(dir);
  try {
    const home = join(root, ENV_FILE);
    const file = join(dir, ENV_FILE);
    const env = envOf(home);
    const mine = liveFor(root, dir);
    // The project's owner set it up by hand: their files are left as they are.
    const hand = !env.has('XCITEDB_DEPLOY_KEY') && !!mine?.own;
    if (hand) keepLive(handle(root), mine);
    const project = hand ? handle(root) : env.get('XCITEDB_PROJECT_ID');
    if (!project) throw new Error(`${ENV_FILE} does not say which XCiteDB project this is (XCITEDB_PROJECT_ID).`);
    if (!liveOf(project)) {
      const deploy = env.get('XCITEDB_DEPLOY_KEY');
      if (!deploy) throw new Error(`lightshell needs a live secret key of this project once, to make sandboxes with. Make one on ${env.get('XCITEDB_URL') || XCITEDB_URL}, put it in ${ENV_FILE} as XCITEDB_DEPLOY_KEY and try again: it is then moved to lightshell's own folder.`);
      const url = (env.get('XCITEDB_URL') || XCITEDB_URL).replace(/\/+$/, '');
      if (!/^https?:\/\/[^/]+/.test(url)) throw new Error(`XCITEDB_URL in ${ENV_FILE} is not a web address.`);
      keepLive(project, { url, deploy, browser: [...env].find(([k]) => PUBLIC_VAR.test(k))?.[1] });
    }
    let note: string | undefined;
    let box: Box | undefined = boxOf(dir);
    if (!box) {
      box = await makeBox(project, dir);
      if (!box) {
        box = dir === root ? undefined : shareBox(dir, root);
        if (!box) throw new Error('XCiteDB has no room for another sandbox in this project. Delete one there and try again.');
        note = "XCiteDB has no room for another sandbox in this project, so this checkout uses the main one's: what is tried here is seen there too.";
      }
    }
    if (hand) return [note, `Your app still uses the keys in its own files. The sandbox ${box.name} is for deploying to and trying functions in.`].filter(Boolean).join(' ');
    if (dir !== root && !(await excludeQuietly(dir))) throw new Error(`git would take ${ENV_FILE} in, so no keys were written to it.`);
    writeFileSync(file, withBox(read(existsSync(file) ? file : home), box), { mode: 0o600 });
    chmodSync(file, 0o600);
    // The main folder's file may still have the key for live data, when a worktree came first.
    const main = boxOf(root);
    if (dir !== root && main && env.has('XCITEDB_DEPLOY_KEY')) writeFileSync(home, withBox(read(home), main));
    if (dir === root) retell(root, project);
    return note;
  } finally {
    underWay.delete(dir);
  }
}

const MARK = '<!-- xcitedb -->';
const MARK_END = '<!-- /xcitedb -->';

/** What the project's coding agent is told, in the file it reads at the start of every conversation. */
function agentText(id: string, js: boolean): string {
  return `${MARK}
## Backend: XCiteDB

This project uses XCiteDB (${XCITEDB_URL}, project \`${id}\`) for stored data, user
sign-in, permissions and server-side functions. Use it for these instead of
adding another database or a backend service, unless the user asks otherwise.

- **Read the guide first**, before writing code that uses it:
  ${js ? `\`node_modules/${PACKAGE}/llms.txt\` (also at ${XCITEDB_URL}/llms.txt).\n  The client is \`${PACKAGE}\`.` : `${XCITEDB_URL}/llms.txt. The clients are \`${PACKAGE}\`\n  on npm and \`xcitedb\` on PyPI.`}
- **You work in a sandbox**, a separate copy of the backend that belongs to this
  checkout. Nothing done with these keys reaches live data. Live data changes
  only when the user presses Publish in lightshell; never ask for a live key.
- **Keys are in \`${ENV_FILE}\`**, which git ignores. Read them from the
  environment. Never print them, commit them or write them into code.
  - \`XCITEDB_API_KEY\`: full access to the sandbox. For scripts and the command
    line, never for a browser. (If it is not there, there is no sandbox yet:
    ask the user to make one in lightshell's Backend tab.)
  - \`VITE_XCITEDB_PUBLIC_KEY\`: the only key that may reach a browser. If the
    project does not use Vite, rename it and \`VITE_XCITEDB_URL\` to what its
    framework exposes, and keep the ends of the names as they are.
  - \`XCITEDB_TEST_KEY\`: for automated tests. It works only inside a test session
    (\`createTestSession\`).
- **Access rules are off in a sandbox** unless a request says
  \`X-Test-Auth: required\` (\`testAuth: 'required'\` in the client). lightshell's
  browser adds that by itself; in a script that tries a rule, set it.
- **Policies, functions, triggers and settings** belong in the bundle under
  \`./xcitedb\`, not in the web console. Bring them into the sandbox with the
  \`backend\` tools if you have them, or \`npx xcitedb bundle ensure\` (with \`XCITEDB_URL\` and
  \`XCITEDB_API_KEY\` in the environment).
- **The \`backend\` tools**, when you have them, show what is deployed and what
  differs from the files (\`status\`, \`diff\`), the sandbox's data, what functions
  logged, why a call was refused, and who can do what. Look at \`status\` before
  and after bringing files in, and check who can do what after changing a policy.
- **Tests of functions** are calls kept in \`xcitedb/calls/<function>.json\`, each
  with what should come of it. The \`run_tests\` tool runs them, and lightshell
  does before it publishes. Add one for what you add or repair.
${MARK_END}
`;
}

/** Tells the agents: Claude reads CLAUDE.md, others AGENTS.md. Answers the files that were written. */
function tellAgents(root: string, id: string, js: boolean): string[] {
  const claude = join(root, 'CLAUDE.md');
  const others = join(root, 'AGENTS.md');
  // A CLAUDE.md that takes AGENTS.md in needs no copy of its own.
  const shared = existsSync(others) && /^\s*@(\.\/)?AGENTS\.md\s*$/m.test(read(claude));
  const files = shared ? [others] : existsSync(others) ? [claude, others] : [claude];
  return files.filter((f) => !read(f).includes(MARK)).map((f) => (append(f, agentText(id, js)), basename(f)));
}

/** Brings what the agents were told before there were sandboxes up to date, where it is still as it was written. */
function retell(root: string, id: string): void {
  for (const f of ['CLAUDE.md', 'AGENTS.md'].map((n) => join(root, n))) {
    const had = read(f);
    const from = had.indexOf(MARK);
    if (from < 0 || had.includes(MARK_END)) continue;
    const last = 'not in the web console.\n';
    const end = had.indexOf(last, from);
    if (end >= 0) writeFileSync(f, had.slice(0, from) + agentText(id, isJs(root)) + had.slice(end + last.length));
  }
}

/** Whether the project is one for npm's packages: it is one already, or nothing says it is something else. */
function isJs(root: string): boolean {
  if (existsSync(join(root, 'package.json'))) return true;
  return !readdirSync(root).some((f) => /^(pyproject\.toml|requirements.*\.txt|setup\.py|Pipfile|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(\.kts)?|Gemfile|composer\.json|CMakeLists\.txt|Package\.swift|.*\.(sln|csproj))$/i.test(f));
}

/** Adds the client with the package manager the project uses. Answers what went wrong. */
async function addClient(root: string): Promise<string | undefined> {
  const file = join(root, 'package.json');
  if (!existsSync(file)) {
    // Without one, npm would add the package to whichever folder above has it.
    const name = basename(root).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+|-+$/g, '') || 'app';
    writeFileSync(file, `${JSON.stringify({ name, version: '0.1.0', private: true }, null, 2)}\n`);
  }
  const has = (...names: string[]) => names.some((n) => existsSync(join(root, n)));
  const [program, verb] = has('pnpm-lock.yaml') ? ['pnpm', 'add'] : has('yarn.lock') ? ['yarn', 'add'] : has('bun.lock', 'bun.lockb') ? ['bun', 'add'] : ['npm', 'install'];
  const r = await run(root, program, [verb, PACKAGE], 5 * 60_000);
  if (r.code === 0) return undefined;
  const why = r.said.split('\n').map((l) => l.trim()).filter((l) => /err/i.test(l)).slice(0, 2).join(' ').slice(0, 300);
  return `${PACKAGE} could not be installed${why ? ` (${why})` : ''}. Run “${program} ${verb} ${PACKAGE}” in a shell tab.`;
}

/**
 * Makes a project on XCiteDB for the folder, with its keys in .env.local, the client installed and
 * the coding agent told. With `newOrg` an organization is made for it first.
 */
export async function xciteConnect(root: string, name: string, org: string | undefined, newOrg: string | undefined): Promise<XciteMade> {
  name = name.trim();
  if (!name) throw new Error('Name the project.');
  if (!session) throw new Error('Sign in to XCiteDB first.');
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`not a directory on the server: ${root}`);
  if (underWay.has(root)) throw new Error('This project is being connected already.');
  underWay.add(root);
  try {
    if (hasKeys(root)) throw new Error(`${ENV_FILE} has XCiteDB keys already, and they are not written over. Remove its XCITEDB lines to connect the project anew.`);
    await keepOutOfGit(root);

    let b = begun.get(root);
    if (!b || b.by !== session.email) {
      if (!org) {
        if (!newOrg?.trim()) throw new Error('Pick an organization, or name a new one.');
        org = text((await mine('POST', '/api/v1/platform/orgs', { name: newOrg.trim() })).org_id);
      }
      const r = await mine('POST', `/api/v1/platform/orgs/${encodeURIComponent(org)}/projects`, { name });
      const id = text(r.project_id) || text(r.tenant_id);
      if (!id) throw new Error('XCiteDB did not say which project it made.');
      const admin = (r.bootstrap_admin ?? {}) as Json;
      b = { by: session!.email, org, id, name: text(r.name) || name, keys: {}, admin: text(admin.password) ? { email: text(admin.email), password: text(admin.password) } : undefined };
      begun.set(root, b);
    }
    const { id, keys } = b;
    const notes: string[] = [];
    let box: Box | undefined;
    const mint = async (label: string, key_type: 'secret' | 'public', key_env: 'live' | 'test') => {
      const key = text((await mine('POST', '/api/v1/project/keys', { name: `${name}-${label}`, key_type, key_env, expires_at: 0 }, { 'X-Project-Id': id })).api_key);
      if (!/^[\w.-]+$/.test(key)) throw new Error('XCiteDB did not give a key.');
      return key;
    };
    try {
      keys.dev ??= await mint('dev', 'secret', 'test');
      keys.deploy ??= await mint('deploy', 'secret', 'live');
      keys.browser ??= await mint('browser', 'public', 'live');
      keepLive(id, { url: XCITEDB_URL, deploy: keys.deploy, browser: keys.browser });
      try {
        box = await makeBox(id, root);
        if (!box) notes.push('XCiteDB has no room for a sandbox in this project.');
      } catch (err) {
        notes.push(`The sandbox could not be made: ${err instanceof Error ? err.message : String(err)} The Backend tab can try again; until then the app uses live data.`);
      }
      append(join(root, ENV_FILE), envText(b, box), 0o600);
    } catch (err) {
      throw new Error(`The project was made on XCiteDB, but its keys were not set up: ${err instanceof Error ? err.message : String(err)} Try again to go on from there.`);
    }
    begun.delete(root);

    // From here on the project is connected: what fails is said, and can be done by hand.
    const js = isJs(root);
    let told: string[] = [];
    try {
      told = tellAgents(root, id, js);
    } catch (err) {
      notes.push(`CLAUDE.md could not be written: ${err instanceof Error ? err.message : String(err)}`);
    }
    let client = false;
    if (js) {
      const failed = await addClient(root).catch((err: Error) => `${PACKAGE} was not installed: ${err.message}`);
      if (failed) notes.push(failed);
      client = !failed;
    }
    return { id, name: b.name, told, client, box: box?.name, warning: notes.join(' ') || undefined };
  } finally {
    underWay.delete(root);
  }
}
