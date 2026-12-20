#!/usr/bin/env node
// Stands in for the GitHub command line tool in the smoke test: it answers the calls
// lightshell makes, from a JSON file, and keeps "GitHub's" repositories as folders beside it.
//
//   LIGHTSHELL_GH=server/test/fake-gh.mjs FAKE_GH_DIR=/some/empty/folder npm start

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.env.FAKE_GH_DIR;
if (!dir) {
  console.error('FAKE_GH_DIR is not set');
  process.exit(2);
}
mkdirSync(dir, { recursive: true });
const file = join(dir, 'state.json');
const state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { issues: [], pull: null };
const save = () => writeFileSync(file, JSON.stringify(state));
const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const fail = (text) => {
  console.error(text);
  process.exit(1);
};
const now = () => new Date().toISOString();
const me = { login: 'tester' };
const issue = (n) => state.issues.find((i) => i.number === Number(n)) ?? fail(`GraphQL: Could not resolve to an Issue with the number of ${n}.`);
const git = (...a) => execFileSync('git', a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();

const [group, verb] = args;
if (group === 'auth' && verb === 'status') {
  console.log('github.com\n  ✓ Logged in to github.com account tester (keyring)');
} else if (group === 'issue' && verb === 'list') {
  const want = flag('--state') === 'closed' ? 'CLOSED' : 'OPEN';
  const search = (flag('--search') ?? '').toLowerCase();
  console.log(JSON.stringify(state.issues.filter((i) => i.state === want && i.title.toLowerCase().includes(search)).reverse()));
} else if (group === 'issue' && verb === 'view') {
  console.log(JSON.stringify(issue(args[2])));
} else if (group === 'issue' && verb === 'create') {
  const number = state.issues.length + 1;
  const url = `https://github.com/tester/repo/issues/${number}`;
  state.issues.push({ number, title: flag('--title'), body: flag('--body') ?? '', state: 'OPEN', author: me, labels: number === 1 ? [{ name: 'bug', color: 'd73a4a' }] : [], assignees: [], createdAt: now(), updatedAt: now(), url, comments: [] });
  save();
  console.log(url);
} else if (group === 'issue' && verb === 'comment') {
  const i = issue(args[2]);
  i.comments.push({ author: me, body: flag('--body'), createdAt: now() });
  i.updatedAt = now();
  save();
} else if (group === 'issue' && (verb === 'close' || verb === 'reopen')) {
  issue(args[2]).state = verb === 'close' ? 'CLOSED' : 'OPEN';
  save();
} else if (group === 'pr' && verb === 'list') {
  const want = flag('--state') === 'closed' ? ['CLOSED', 'MERGED'] : ['OPEN'];
  console.log(JSON.stringify(state.pull && want.includes(state.pull.state) ? [state.pull] : []));
} else if (group === 'pr' && /^\d+$/.test(args[2] ?? '')) {
  const pull = state.pull?.number === Number(args[2]) ? state.pull : fail(`GraphQL: Could not resolve to a PullRequest with the number of ${args[2]}.`);
  if (verb === 'view') console.log(JSON.stringify(pull));
  else if (verb === 'diff') console.log('diff --git a/readme.md b/readme.md\n--- a/readme.md\n+++ b/readme.md\n@@ -1 +1,2 @@\n # hub\n+more');
  else if (verb === 'comment') pull.comments.push({ author: me, body: flag('--body'), createdAt: now() });
  else if (verb === 'merge') {
    if (pull.state !== 'OPEN') fail('Pull request is not open');
    pull.state = 'MERGED';
    pull.how = args.find((a) => ['--merge', '--squash', '--rebase'].includes(a));
  } else fail(`fake gh does not know: ${args.join(' ')}`);
  save();
} else if (group === 'api' && /^repos\/\{owner\}\/\{repo\}\/pulls\/\d+\/comments/.test(verb ?? '')) {
  console.log(JSON.stringify([{ user: me, body: 'Call this `title`.', path: 'readme.md', line: 2, created_at: now(), diff_hunk: '@@ -1 +1,2 @@\n # hub\n+more' }]));
} else if (group === 'pr' && verb === 'view') {
  const branch = git('branch', '--show-current').trim();
  if (state.pull?.branch !== branch) fail(`no pull requests found for branch "${branch}"`);
  console.log(JSON.stringify(state.pull));
} else if (group === 'pr' && verb === 'create') {
  const branch = git('branch', '--show-current').trim();
  state.pull = { branch, number: 7, title: git('log', '-1', '--format=%s').trim(), state: 'OPEN', isDraft: args.includes('--draft'), url: 'https://github.com/tester/repo/pull/7', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }], author: me, headRefName: branch, baseRefName: 'main', createdAt: now(), updatedAt: now(), body: flag('--body') ?? 'Says more.', comments: [], latestReviews: [{ author: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', submittedAt: now() }], reviews: [{ author: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', body: 'One thing to rename.', submittedAt: now() }, { author: { login: 'reviewer' }, state: 'COMMENTED', body: '', submittedAt: now() }], mergeable: 'MERGEABLE', reviewDecision: 'CHANGES_REQUESTED', additions: 1, deletions: 0, changedFiles: 1 };
  save();
  console.log(state.pull.url);
} else if (group === 'run' && verb === 'view') {
  if (!args.includes('--log-failed')) fail(`fake gh does not know: ${args.join(' ')}`);
  console.log(`test\tRun tests\tError: boom in run ${args[2]}`);
} else if (group === 'repo' && verb === 'create') {
  const name = args[2].split('/').pop();
  const bare = join(dir, `${name}.git`);
  if (existsSync(bare)) fail(`GraphQL: Name already exists on this account (createRepository)`);
  git('init', '--quiet', '--bare', bare);
  git('remote', 'add', flag('--remote') ?? 'origin', bare);
  if (args.includes('--push')) git('push', '--quiet', '--set-upstream', 'origin', 'HEAD');
  console.log(`https://github.com/tester/${name}`);
} else if (group === 'repo' && verb === 'clone') {
  const bare = join(dir, `${args[2].split('/').pop()}.git`);
  if (!existsSync(bare)) fail('GraphQL: Could not resolve to a Repository');
  git('clone', '--quiet', bare, args[3]);
} else {
  fail(`fake gh does not know: ${args.join(' ')}`);
}
