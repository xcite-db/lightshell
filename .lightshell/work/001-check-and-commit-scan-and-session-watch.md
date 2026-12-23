---
title: Check and commit the scan and the session watch
status: todo
tags: work, release
plan: work-queue
created: 2026-12-23T20:05:30.000Z
---

The working tree holds finished-looking work that is not committed: two new files
(`server/src/workscan.ts`, `server/src/workwatch.ts`) and changes to 11 others (about 530
lines; `manager.ts`, `Work.tsx`, `protocol.ts`, `claude.ts`, the smoke test, the README).
It is three things:

- *Scan* and *Scan and fill the queue* on the Now page.
- What a session is seen doing (tool calls, changed files, failures), and the report an agent
  is asked for after `reportAfter` minutes without one (Claude by SDK hooks, others by one more message).
- Putting a session that is open already on a plan or an item.

To do: run `npm test` (the smoke test has new checks for these) and `npm run build`; try each
of the three in the browser, with a Claude tab and with a Codex or echo-agent tab; read the
diff once for leftovers; commit, in one commit or one per thing. `main` is also one commit
ahead of `origin/main` (556628c), so a push is due after.
