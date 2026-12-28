// What goes wrong on a page: requests that failed and errors nobody caught. A request that XCiteDB
// refused is told with its reasons, which is what it takes to fix it.

import { logsOf, rememberInput } from './backend.js';
import type { PageProblem } from './protocol.js';
import { boxOfKey, boxServers, RULES_ON, str, type Json } from './xcitebox.js';

const MAX = 50;
type Send = <T = any>(method: string, params?: Record<string, unknown>) => Promise<T>;

interface Going {
  method: string;
  url: string;
  kind: string;
  key?: string;
  /** What a function was called with. */
  input?: string;
  status?: number;
  request?: string;
}

const header = (h: Record<string, unknown> | undefined, name: string): string => {
  for (const [k, v] of Object.entries(h ?? {})) if (k.toLowerCase() === name) return String(v);
  return '';
};
/** An address without what may hold secrets. */
function plain(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url.slice(0, 200);
  }
}

export class PageWatch {
  list: PageProblem[] = [];
  private going = new Map<string, Going>();
  private watching = '';

  constructor(
    private send: Send,
    private changed: () => void,
  ) {}

  async init(): Promise<void> {
    await this.send('Network.enable', { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 2_000_000 });
    await this.guard();
  }

  /** Requests with a sandbox's key are made to follow the access rules, as they would live. Done anew when there is a sandbox on another server. */
  async guard(): Promise<void> {
    const servers = boxServers();
    const now = servers.join(' ');
    if (now === this.watching) return;
    this.watching = now;
    // Without patterns, every request would be held.
    if (!servers.length) return void (await this.send('Fetch.disable'));
    await this.send('Fetch.enable', { patterns: servers.map((u) => ({ urlPattern: `${u.replace(/[*?\\]/g, '\\$&')}/*`, requestStage: 'Request' })) });
  }

  clear(): void {
    this.going.clear();
    if (!this.list.length) return;
    this.list = [];
    this.changed();
  }

  private add(p: PageProblem): PageProblem {
    this.list.push(p);
    if (this.list.length > MAX) this.list.shift();
    this.changed();
    return p;
  }

  onEvent(method: string, p: any): void {
    switch (method) {
      case 'Fetch.requestPaused': {
        const headers = (p.request.headers ?? {}) as Record<string, string>;
        const add = boxOfKey(header(headers, 'x-api-key')) && !header(headers, 'x-test-auth');
        const next = add ? { headers: Object.entries({ ...headers, ...RULES_ON }).map(([name, value]) => ({ name, value: String(value) })) } : {};
        void this.send('Fetch.continueRequest', { requestId: p.requestId, ...next }).catch(() => undefined);
        break;
      }
      case 'Network.requestWillBeSent':
        if (!['XHR', 'Fetch', 'Document', 'Script', 'Stylesheet'].includes(p.type)) break;
        this.going.set(p.requestId, { method: p.request.method, url: plain(p.request.url), kind: p.type, key: header(p.request.headers, 'x-api-key') || undefined, input: /\/functions\/[^/]+\/invoke/.test(p.request.url) ? p.request.postData : undefined });
        break;
      case 'Network.responseReceived': {
        const g = this.going.get(p.requestId);
        if (!g) break;
        g.status = p.response.status;
        g.request = header(p.response.headers, 'x-client-request-id') || header(p.response.headers, 'x-request-id') || undefined;
        if (g.request && g.input && g.key && boxOfKey(g.key)) rememberInput(header(p.response.headers, 'x-request-id') || g.request, g.input);
        break;
      }
      case 'Network.loadingFinished': {
        const g = this.going.get(p.requestId);
        this.going.delete(p.requestId);
        if (g?.status && g.status >= 400) void this.refused(p.requestId, g);
        break;
      }
      case 'Network.loadingFailed': {
        const g = this.going.get(p.requestId);
        this.going.delete(p.requestId);
        if (!g || p.canceled || p.errorText === 'net::ERR_ABORTED') break;
        const why = p.blockedReason || p.corsErrorStatus?.corsError || String(p.errorText ?? 'failed').replace(/^net::ERR_/, '').toLowerCase().replace(/_/g, ' ');
        this.add({ kind: 'request', at: Date.now(), method: g.method, url: g.url, status: g.status, text: `${g.method} ${g.url} did not get an answer: ${why}` });
        break;
      }
      case 'Runtime.exceptionThrown': {
        const d = p.exceptionDetails;
        const text = String(d?.exception?.description ?? d?.text ?? 'error').slice(0, 2000);
        const before = this.list.at(-1);
        // An error right after a request that failed is what the page made of it, not another problem.
        if (before?.kind === 'request' && !before.then && Date.now() - before.at < 300) before.then = text;
        else this.add({ kind: 'error', at: Date.now(), text });
        break;
      }
      default:
    }
  }

  private async refused(id: string, g: Going): Promise<void> {
    const one = this.add({ kind: 'request', at: Date.now(), method: g.method, url: g.url, status: g.status, text: `${g.method} ${g.url} answered ${g.status}` });
    try {
      const r = await this.send<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId: id });
      if (r.base64Encoded) return;
      one.body = r.body.slice(0, 2000);
      const box = g.key ? boxOfKey(g.key) : undefined;
      if (!box) return;
      const o = JSON.parse(r.body) as Json;
      const why = str(o.detail) || str(o.message);
      if (why) one.text = why.slice(0, 500);
      one.reason = str(o.reason) || undefined;
      one.fix = str(o.fix) || undefined;
      const fn = /\/functions\/([^/]+)\/invoke/.exec(g.url)?.[1];
      if (!fn) return;
      one.fn = decodeURIComponent(fn);
      if (g.request) {
        // The log is written just after the answer.
        await new Promise((r) => setTimeout(r, 400));
        const got = await logsOf(box, g.request);
        if (got.logs.length) one.logs = got.logs.slice(-30);
      }
    } catch {
      /* the page went on, or the answer is not XCiteDB's: the line that is there will do */
    }
  }
}
