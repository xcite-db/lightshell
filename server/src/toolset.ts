// Tools for agents, written once for all of them. Claude takes a set of tools in its own process;
// other agents reach the same tools over MCP, on an address only this computer can use.

import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';

export interface ToolSet {
  name: string;
  version: string;
  instructions: string;
  tools: SdkMcpToolDefinition<any>[];
}

export const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
export const failed = (err: unknown) => ({ content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }], isError: true });

const MAX_BODY = 4 * 1024 * 1024;
let server: Promise<Server> | undefined;
/** The sets being offered, by the secret that opens each. */
const offers = new Map<string, ToolSet>();

type Call = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, any> };

async function answer(set: ToolSet, c: Call): Promise<object | undefined> {
  if (c.id === undefined || c.id === null) return undefined; // told, not asked
  const ok = (result: unknown) => ({ jsonrpc: '2.0', id: c.id, result });
  const no = (code: number, message: string) => ({ jsonrpc: '2.0', id: c.id, error: { code, message } });
  switch (c.method) {
    case 'initialize':
      return ok({ protocolVersion: typeof c.params?.protocolVersion === 'string' ? c.params.protocolVersion : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: set.name, version: set.version }, instructions: set.instructions });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: set.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(z.object(t.inputSchema as z.ZodRawShape), { target: 'draft-7' }), annotations: t.annotations })) });
    case 'tools/call': {
      const t = set.tools.find((x) => x.name === c.params?.name);
      if (!t) return no(-32602, 'There is no such tool.');
      const args = z.object(t.inputSchema as z.ZodRawShape).safeParse(c.params?.arguments ?? {});
      if (!args.success) return ok(failed(new Error(z.prettifyError(args.error))));
      return ok(await t.handler(args.data, {}).catch(failed));
    }
    default:
      return no(-32601, 'not known here');
  }
}

async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const end = (code: number, body?: object) => void res.writeHead(code, body ? { 'content-type': 'application/json' } : {}).end(body && JSON.stringify(body));
  const given = Buffer.from(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '');
  const set = [...offers].find(([secret]) => secret.length === given.length && timingSafeEqual(Buffer.from(secret), given))?.[1];
  // A web page has an origin; no agent does.
  if (!set || req.headers.origin) return end(401);
  if (req.method !== 'POST') return end(405);
  let body = '';
  for await (const d of req) if ((body += d).length > MAX_BODY) return end(413);
  let calls: Call | Call[];
  try {
    calls = JSON.parse(body) as Call | Call[];
  } catch {
    return end(400);
  }
  if (Array.isArray(calls)) {
    const all = (await Promise.all(calls.map((c) => answer(set, c)))).filter(Boolean) as object[];
    return all.length ? end(200, all) : end(202);
  }
  const one = await answer(set, calls);
  return one ? end(200, one) : end(202);
}

/** Offers a set of tools until `stop` is called. The secret is for the agent's environment, not its command line. */
export async function offer(set: ToolSet): Promise<{ url: string; secret: string; stop(): void }> {
  server ??= new Promise((resolve, reject) => {
    const s = createServer((req, res) => void serve(req, res).catch(() => res.destroy()));
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      s.unref();
      resolve(s);
    });
  });
  const s = await server.catch((err: unknown) => {
    server = undefined;
    throw err;
  });
  const secret = randomBytes(24).toString('base64url');
  offers.set(secret, set);
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/mcp`, secret, stop: () => void offers.delete(secret) };
}
