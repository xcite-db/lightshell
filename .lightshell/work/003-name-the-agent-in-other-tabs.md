---
title: Name the right agent in other tabs, and open a tab of it
status: todo
tags: agents, ui
plan: any-agent
created: 2026-12-23T20:05:30.000Z
---

`README.md`, "Other agents": buttons in other tabs still say "Claude" and open a tab of the
first agent when no agent tab is open in the checkout.

Where: `web/src/hub.ts` (how one tab asks something of another; `agentName` is there and is
set in `web/src/App.tsx:1662`), and the places that have the word written out, for example
"Claude's turn" in `web/src/Changes.tsx:976` and `:1196`; look through `Issues.tsx`,
`Pulls.tsx`, `Runs.tsx` and `Files.tsx` for the rest.

Wanted: the button names the agent that will get the request (the agent of the tab open in
the checkout); with no agent tab open and more than one agent on the server, the person picks,
as the Work tab does (`web/src/Work.tsx:450`), and the pick is remembered. Then take the
sentence out of the README.
