#!/usr/bin/env node
// Brings lightshell up to date and starts it again. The server starts this as a program of
// its own (from a copy, so that replacing lightshell's files cannot pull it away under it),
// because the server cannot start its successor after it has stopped.
//
//   node updater.mjs job.json
//
// The job names the commands to run in order, where to write what they print, where to say
// how far it is, the server to wait for, and how to start the new one. The server keeps
// running through the commands: it stops only when all of them went well.

import { spawn } from 'node:child_process';
import { appendFileSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const job = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const say = (text) => appendFileSync(job.log, text);
const status = (s) => {
  writeFileSync(`${job.status}.tmp`, JSON.stringify({ ...s, id: job.id, what: job.what, at: Date.now() }));
  renameSync(`${job.status}.tmp`, job.status);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};
const kill = (pid, signal) => {
  try {
    process.kill(pid, signal);
  } catch {
    /* gone already */
  }
};

const run = (step) =>
  new Promise((resolve) => {
    say(`\n$ ${[step.cmd, ...step.args].join(' ')}\n`);
    const out = openSync(job.log, 'a');
    // npm is a .cmd file on Windows, which only a shell can start.
    const child = spawn(step.cmd, step.args, { cwd: step.cwd, stdio: ['ignore', out, out], shell: process.platform === 'win32', windowsHide: true });
    child.on('error', (err) => {
      say(`${err.message}\n`);
      resolve(127);
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });

try {
  for (const [n, step] of job.steps.entries()) {
    status({ state: 'running', step: step.label, n: n + 1, of: job.steps.length });
    const code = await run(step);
    if (code !== 0) {
      say(`\n${step.label} failed (exit ${code}). Nothing was restarted.\n`);
      status({ state: 'failed', step: step.label, text: `${step.label} failed. lightshell was not restarted and runs as before.` });
      process.exit(1);
    }
  }
  status({ state: 'restarting' });
  say('\nRestarting lightshell.\n');
  // Under systemd and the like the server leaves, and whoever started it starts it again.
  if (job.supervised) process.exit(0);

  // The server stops by itself when it reads the line above; make sure of it.
  for (let waited = 0; alive(job.pid); waited += 250) {
    if (waited === 8000) kill(job.pid, 'SIGTERM');
    if (waited >= 25_000) kill(job.pid, 'SIGKILL');
    if (waited >= 30_000) throw new Error('The running lightshell did not stop.');
    await sleep(250);
  }
  const out = openSync(job.serverLog, 'a');
  const next = spawn(job.start.cmd, job.start.args, { cwd: job.start.cwd, stdio: ['ignore', out, out], detached: true, windowsHide: true });
  let ended;
  next.on('error', (err) => (ended = err.message));
  next.on('exit', (code) => (ended = `it stopped with exit code ${code}`));
  next.unref();
  await sleep(6000);
  if (ended !== undefined) throw new Error(`The new lightshell did not stay up: ${ended}. What it printed is in ${job.serverLog}`);
  process.exit(0);
} catch (err) {
  say(`\n${err.message}\n`);
  status({ state: 'failed', step: 'Restart', text: err.message, down: true });
  process.exit(1);
}
