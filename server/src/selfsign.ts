// A certificate lightshell makes for itself, for HTTPS without a domain name.
//
// Browsers do not trust it, so the first visit shows a warning; the
// fingerprint printed at start-up is what to compare before accepting it.
// It is made once with the openssl program and kept in the data folder.

import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';

function findOpenssl(shellPath: string): string | undefined {
  const candidates = ['openssl'];
  // Git for Windows ships one next to its bash.
  if (process.platform === 'win32') candidates.push(join(dirname(shellPath), '..', 'usr', 'bin', 'openssl.exe'), 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe');
  for (const c of candidates) {
    try {
      execFileSync(c, ['version'], { stdio: 'ignore', windowsHide: true });
      return c;
    } catch {
      /* try the next one */
    }
  }
  return undefined;
}

export function selfSigned(dir: string, shellPath: string): { cert: Buffer; key: Buffer; fingerprint: string; expires: string; made: boolean } {
  const certFile = join(dir, 'cert.pem');
  const keyFile = join(dir, 'key.pem');
  let made = false;
  const fresh = () => {
    if (!existsSync(certFile) || !existsSync(keyFile)) return false;
    // Replace it a month before it runs out.
    return new Date(new X509Certificate(readFileSync(certFile)).validTo).getTime() - Date.now() > 30 * 86_400_000;
  };
  if (!fresh()) {
    const openssl = findOpenssl(shellPath);
    if (!openssl) throw new Error('--https needs the openssl program to make a certificate, and it was not found. Install it, or pass your own --cert and --key');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const names = new Set(['DNS:localhost', `DNS:${hostname()}`, 'IP:127.0.0.1']);
    for (const a of Object.values(networkInterfaces()).flat()) if (a && !a.internal && a.family === 'IPv4') names.add(`IP:${a.address}`);
    execFileSync(
      openssl,
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '825', '-keyout', keyFile, '-out', certFile, '-subj', '/CN=lightshell', '-addext', `subjectAltName=${[...names].join(',')}`],
      { stdio: 'ignore', windowsHide: true, env: { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' } },
    );
    made = true;
  }
  const cert = readFileSync(certFile);
  const x = new X509Certificate(cert);
  return { cert, key: readFileSync(keyFile), fingerprint: x.fingerprint256, expires: new Date(x.validTo).toISOString().slice(0, 10), made };
}
