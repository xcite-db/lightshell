---
title: Shell tabs: bring back environment variables after a restart
status: todo
tags: shell
plan: gaps
created: 2026-12-23T20:05:30.000Z
---

"Not there yet" in `README.md`: the working directory is restored after the server restarts,
variables set with `export` are not.

Where: `server/src/shell.ts` (the shell-integration markers already report the directory),
`server/src/store.ts`. To settle first: what to keep (only what differs from the shell's
starting environment), and that values may be secrets, which now would be written to the
database. Say in the item what was chosen before building it.
