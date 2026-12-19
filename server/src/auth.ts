// Who may connect: the access token the server generates, or a password the owner chose.
//
// The token is long and random, so it is only compared. The password is a human's, so it is
// stored as a salted scrypt hash and wrong guesses are slowed down and then locked out for a
// while. A password sign-in is answered with the token, which the browser keeps, so the
// password is typed once per browser.

import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Store } from './store.js';

interface StoredPassword {
  salt: string;
  hash: string;
}

export const MIN_PASSWORD = 8;
/** Wrong passwords allowed before sign-in by password pauses. */
const FREE_ATTEMPTS = 5;
const FIRST_LOCK_MS = 30_000;
const MAX_LOCK_MS = 15 * 60_000;

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, 32, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

export type AuthResult = { ok: true; byPassword: boolean } | { ok: false; message: string };

export class Auth {
  token: string;
  private password: { salt: Buffer; hash: Buffer } | undefined;
  private failures = 0;
  private lockedUntil = 0;

  private constructor(
    private store: Store,
    token: string,
  ) {
    this.token = token;
    const p = store.getMeta<StoredPassword>('password');
    if (p) this.password = { salt: Buffer.from(p.salt, 'base64'), hash: Buffer.from(p.hash, 'base64') };
  }

  static async open(store: Store): Promise<Auth> {
    let token = store.getMeta<string>('token');
    if (!token) {
      token = randomBytes(24).toString('base64url');
      await store.putMeta('token', token);
    }
    return new Auth(store, token);
  }

  get hasPassword(): boolean {
    return !!this.password;
  }

  /**
   * Sets the password, or removes it with null. Either way the access token is replaced, so
   * browsers that were signed in before have to sign in again.
   */
  async setPassword(password: string | null): Promise<void> {
    if (password === null) {
      this.password = undefined;
      await this.store.putMeta('password', null);
    } else {
      if (password.length < MIN_PASSWORD) throw new Error(`the password must have at least ${MIN_PASSWORD} characters`);
      const salt = randomBytes(16);
      const hash = await derive(password, salt);
      this.password = { salt, hash };
      await this.store.putMeta('password', { salt: salt.toString('base64'), hash: hash.toString('base64') });
    }
    this.token = randomBytes(24).toString('base64url');
    await this.store.putMeta('token', this.token);
  }

  async check(given: { token?: unknown; password?: unknown }): Promise<AuthResult> {
    if (typeof given.token === 'string' && same(Buffer.from(given.token), Buffer.from(this.token))) {
      return { ok: true, byPassword: false };
    }
    if (typeof given.password !== 'string' || !given.password) {
      return { ok: false, message: typeof given.token === 'string' ? 'That access token is not valid any more.' : 'Nothing to sign in with.' };
    }
    const typed = given.password.trim();
    // The sign-in box takes either, so a pasted token works there too.
    if (same(Buffer.from(typed), Buffer.from(this.token))) return { ok: true, byPassword: true };
    if (!this.password) {
      return { ok: false, message: 'That is not the access token, and no password is set on this server.' };
    }
    const problem = await this.wrongPassword(given.password);
    return problem ? { ok: false, message: problem } : { ok: true, byPassword: true };
  }

  /** Why `password` is not accepted as the current password, or null when it is right. Wrong guesses count towards the pause. */
  private async wrongPassword(password: string): Promise<string | null> {
    if (!this.password) return 'No password is set on this server.';
    const wait = this.lockedUntil - Date.now();
    if (wait > 0) {
      const secs = Math.ceil(wait / 1000);
      return `Too many wrong passwords. Try again in ${secs >= 90 ? `${Math.ceil(secs / 60)} minutes` : `${secs} seconds`}.`;
    }
    // Count the attempt before the slow part, so guesses sent in parallel are all counted.
    const attempt = ++this.failures;
    if (attempt >= FREE_ATTEMPTS) {
      this.lockedUntil = Date.now() + Math.min(MAX_LOCK_MS, FIRST_LOCK_MS * 2 ** (attempt - FREE_ATTEMPTS));
    }
    const hash = await derive(password, this.password.salt);
    if (same(hash, this.password.hash)) {
      this.failures = 0;
      this.lockedUntil = 0;
      return null;
    }
    await new Promise((r) => setTimeout(r, 400));
    return 'Wrong password.';
  }

  /**
   * Sets, changes or removes (null) the password on behalf of a signed-in browser. When a
   * password exists, the current one must be given; the access token does not stand in for it.
   */
  async changePassword(current: unknown, next: string | null): Promise<void> {
    if (this.password) {
      if (typeof current !== 'string' || !current) throw new Error('Type the current password.');
      const problem = await this.wrongPassword(current);
      if (problem) throw new Error(problem === 'Wrong password.' ? 'The current password is wrong.' : problem);
    } else if (next === null) return;
    if (next !== null && next.length > 1000) throw new Error('That password is too long.');
    try {
      await this.setPassword(next);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      throw new Error(text[0].toUpperCase() + text.slice(1) + '.');
    }
  }
}

/** Asks for a line on the terminal without showing what is typed. */
function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let asked = false;
    // readline echoes through this; after the question is printed, print nothing.
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s) => {
      if (!asked) process.stdout.write(s);
    };
    // readline swallows Ctrl+C while it reads; hand it back to the process.
    rl.on('SIGINT', () => {
      rl.close();
      process.stdout.write('\n');
      process.kill(process.pid, 'SIGINT');
    });
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
    asked = true;
  });
}

/**
 * The new password for `--set-password`: from LIGHTSHELL_PASSWORD when set (for scripts),
 * otherwise asked for twice on the terminal.
 */
export async function readNewPassword(): Promise<string> {
  const fromEnv = process.env.LIGHTSHELL_PASSWORD;
  if (fromEnv !== undefined) return fromEnv;
  if (!process.stdin.isTTY) {
    throw new Error('run this in a terminal, or put the password in the LIGHTSHELL_PASSWORD environment variable');
  }
  const first = await askHidden(`New password (at least ${MIN_PASSWORD} characters): `);
  const second = await askHidden('Type it again: ');
  if (first !== second) throw new Error('the two passwords are not the same');
  return first;
}
