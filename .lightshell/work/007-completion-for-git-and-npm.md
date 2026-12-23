---
title: Shell tabs: complete git branches and npm scripts
status: todo
tags: shell
plan: gaps
created: 2026-12-23T20:05:30.000Z
---

"Not there yet" in `README.md`: per-program tab completion. `server/src/complete.ts`
completes commands and paths only.

To do: after `git checkout|switch|merge|rebase|branch -d` offer branches, after `npm run`
the scripts of the nearest `package.json`; made so that another program is a few lines more.
Add checks to `server/test/smoke.ts`.
