---
title: Why the work tab always show "files changed" as 0?
status: review
created: 2026-12-24T04:12:09.244Z
updated: 2026-12-24T04:17:26.163Z
tab: 872b7eedbd
branch: main
base: b6c7249c877cdc4c6e9773763a0cdbdfbce7719b
---

Why the work tab always show "files changed" as 0?

## Progress

Finished: files changed by shell commands are now counted from what git shows; the smoke suite passes with a new check. Not committed, and live only after Build.

- [x] Read how the count is made (server watch, Work tab)
- [x] Find why it stays at 0 in real sessions
- [x] Fix the count and check it

## Log

- 2026-12-23 22:12 — Made from what was asked in the tab “claude 2”.
- 2026-12-23 22:12 — Given to Claude in the tab “claude 2”, on the branch main.
- 2026-12-23 22:17 — Claude ended its turn: 8 changed files not committed.
