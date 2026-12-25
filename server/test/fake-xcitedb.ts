// Stands in for an XCiteDB server in the smoke test: accounts, organizations, projects and keys,
// refusing what the real one refuses, with its reasons.
//
// It can also be run by itself, to try the connect box without making anything real:
//
//   npx tsx server/test/fake-xcitedb.ts 7999
//   LIGHTSHELL_XCITEDB_URL=http://127.0.0.1:7999 npm start

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';

type Json = Record<string, unknown>;
const N = 0xc3a5c85c97cb3127b492b66fbe98f273n * 0x9ae16a3b2f90404f9ae16a3b2f904051n;
const X = 0x1234567890abcdefn;

export class FakeXcite {
  users = new Map<string, { password: string; verified: boolean; totp?: boolean; org?: string }>();
  orgs: { org_id: string; name: string; owner: string }[] = [];
  projects: { project_id: string; org_id: string; name: string }[] = [];
  keys: { project: string; type: string; env: string }[] = [];
  /** Refuses this many key requests, as a server in trouble would. */
  failKeys = 0;
  /** Forgets the access tokens, as if their time were up. */
  expire = () => this.tokens.clear();
  resent = 0;
  url = '';
  private tokens = new Map<string, string>();
  private n = 0;
  private t = 1500;
  private server!: Server;

  async start(port = 0): Promise<this> {
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        const [status, body] = this.answer(req.method ?? '', req.url ?? '', raw ? (JSON.parse(raw) as Json) : {}, req.headers as Record<string, string>);
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      });
    });
    await new Promise<void>((r) => this.server.listen(port, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  stop(): void {
    this.server.close();
  }

  private session(email: string): [number, Json] {
    const access = `a${++this.n}`;
    this.tokens.set(access, email);
    return [200, { access_token: access, refresh_token: `r:${email}`, expires_in: 900 }];
  }
  private puzzle = () => ({ alg: 'rsw-v1', required: true, challenge_id: `c${this.t}`, n: N.toString(16), x: X.toString(16), t: this.t });

  private answer(method: string, url: string, b: Json, h: Record<string, string>): [number, unknown] {
    const no = (status: number, reason: string, more: Json = {}): [number, Json] => [status, { error: 'Error', message: `refused: ${reason}`, reason, ...more }];
    const email = String(b.email ?? '');
    const at = `${method} ${url.replace('/api/v1/', '')}`;
    switch (at) {
      case 'GET platform/auth/signup-challenge':
        return [200, this.puzzle()];
      case 'POST platform/auth/register': {
        const s = b.signup_challenge as Json | undefined;
        if (!s) return no(400, 'signup_challenge_required');
        let y = X;
        const t = Number(String(s.challenge_id).slice(1));
        for (let i = 0; i < t; i++) y = (y * y) % N;
        if (s.solution !== y.toString(16).padStart(N.toString(16).length, '0')) return no(400, 'signup_challenge_invalid');
        // It gets harder once, as it does when many sign up.
        if (t === 1500) {
          this.t = 2500;
          return no(400, 'signup_challenge_difficulty_raised', { challenge: this.puzzle() });
        }
        if (this.users.has(email)) return no(409, 'registration_email_taken');
        if (String(b.password).length < 8) return no(400, 'weak_password');
        this.users.set(email, { password: String(b.password), verified: false, org: String(b.org_name) });
        return [201, { status: 'pending_verification', email_verification: 'sent' }];
      }
      case 'POST platform/auth/resend-verification':
        this.resent++;
        return [200, {}];
      case 'POST platform/auth/login': {
        const u = this.users.get(email);
        if (!u || u.password !== b.password) return no(401, 'invalid_credentials');
        if (!u.verified) return no(403, 'email_verification_required');
        if (u.totp) return no(401, 'mfa_required', { mfa_token: `m:${email}`, methods: ['totp'] });
        return this.session(email);
      }
      case 'POST platform/auth/login/mfa':
        return (b.step_up as Json)?.totp === '123456' ? this.session(String(b.mfa_token).slice(2)) : no(401, 'totp_invalid');
      case 'POST platform/auth/refresh':
        return this.session(String(b.refresh_token).slice(2));
    }
    const me = this.tokens.get((h.authorization ?? '').replace('Bearer ', ''));
    if (!me) return no(401, 'invalid_token');
    if (at === 'POST platform/auth/logout') return [200, {}];
    if (at === 'GET platform/orgs') return [200, this.orgs.filter((o) => o.owner === me)];
    if (at === 'POST platform/orgs') return [201, this.org(String(b.name), me)];
    const org = /^POST platform\/orgs\/(\w+)\/projects$/.exec(at)?.[1];
    if (org) {
      if (!this.orgs.some((o) => o.org_id === org && o.owner === me)) return no(403, 'auth_org_admin_required');
      const p = { project_id: `t_${++this.n}`, org_id: org, name: String(b.name) };
      this.projects.push(p);
      return [201, { ...p, bootstrap_admin: { email: me, password: "s3cret'#x" } }];
    }
    if (at === 'POST project/keys') {
      if (this.failKeys > 0 && this.failKeys--) return no(500, 'key_write_failed');
      const project = h['x-project-id'];
      if (!this.projects.some((p) => p.project_id === project)) return no(403, 'project_access_denied');
      this.keys.push({ project, type: String(b.key_type), env: String(b.key_env) });
      return [201, { api_key: `${b.key_type === 'public' ? 'pk' : 'sk'}_${b.key_env}_${++this.n}` }];
    }
    return no(404, 'not_found');
  }

  private org(name: string, owner: string) {
    const o = { org_id: `o${++this.n}`, name, owner };
    this.orgs.push(o);
    return o;
  }

  /** Opens the link in the confirmation email. */
  verify(email: string): void {
    const u = this.users.get(email)!;
    u.verified = true;
    if (u.org) this.org(u.org, email);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fake = await new FakeXcite().start(Number(process.argv[2]) || 0);
  fake.users.set('dev@example.com', { password: 'password', verified: true });
  fake.users.set('code@example.com', { password: 'password', verified: true, totp: true });
  console.log(`A pretend XCiteDB is at ${fake.url}. Sign in as dev@example.com, or as code@example.com with the code 123456; the password is "password".`);
  // Whoever signs up opens the link a little later.
  setInterval(() => {
    for (const [email, u] of fake.users) if (!u.verified) fake.verify(email);
  }, 10_000);
}
