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

/** Every -f key=value given. */
const fields = () => Object.fromEntries(args.flatMap((a, n) => (a === '-f' && args[n + 1]?.includes('=') ? [[args[n + 1].split('=')[0], args[n + 1].slice(args[n + 1].indexOf('=') + 1)]] : [])));

// GitHub Actions: two workflows, one of which can be started by hand, and a few runs.
const DEPLOY = `name: Deploy
on:
  workflow_dispatch:
    inputs:
      environment:
        description: Where to deploy
        type: choice
        options: [staging, production]
        default: staging
        required: true
      dry_run:
        description: Only say what would happen
        type: boolean
        default: true
      note:
        description: A line for the log
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - run: echo deploy
`;
const WORKFLOWS = [
  { id: 11, name: 'CI', path: '.github/workflows/ci.yml', state: 'active', text: 'name: CI\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n' },
  { id: 12, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active', text: DEPLOY },
  { id: 13, name: 'Dependabot Updates', path: 'dynamic/dependabot/dependabot-updates', state: 'active' },
];
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const rawRun = (id, wf, over) => ({
  id,
  name: wf.name,
  display_title: 'Say more in the readme',
  head_branch: 'main',
  head_sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  created_at: ago(30),
  run_started_at: ago(30),
  updated_at: ago(27),
  html_url: `https://github.com/tester/repo/actions/runs/${id}`,
  run_number: id - 100,
  run_attempt: 1,
  workflow_id: wf.id,
  path: wf.path,
  actor: me,
  triggering_actor: me,
  ...over,
});
state.runs ??= [
  rawRun(103, WORKFLOWS[0], { head_branch: 'feature', display_title: 'Try a faster parser', status: 'in_progress', conclusion: null, created_at: ago(2), run_started_at: ago(2), updated_at: ago(1) }),
  rawRun(102, WORKFLOWS[0], { conclusion: 'failure', created_at: ago(20), run_started_at: ago(20), updated_at: ago(16) }),
  rawRun(101, WORKFLOWS[1], { event: 'workflow_dispatch', display_title: 'Deploy', actor: { login: 'someone' }, triggering_actor: { login: 'someone' }, created_at: ago(300), run_started_at: ago(300), updated_at: ago(295) }),
];
// A run started or started again here finishes by itself a little later.
for (const r of state.runs) {
  if (r.ends && Date.now() >= r.ends) Object.assign(r, { status: 'completed', conclusion: 'success', updated_at: new Date(r.ends).toISOString(), ends: undefined });
}
const run = (id) => state.runs.find((r) => r.id === Number(id)) ?? fail('HTTP 404: Not Found (https://api.github.com/repos/tester/repo/actions/runs)');
const jobsOf = (r) => {
  const failed = r.conclusion === 'failure';
  const done = r.status === 'completed';
  const step = (number, name, conclusion) => ({ number, name, status: done || number < 3 ? 'completed' : 'in_progress', conclusion: done || number < 3 ? conclusion : null, started_at: r.run_started_at, completed_at: done ? r.updated_at : null });
  return [
    { id: r.id * 10 + 1, name: 'lint', status: 'completed', conclusion: 'success', started_at: r.run_started_at, completed_at: r.run_started_at, html_url: `${r.html_url}/job/${r.id * 10 + 1}`, steps: [step(1, 'Set up job', 'success'), step(2, 'Run lint', 'success')] },
    {
      id: r.id * 10 + 2,
      name: 'test',
      status: r.status,
      conclusion: r.conclusion,
      started_at: r.run_started_at,
      completed_at: done ? r.updated_at : null,
      html_url: `${r.html_url}/job/${r.id * 10 + 2}`,
      steps: [step(1, 'Set up job', 'success'), step(2, 'Check out', 'success'), step(3, 'Run tests', failed ? 'failure' : r.conclusion), step(4, 'Upload report', failed ? 'skipped' : r.conclusion)],
    },
  ];
};
const apiPath = args.find((a) => a.startsWith('repos/{owner}/{repo}/'))?.slice('repos/{owner}/{repo}/'.length) ?? '';

const [group, verb] = args;
if (group === 'auth' && verb === 'status') {
  console.log('github.com\n  ✓ Logged in to github.com account tester (keyring)');
} else if (group === 'api' && args.includes('user/orgs')) {
  console.log('acme\nother-org');
} else if (group === 'issue' && verb === 'list') {
  const want = flag('--state') === 'closed' ? 'CLOSED' : 'OPEN';
  const all = flag('--state') === 'all';
  const search = (flag('--search') ?? '').toLowerCase();
  console.log(JSON.stringify(state.issues.filter((i) => (all || i.state === want) && i.title.toLowerCase().includes(search)).reverse()));
} else if (group === 'issue' && verb === 'edit') {
  const i = issue(args[2]);
  if (flag('--title') !== undefined) i.title = flag('--title');
  if (flag('--body') !== undefined) i.body = flag('--body');
  i.updatedAt = now();
  save();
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
} else if (group === 'api' && /^pulls\/\d+\/comments/.test(apiPath)) {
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
  if (flag('--job')) console.log(`test\tRun tests\tError: boom in job ${flag('--job')}`);
  else console.log(`test\tRun tests\tError: boom in run ${args[2]}`);
} else if (group === 'run' && verb === 'rerun') {
  const r = run(args[2]);
  if (r.status !== 'completed') fail(`run ${r.id} cannot be rerun; This workflow is already running`);
  Object.assign(r, { status: 'queued', conclusion: null, run_attempt: r.run_attempt + 1, updated_at: now(), run_started_at: now(), triggering_actor: me, rerun: args.includes('--failed') ? 'failed' : 'all', ends: Date.now() + 15_000 });
  save();
} else if (group === 'run' && verb === 'cancel') {
  const r = run(args[2]);
  if (r.status === 'completed') fail(`Cannot cancel a workflow run that is completed.`);
  Object.assign(r, { status: 'completed', conclusion: 'cancelled', updated_at: now(), ends: undefined });
  save();
} else if (group === 'workflow' && verb === 'run') {
  const wf = WORKFLOWS.find((w) => w.id === Number(args[2])) ?? fail(`could not find any workflows named ${args[2]}`);
  if (!wf.text.includes('workflow_dispatch')) fail(`could not create workflow dispatch event: HTTP 422: Workflow does not have 'workflow_dispatch' trigger`);
  const id = Math.max(...state.runs.map((r) => r.id)) + 1;
  state.runs.unshift(rawRun(id, wf, { display_title: wf.name, event: 'workflow_dispatch', head_branch: flag('--ref'), status: 'in_progress', conclusion: null, created_at: now(), run_started_at: now(), updated_at: now(), inputs: fields(), ends: Date.now() + 15_000 }));
  save();
} else if (group === 'api' && /^actions\/(workflows\/\d+\/)?runs$/.test(apiPath)) {
  const q = fields();
  const wf = Number(/workflows\/(\d+)/.exec(apiPath)?.[1] ?? 0);
  save();
  console.log(JSON.stringify({ workflow_runs: state.runs.filter((r) => (!q.branch || r.head_branch === q.branch) && (!wf || r.workflow_id === wf)) }));
} else if (group === 'api' && /^actions\/runs\/\d+$/.test(apiPath)) {
  console.log(JSON.stringify(run(apiPath.split('/')[2])));
} else if (group === 'api' && /^actions\/runs\/\d+\/jobs$/.test(apiPath)) {
  console.log(JSON.stringify({ jobs: jobsOf(run(apiPath.split('/')[2])) }));
} else if (group === 'api' && apiPath === 'actions/workflows') {
  console.log(JSON.stringify({ workflows: WORKFLOWS.map(({ text, ...w }) => w) }));
} else if (group === 'api' && apiPath.startsWith('contents/')) {
  const wf = WORKFLOWS.find((w) => w.path === decodeURIComponent(apiPath.slice('contents/'.length))) ?? fail('HTTP 404: Not Found');
  process.stdout.write(wf.text);
} else if (group === 'repo' && verb === 'create') {
  const name = args[2].split('/').pop();
  const bare = join(dir, `${name}.git`);
  if (existsSync(bare)) fail(`GraphQL: Name already exists on this account (createRepository)`);
  git('init', '--quiet', '--bare', bare);
  git('remote', 'add', flag('--remote') ?? 'origin', bare);
  if (args.includes('--push')) git('push', '--quiet', '--set-upstream', 'origin', 'HEAD');
  const owner = args[2].includes('/') ? args[2].split('/')[0] : 'tester';
  writeFileSync(join(dir, 'last-created'), `${owner}/${name}`);
  console.log(`https://github.com/${owner}/${name}`);
} else if (group === 'repo' && verb === 'clone') {
  const bare = join(dir, `${args[2].split('/').pop()}.git`);
  if (!existsSync(bare)) fail('GraphQL: Could not resolve to a Repository');
  git('clone', '--quiet', bare, args[3]);
} else {
  fail(`fake gh does not know: ${args.join(' ')}`);
}
