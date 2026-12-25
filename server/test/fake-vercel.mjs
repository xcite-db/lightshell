#!/usr/bin/env node
// Stands in for the Vercel command line tool in the smoke test. It remembers in FAKE_VERCEL_FILE
// what it was asked and which deployment visitors see. As with the real one, linking writes over
// .env.local, and after a rollback a new deployment is not shown until it is promoted.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const file = process.env.FAKE_VERCEL_FILE;
const s = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { asked: [], n: 0, live: '', held: false };
const args = process.argv.slice(2);
s.asked.push(args.join(' '));
let code = 0;
switch (args[0]) {
  case 'whoami':
    if (s.out) code = 1;
    else console.log('tester');
    break;
  case 'project':
    code = args[2] === 'taken' ? 0 : 1;
    break;
  case 'link':
    mkdirSync('.vercel', { recursive: true });
    writeFileSync('.vercel/project.json', JSON.stringify({ projectId: 'prj_1', orgId: 'o', projectName: args[3] }));
    writeFileSync('.env.local', 'WRITTEN_BY_LINK=1');
    break;
  case 'deploy': {
    const url = `https://site-${++s.n}-tester.vercel.app`;
    if (!s.held) s.live = url;
    console.error('Uploading…');
    console.log(url);
    break;
  }
  case 'inspect':
    console.error(`  General\n    url  ${args[1]}\n\n  Aliases\n    ╶ ${process.env.FAKE_VERCEL_URL}\n`);
    break;
  case 'rollback':
    s.live = args[1];
    s.held = true;
    break;
  case 'promote':
    s.live = args[1];
    s.held = false;
    break;
  default:
    code = 1;
}
writeFileSync(file, JSON.stringify(s));
process.exitCode = code;
