---
title: Changes tabs: stage parts of a file
status: todo
tags: git
plan: gaps
created: 2026-12-23T20:05:30.000Z
---

"Not there yet" in `README.md`. Today a file is committed whole.

Where: `server/src/git.ts`, `web/src/Changes.tsx`. Per hunk first (`git apply --cached` of
the chosen hunks); per line can wait. A bigger item than the others here: if it does not fit
a session, stop after hunks work and say so in the progress.
