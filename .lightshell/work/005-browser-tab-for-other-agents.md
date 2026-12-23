---
title: Let agents other than Claude drive the Browser tab
status: todo
tags: agents, browser
plan: any-agent
created: 2026-12-23T20:05:30.000Z
---

`README.md`, "Other agents": driving the Browser tab is wired up for Claude only; an agent is
handed the page (`browser()` in `server/src/agents.ts:127`) and has to offer it to its program
itself. Claude gets it as SDK tools (`server/src/browsertools.ts`).

To do: offer the same tools in a way any program can use, most likely a small MCP server that
lightshell runs per tab, and give it to Codex through its configuration. First find out
whether `codex exec` takes MCP servers per run and whether its sandbox lets it reach one on
localhost; if not, write down what stands in the way in the plan and stop there.
