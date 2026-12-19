// Files tabs: folder listings, and file contents over HTTP for previews.
//
// Listings travel over the WebSocket like everything else. File bytes are
// served from /fs/<ticket>/<path below the folder>, because <img>, <video> and
// <iframe> need a plain URL and video needs range requests. A ticket is a
// random name for one folder, handed out only over the authenticated
// WebSocket and forgotten when the server stops, so the access token never
// appears in a URL. Relative links inside a previewed HTML file resolve below
// the same ticket.
//
// Every response carries `Content-Security-Policy: sandbox`, so an HTML file
// from disk runs in an origin of its own and cannot reach lightshell's token
// or WebSocket, even when opened directly in a browser tab.

import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { open, readdir, stat, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import type { FileInfo, FileKind, FsEntry } from './protocol.js';

const MAX_ENTRIES = 5000;
const TEXT = 'text/plain; charset=utf-8';

const TYPES: Record<string, [FileKind, string]> = {
  '.png': ['image', 'image/png'],
  '.jpg': ['image', 'image/jpeg'],
  '.jpeg': ['image', 'image/jpeg'],
  '.gif': ['image', 'image/gif'],
  '.webp': ['image', 'image/webp'],
  '.avif': ['image', 'image/avif'],
  '.bmp': ['image', 'image/bmp'],
  '.ico': ['image', 'image/x-icon'],
  '.svg': ['image', 'image/svg+xml'],
  '.mp4': ['video', 'video/mp4'],
  '.m4v': ['video', 'video/mp4'],
  '.webm': ['video', 'video/webm'],
  '.mov': ['video', 'video/quicktime'],
  '.ogv': ['video', 'video/ogg'],
  '.mkv': ['video', 'video/x-matroska'],
  '.mp3': ['audio', 'audio/mpeg'],
  '.wav': ['audio', 'audio/wav'],
  '.ogg': ['audio', 'audio/ogg'],
  '.oga': ['audio', 'audio/ogg'],
  '.opus': ['audio', 'audio/ogg'],
  '.m4a': ['audio', 'audio/mp4'],
  '.aac': ['audio', 'audio/aac'],
  '.flac': ['audio', 'audio/flac'],
  '.md': ['markdown', TEXT],
  '.markdown': ['markdown', TEXT],
  '.html': ['html', 'text/html; charset=utf-8'],
  '.htm': ['html', 'text/html; charset=utf-8'],
  // Served with their real type so a previewed HTML page can load them.
  '.css': ['text', 'text/css; charset=utf-8'],
  '.js': ['text', 'text/javascript; charset=utf-8'],
  '.mjs': ['text', 'text/javascript; charset=utf-8'],
  '.json': ['text', 'application/json'],
  '.woff2': ['binary', 'font/woff2'],
  '.woff': ['binary', 'font/woff'],
  '.pdf': ['binary', 'application/pdf'],
};

/** True when the start of the file has no NUL byte, which is how text is told from binary. */
async function looksLikeText(path: string): Promise<boolean> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return !buf.subarray(0, bytesRead).includes(0);
  } finally {
    await fh.close();
  }
}

async function typeOf(path: string): Promise<[FileKind, string]> {
  const known = TYPES[extname(path).toLowerCase()];
  if (known) return known;
  return (await looksLikeText(path)) ? ['text', TEXT] : ['binary', 'application/octet-stream'];
}

function drives(): FsEntry[] {
  const out: FsEntry[] = [];
  for (let c = 65; c <= 90; c++) {
    const path = `${String.fromCharCode(c)}:\\`;
    if (existsSync(path)) out.push({ name: path, path, dir: true, size: 0, mtime: 0 });
  }
  return out;
}

export async function listDir(
  path: string,
): Promise<{ path: string; parent: string | null; entries: FsEntry[]; truncated: boolean }> {
  // On Windows the empty path stands for the list of drives.
  if (path === '' && process.platform === 'win32') {
    return { path: '', parent: null, entries: drives(), truncated: false };
  }
  const dir = resolve(path);
  const names = await readdir(dir, { withFileTypes: true });
  const truncated = names.length > MAX_ENTRIES;
  const entries = await Promise.all(
    names.slice(0, MAX_ENTRIES).map(async (d): Promise<FsEntry> => {
      const full = join(dir, d.name);
      try {
        const s = await stat(full); // follows links, so a linked folder opens as a folder
        return { name: d.name, path: full, dir: s.isDirectory(), size: s.size, mtime: s.mtimeMs };
      } catch {
        return { name: d.name, path: full, dir: d.isDirectory(), size: 0, mtime: 0 };
      }
    }),
  );
  entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  const up = dirname(dir);
  const parent = up !== dir ? up : process.platform === 'win32' ? '' : null;
  return { path: dir, parent, entries, truncated };
}

const ticketOf = new Map<string, string>();
const folderOf = new Map<string, string>();

function urlFor(file: string): string {
  const dir = dirname(file);
  let ticket = ticketOf.get(dir);
  if (!ticket) {
    ticket = randomBytes(16).toString('base64url');
    ticketOf.set(dir, ticket);
    folderOf.set(ticket, dir);
  }
  return `/fs/${ticket}/${encodeURIComponent(basename(file))}`;
}

export async function describeFile(path: string): Promise<FileInfo> {
  const file = resolve(path);
  const s = await stat(file);
  if (!s.isFile()) throw new Error(`not a file: ${file}`);
  const [kind] = await typeOf(file);
  return { path: file, name: basename(file), size: s.size, mtime: s.mtimeMs, kind, url: urlFor(file) };
}

/** Largest text file the editor may save. */
const MAX_WRITE_CHARS = 8 * 1024 * 1024;

/**
 * Saves `text` to an existing or new file. With `expectMtime`, refuses when the file on disk is
 * no longer the version that was opened.
 */
export async function writeText(path: string, text: string, expectMtime?: number): Promise<'saved' | 'conflict'> {
  const file = resolve(path);
  if (text.length > MAX_WRITE_CHARS) throw new Error('the text is too large to save from here');
  const s = await stat(file).catch(() => undefined);
  if (s && !s.isFile()) throw new Error(`not a file: ${file}`);
  if (s && expectMtime !== undefined && Math.abs(s.mtimeMs - expectMtime) > 1) return 'conflict';
  await writeFile(file, text, 'utf8');
  return 'saved';
}

/**
 * Finds the file or folder a piece of text from a terminal or a conversation refers to.
 * Accepts quotes and trailing punctuation around it, a `:line:col` suffix, `~`, and on
 * Windows the `/c/...` form Git Bash prints. Relative paths are tried against each base.
 */
export async function resolvePath(raw: string, bases: string[]): Promise<{ path: string; dir: boolean }> {
  const cleaned = raw.trim().replace(/^["'`(<[]+/, '').replace(/["'`)>\],;]+$/, '');
  const forms = [cleaned, cleaned.replace(/:\d+(?::\d+)?:?$/, ''), cleaned.replace(/[.:]+$/, '')];
  for (let p of [...new Set(forms)]) {
    if (!p) continue;
    if (p === '~' || /^~[\\/]/.test(p)) p = join(homedir(), p.slice(1));
    const drive = process.platform === 'win32' ? /^\/([A-Za-z])(\/.*)?$/.exec(p) : null;
    const candidates: string[] = [];
    if (drive) candidates.push(`${drive[1].toUpperCase()}:${drive[2] ?? '/'}`);
    if (isAbsolute(p)) candidates.push(p);
    else for (const b of bases) if (b) candidates.push(resolve(b, p));
    for (const c of candidates) {
      const s = await stat(c).catch(() => undefined);
      if (s) return { path: resolve(c), dir: s.isDirectory() };
    }
  }
  throw new Error(`No file or folder found for "${cleaned}"`);
}

function fail(res: ServerResponse, code: number, text: string): void {
  res.writeHead(code, { 'content-type': 'text/plain', 'x-content-type-options': 'nosniff' }).end(`${text}\n`);
}

/** Parses a Range header for a file of `size` bytes; undefined when absent, null when unsatisfiable. */
function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | undefined {
  if (!header) return undefined;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return undefined;
  let start: number;
  let end: number;
  if (!m[1]) {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  return start > end || start >= size ? null : { start, end };
}

export function serveFile(req: IncomingMessage, res: ServerResponse): void {
  void (async () => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Method not allowed');
    let parts: string[];
    try {
      parts = new URL(req.url ?? '/', 'http://x').pathname.split('/').slice(2).map(decodeURIComponent);
    } catch {
      return fail(res, 400, 'Bad request');
    }
    const root = folderOf.get(parts[0] ?? '');
    if (!root || parts.length < 2) return fail(res, 404, 'Not found');
    const file = normalize(join(root, ...parts.slice(1)));
    const below = relative(root, file);
    if (!below || below.startsWith('..') || resolve(root, below) !== file || below.includes(`..${sep}`)) {
      return fail(res, 404, 'Not found');
    }
    const s = await stat(file).catch(() => undefined);
    if (!s?.isFile()) return fail(res, 404, 'Not found');

    const [, mime] = await typeOf(file);
    const range = parseRange(req.headers.range, s.size);
    const headers: Record<string, string | number> = {
      'content-type': mime,
      'accept-ranges': 'bytes',
      'cache-control': 'private, no-cache',
      'x-content-type-options': 'nosniff',
      'content-security-policy': 'sandbox allow-scripts',
    };
    if (range === null) {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${s.size}` }).end();
      return;
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? s.size - 1;
    headers['content-length'] = s.size === 0 ? 0 : end - start + 1;
    if (range) headers['content-range'] = `bytes ${start}-${end}/${s.size}`;
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD' || s.size === 0) return void res.end();
    const stream = createReadStream(file, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  })().catch(() => {
    if (!res.headersSent) fail(res, 500, 'Could not read the file');
    else res.destroy();
  });
}
