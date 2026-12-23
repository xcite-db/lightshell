---
title: Work queue and agent workflow
status: active
created: 2026-12-23T20:05:30.000Z
---

## What is wanted

Support for working with coding agents beyond what the agents themselves give: plans, how a
plan stands against what was built, a queue of things to do grouped by topic, and help with
testing and debugging. The same for every agent wherever that is possible.

## What was decided

- The queue and the plans are plain files in the project (`.lightshell/work`, `.lightshell/plans`);
  the Work tab is a view of them. Nothing about them is kept elsewhere.
- Status follows what happened (commits, changed files, merges, test runs), not what an agent says.
- Agents never write to GitHub themselves; the queue is mirrored when the mirror is on.
- A report on progress is asked for seldom (after minutes of work, not per step): it costs a round of the model.

## Where it stands

- In the repository: queue, plans, briefings, giving an item to an agent, test runs, the GitHub
  mirror (commit 556628c).
- In the working tree, not committed: *Scan* (`server/src/workscan.ts`), what a session is seen
  doing and the report it is asked for (`server/src/workwatch.ts`), putting an open session on
  a plan or item.
- Not begun: helpers for integration testing and debugging.

## More

- `README.md`, "Work tabs" and "Keeping the queue on GitHub too".
- The comments at the top of `server/src/work.ts`, `workscan.ts`, `workwatch.ts`, `mirror.ts`, `worktest.ts`.
