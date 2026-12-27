// Stands in for an XCiteDB server in the smoke test: accounts, organizations, projects and keys,
// refusing what the real one refuses, with its reasons. A project and each of its sandboxes hold
// rules, people, documents and one function, enough to try what lightshell does with them.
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

/** What a project, or a sandbox of one, holds. */
class Place {
  policies: Json[] = [];
  people: { user_id: string; email: string; password: string; display_name: string }[] = [];
  docs = new Map<string, unknown>();
  runs: Json[] = [];
  /** Requests that were refused, as its log has them. */
  refused: Json[] = [];
  profiles = new Map<string, Json>();
  /** The version of the function that runs, of the two there are. */
  active = 2;
  origins: string[] = [];
  strict: Json = { app_user_default_effect: 'allow', default_effect: 'allow', developer_bypass: true };
  spaces: Json = { enabled: false };
  settings = new Map<string, unknown>();
  secrets = new Set<string>();
  /** What was deployed last, by its target, as it was then. */
  deployed = new Map<string, string>();

  has(): Map<string, unknown> {
    return new Map([...this.policies.map((p): [string, unknown] => [`policy/${p.policy_id}`, p]), ...[...this.settings].map(([k, v]): [string, unknown] => [`settings.${k}/@`, v])]);
  }
  put(target: string, v: unknown): void {
    const [area, name] = target.split('/');
    if (area !== 'policy') return void (v === undefined ? this.settings.delete(area.slice(9)) : this.settings.set(area.slice(9), v));
    this.policies = [...this.policies.filter((p) => p.policy_id !== name), ...(v ? [{ policy_id: name, ...(v as Json) }] : [])];
  }
  /** Compares what is sent with what is there, as the real one does: rules and settings only. */
  plan(cp: Json, prune: boolean): Json {
    const want = new Map([...Object.entries((cp.policies ?? {}) as Json).map(([k, v]): [string, unknown] => [`policy/${k}`, { policy_id: k, ...(v as Json) }]), ...Object.entries((cp.settings ?? {}) as Json).map(([k, v]): [string, unknown] => [`settings.${k}/@`, v])]);
    const have = this.has();
    const out = { applied: [] as Json[], converged: [] as Json[], foreign: [] as Json[], surfaced_red: [] as Json[] };
    for (const target of new Set([...want.keys(), ...have.keys()])) {
      const [domain, id] = target.split('/');
      const item = { domain, id: id === '@' ? '' : id, target, provenance: 'engine', verdict: 'GREEN' };
      const [now, next, last] = [JSON.stringify(have.get(target)), JSON.stringify(want.get(target)), this.deployed.get(target)];
      if (next && domain === 'policy' && !(want.get(target) as Json).effect) out.surfaced_red.push({ ...item, op: 'update', kind: 'upsert', verdict: 'RED', code: 'policy_invalid', remediation: 'effect is missing' });
      else if (next && now === next) out.converged.push({ ...item, op: 'noop', kind: 'noop' });
      else if (next) out.applied.push({ ...item, op: !now ? 'install' : last === next ? 'drift_revert' : 'update', kind: !now || last !== next ? 'upsert' : 'drift_revert' });
      else if (!last) out.foreign.push(item);
      else if (prune) out.applied.push({ ...item, op: 'prune', kind: 'prune' });
      else out.surfaced_red.push({ ...item, op: 'prune', kind: 'prune', verdict: 'RED' });
    }
    const invalid = out.surfaced_red.some((x) => x.op !== 'prune');
    return { status: invalid ? 'invalid' : 'planned', ...out, plan_hash: `h${JSON.stringify([[...have], [...want]])}` };
  }
  apply(cp: Json, prune: boolean): Json {
    const plan = this.plan(cp, prune);
    if (plan.status === 'invalid') return { ...plan, applied: [], error: 'manifest_invalid' };
    for (const x of plan.applied as Json[]) {
      const [area, name] = String(x.target).split('/');
      this.put(String(x.target), x.op === 'prune' ? undefined : ((area === 'policy' ? cp.policies : cp.settings) as Json)[area === 'policy' ? name : area.slice(9)]);
    }
    this.deployed = new Map([...this.has()].filter(([k]) => !(plan.foreign as Json[]).some((f) => f.target === k)).map(([k, v]) => [k, JSON.stringify(v)]));
    for (const x of plan.surfaced_red as Json[]) this.deployed.delete(String(x.target));
    return plan;
  }
}
type Holder = { place: Place; secret: boolean; project: string };

export class FakeXcite {
  users = new Map<string, { password: string; verified: boolean; totp?: boolean; org?: string }>();
  orgs: { org_id: string; name: string; owner: string }[] = [];
  projects: { project_id: string; org_id: string; name: string }[] = [];
  keys: { project: string; type: string; env: string }[] = [];
  /** The live projects by id, and the sandboxes by name. */
  live = new Map<string, Place>();
  boxes = new Map<string, Place & { project: string }>();
  /** The test sessions that are open, by their token, and how each was asked for. */
  sessions = new Map<string, Place>();
  asked: Json[] = [];
  /** Has no room for another sandbox. */
  full = false;
  private holders = new Map<string, Holder>();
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
        const from = req.headers.origin;
        const known = from && [...this.live.values()].some((p) => p.origins.includes(from));
        res.writeHead(status, { 'Content-Type': 'application/json', ...(known ? { 'Access-Control-Allow-Origin': from } : {}) }).end(JSON.stringify(body));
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
    // It also plays the published site.
    if (url === '/') return [200, 'the site'];
    const at = `${method} ${url.replace('/api/v1/', '')}`;
    const key = h['x-api-key'];
    if (key) return this.inPlace(this.holders.get(key), method, new URL(url, 'http://x'), b, h, no);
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
      if (!this.live.has(project)) this.live.set(project, Object.assign(new Place(), { strict: { app_user_default_effect: 'deny', default_effect: 'deny', developer_bypass: true }, spaces: { enabled: true, namespace_pattern: '/users/${user.id}' } }));
      return [201, { api_key: this.key(this.live.get(project)!, b.key_type !== 'public', String(b.key_env), project) }];
    }
    return no(404, 'not_found');
  }

  private key(place: Place, secret: boolean, env: string, project: string): string {
    const key = `${secret ? 'sk' : 'pk'}_${env}_${String(++this.n).padStart(10, '0')}`;
    this.holders.set(key, { place, secret, project });
    return key;
  }

  /** What is asked with a key of a project or a sandbox. */
  private inPlace(who: Holder | undefined, method: string, url: URL, b: Json, h: Record<string, string>, no: (status: number, reason: string) => [number, Json]): [number, unknown] {
    if (!who) return no(401, 'invalid_api_key');
    const { secret } = who;
    const path = url.pathname.replace('/api/v1', '');
    const at = `${method} ${path}`;
    const token = h['x-test-session'];
    const place = token ? this.sessions.get(token) : who.place;
    if (!place) return no(404, 'test_session_not_found');
    if (at === 'POST /test/sessions') {
      // As the real one: only the live project has them, and the profile must be there.
      if (!secret || ![...this.live.values()].includes(place)) return no(403, 'test_session_from_sandbox');
      if (b.profile && !place.profiles.has(String(b.profile))) return no(400, 'profile_not_found');
      const made = new Place();
      if (b.overlay) Object.assign(made, { policies: [...place.policies], people: place.people.map((p) => ({ ...p })), docs: new Map(place.docs), strict: place.strict, spaces: place.spaces });
      const name = `ts${++this.n}`;
      this.asked.push(b);
      this.sessions.set(name, made);
      return [201, { session_token: name }];
    }
    if (at === 'GET /test/sessions/current') return [200, { session_token: token }];
    const ended = /^DELETE \/test\/sessions\/(\w+)$/.exec(at);
    if (ended) return [200, { deleted: this.sessions.delete(ended[1]) }];
    const id = url.searchParams.get('identifier') ?? String(b.identifier ?? '');
    const person = place.people.find((p) => p.user_id === h['x-app-user-token']);
    const may = (type: string, action: string, on: string) => place.policies.some((p) => (p.subjects as Json).type === type && (p.actions as string[]).includes(action) && ((p.resources as Json).identifiers as Json[]).some((i) => on.startsWith(String(i.match_start))));
    // As the real one: in a sandbox the rules are off unless the request asks for them.
    const allowed = (action: string) => secret || h['x-test-auth'] !== 'required' || may(person ? 'app_user' : 'anonymous_app_client', action, id) || (!!person && id.startsWith(`/users/${person.user_id}/`));
    if (at === 'POST /app/auth/login') {
      const p = place.people.find((x) => x.email === b.email && x.password === b.password);
      return p ? [200, { access_token: p.user_id }] : no(401, 'invalid_credentials');
    }
    if (path === '/json-documents') {
      if (!allowed({ GET: 'read', POST: 'write', DELETE: 'delete' }[method]!)) {
        const error_body = JSON.stringify({ message: 'Forbidden', reason: 'abac_default_deny', policy_id: 'abac_denied', subject_class: 'app_user' });
        place.refused.unshift({ entry: { ts: Date.now(), status: 403, method, path: url.pathname, query: method === 'POST' ? '' : `identifier=${id}`, user_id: person?.user_id ?? 'anonymous', client_request_id: h['x-request-id'], error_body } });
        return no(403, 'abac_default_deny');
      }
      if (method === 'POST') return place.docs.set(id, b.data), [201, {}];
      if (!place.docs.has(id)) return no(404, 'not_found');
      return method === 'DELETE' ? [200, { deleted: place.docs.delete(id) }] : [200, place.docs.get(id)];
    }
    if (at === 'POST /functions/hello/invoke') {
      const ok = !!b.name;
      if (b.save) place.docs.set(String(b.save), { name: b.name });
      place.runs.unshift({ function_name: 'hello', request_id: h['x-request-id'], ts_ms: Date.now(), outcome: ok ? 'success' : 'failure', http_status: ok ? 200 : 500, status: ok ? 'success' : 'trap', detail: ok ? '' : 'no name', user_id: person?.user_id, logs: [{ ts_ms: Date.now(), level: 1, message: 'called' }], message: 'called', level: 1 });
      return ok ? [200, { hello: b.name, by: person?.display_name ?? null, id: person?.user_id ?? null, at: Date.now() }] : [500, { error: 'trap', message: 'no name' }];
    }
    if (!secret) return no(403, 'public_key_forbidden');
    const box = /^\/sandboxes\/([\w-]+)(\/api-keys)?$/.exec(path);
    if (at === 'POST /sandboxes') {
      if (this.full) return no(429, 'sandbox_quota_exceeded');
      if (this.boxes.has(String(b.name))) return no(409, 'sandbox_exists');
      this.boxes.set(String(b.name), Object.assign(new Place(), { project: who.project }));
      return [201, { name: b.name }];
    }
    if (box) {
      const to = this.boxes.get(box[1]);
      if (!to) return no(404, 'not_found');
      if (method === 'DELETE') return [200, { deleted: this.boxes.delete(box[1]) }];
      return [201, { api_key: this.key(to, b.key_type === 'secret', 'test', who.project) }];
    }
    const named = /^\/app\/secrets\/([\w.-]+)$/.exec(path);
    if (named) return method === 'PUT' ? (place.secrets.add(named[1]), [200, {}]) : (place.secrets.delete(named[1]), [200, {}]);
    const profile = /^\/app\/profiles\/([\w-]+)$/.exec(path)?.[1];
    if (profile) return method === 'PUT' ? (place.profiles.set(profile, b), [200, {}]) : place.profiles.has(profile) ? [200, { ...place.profiles.get(profile), name: profile, system: false, created_at: 1, updated_at: 1 }] : no(404, 'not_found');
    const user = /^\/app\/users\/(\w+)(\/password)?$/.exec(path);
    if (user) {
      const p = place.people.find((x) => x.user_id === user[1]);
      if (!p) return no(404, 'not_found');
      if (method === 'PUT') p.password = String(b.new_password);
      return [200, { user_id: p.user_id, email: p.email, display_name: p.display_name }];
    }
    switch (at) {
      case 'PUT /app/email/config':
        return [200, {}];
      case 'GET /functions/traces':
        return [200, { traces: place.runs.filter((r) => r.outcome === 'failure') }];
      case 'GET /project/logs':
        return [200, { items: url.searchParams.get('level') === 'warning' ? place.refused : [] }];
      case 'GET /functions/hello/versions':
        return [200, { active_version: place.active, versions: [1, 2], source_sha256: { 1: 'a'.repeat(64), 2: 'b'.repeat(64) } }];
      case 'POST /functions/hello/activate':
        place.active = Number(url.searchParams.get('version'));
        return [200, {}];
      case 'GET /app/secrets':
        return [200, { secrets: ['email.api.key', ...place.secrets].filter((n, i, l) => l.indexOf(n) === i).map((n) => ({ name: n, label: n, set: place.secrets.has(n), used_by: 'mail' })) }];
      case 'POST /admin/migrate/plan':
      case 'POST /admin/migrate': {
        const cp = b.control_plane as Json;
        const prune = (b.auto_apply as Json | undefined)?.prune === true;
        const plan = place.plan(cp, prune);
        if (path.endsWith('/plan')) return [plan.status === 'invalid' ? 422 : 200, plan];
        if (b.plan_hash && b.plan_hash !== plan.plan_hash) return [409, { status: 'error', error: 'plan_hash_mismatch' }];
        const done = place.apply(cp, prune);
        return [done.error ? 422 : 200, done];
      }
      case 'GET /admin/migrate/status':
        return [200, { elements: Object.fromEntries([...place.deployed.keys()].map((k) => [k, { domain: k.split('/')[0], last_applied: 1_700_000_000 }])) }];
      case 'GET /admin/migrate/export':
        return [200, { files: Object.fromEntries([...place.has()].map(([k, v]) => [k.startsWith('policy/') ? `control-plane/policies/${k.slice(7)}.json` : `control-plane/settings/${k.slice(9, -2)}.json`, v])) }];
      case 'GET /security/config':
        return [200, place.strict];
      case 'PUT /security/config':
        return [200, (place.strict = b)];
      case 'GET /security/user-isolation':
        return [200, place.spaces];
      case 'PUT /security/user-isolation':
        return [200, (place.spaces = b)];
      case 'GET /security/policies':
        return [200, { policies: place.policies }];
      case 'POST /security/policies':
        place.policies = [...place.policies.filter((p) => p.policy_id !== b.policy_id), { policy_id: b.policy_id, ...(b.policy as Json) }];
        return [201, b];
      case 'POST /security/check': {
        const uid = String((b.subject as Json).user_id);
        return [200, { effect: may('app_user', String(b.action), id) || id.startsWith(`/users/${uid}/`) ? 'allow' : 'deny' }];
      }
      case 'GET /app/users':
        return [200, { users: place.people.map(({ password: _, ...p }) => p) }];
      case 'POST /app/users': {
        const p = { user_id: `u${++this.n}`, email: String(b.email), password: String(b.password), display_name: String(b.display_name) };
        place.people.push(p);
        return [201, { user_id: p.user_id }];
      }
      case 'GET /documents/identifier-children': {
        const parent = url.searchParams.get('parent_path')!.replace(/\/?$/, '/');
        const names = new Set([...place.docs.keys()].filter((d) => d.startsWith(parent)).map((d) => d.slice(parent.length).split('/')[0]));
        return [200, { children: [...names].map((n) => ({ segment: n, full_path: parent + n, is_identifier: place.docs.has(parent + n), has_children: [...place.docs.keys()].some((d) => d.startsWith(`${parent}${n}/`)) })) }];
      }
      case 'GET /functions':
        return [200, { functions: [{ name: 'hello', description: 'Says hello', version: 1 }, { name: 'xcite__own', native: true }] }];
      case 'GET /functions/invocations':
      case 'GET /functions/hello/invocations':
      case 'GET /functions/logs':
        return [200, { events: place.runs }];
      case 'GET /triggers':
        return [200, { triggers: [] }];
      case 'PUT /project/settings/cors':
        place.origins.push(...(b.add_origins as string[]));
        return [200, {}];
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

/** Stands in for the client in a project, as far as reading the rules and settings of ./xcitedb goes. */
export const FAKE_CLIENT = `
const { existsSync, readdirSync, readFileSync } = require('fs');
exports.readBundle = async (root) => {
  const all = (area) => {
    const dir = root + '/control-plane/' + area + '/';
    return existsSync(dir) ? Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => [f.slice(0, -5), JSON.parse(readFileSync(dir + f, 'utf8'))])) : {};
  };
  const shared = root + '/control-plane/shared-secrets.json';
  return {
    body: { control_plane: { policies: all('policies'), settings: all('settings') } },
    sharedSecrets: existsSync(shared) ? JSON.parse(readFileSync(shared, 'utf8')).map((s) => ({ name: s.name, envVar: s.from.slice(11) })) : [],
  };
};
`;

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
