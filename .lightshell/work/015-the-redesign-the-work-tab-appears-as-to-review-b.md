---
title: The "redesign the work tab" appears as "to review". But how do I review? Is there a way t…
status: done
created: 2026-12-24T03:08:34.606Z
updated: 2026-12-24T03:30:10.753Z
tab: 872b7eedbd
branch: main
base: 595a31d0610d1a5d6c36f79cf16533df5dd29695
---

The "redesign the work tab" appears as "to review". But how do I review? Is there a way to review in the work tab?

## Progress

Finished: tests pass, review block seen working in a browser. The last fix (queue files left out of the diff, the label) is covered by the tests but was not looked at again in the browser. Uncommitted; needs Build.

- [x] Server: review (what an item changed) and send-back requests
- [x] Review block in the item panel: files, See the changes, Accept, Send back
- [x] Review button on the waiting list; smoke checks
- [x] Look at it in a browser on a throwaway server
- [x] Leave the queue's own files out of the diff; label it as the item's work
- [x] README note; stop test servers

## Log

- 2026-12-23 21:08 — Made from what was asked in the tab “claude 2”.
- 2026-12-23 21:08 — Given to Claude in the tab “claude 2”, on the branch main.
- 2026-12-23 21:11 — Claude ended its turn: 13 changed files not committed.
- 2026-12-23 21:30 — Its commits are in the default branch.
