---
title: Have commit messages written by the project's agent, not always Claude
status: todo
tags: agents, git
plan: any-agent
created: 2026-12-23T20:05:30.000Z
---

`README.md`, "Codex tabs": "Commit messages are still written by Claude." An agent may offer
single questions (`ask?` in `server/src/agents.ts:156`); `server/src/suggest.ts` uses
Claude's. Codex (`server/src/codex.ts`) has none.

To do: give Codex an `ask` (one `codex exec` run, read only, no thread kept), and have
`suggest.ts` take the agent whose turns made the changes, or the first that can answer.
Where no agent can, the button is not shown. A server without Claude signed in must still
get a message drafted when Codex is there.
