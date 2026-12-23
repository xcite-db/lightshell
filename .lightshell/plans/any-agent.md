---
title: The same for every agent
status: active
created: 2026-12-23T20:05:30.000Z
---

## What is wanted

lightshell knows agents only through `server/src/agents.ts`; Claude and Codex come with it.
Some things still assume Claude. They are to work with whichever agent a tab runs, and what
is specific to one agent is to stay as small as it can be.

## What is left

`README.md`, "Other agents" (its last paragraph, "Not shared yet") and "Codex tabs" ("What is
different") say it:

- Buttons in other tabs say "Claude" and open a tab of the first agent.
- Driving the Browser tab is wired up for Claude only.
- Commit messages are written by Claude, also in a project worked on with Codex.
- The tools for the work queue are given to Claude tabs only; other agents read and write the
  files, which the briefing tells them. That is by design, not a gap.

## Decided

- Agent tabs keep the type `claude` and their messages the names `claude…` in the protocol, for history's sake. Not to be renamed.
- No mode that skips every check, for any agent.
