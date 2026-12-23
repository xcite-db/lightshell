---
title: Write down what the testing and debugging helpers are to be
status: todo
tags: work, design
plan: work-queue
created: 2026-12-23T20:05:30.000Z
---

The part of the plan that is not begun. Today there is one thing: a test command per project,
run from the Now page or an item, its last result kept per checkout (`server/src/worktest.ts`).

To do: write into the plan `work-queue` what is wanted beyond that, and cut it into items.
Things to settle: more than one command (unit, integration, a part of the tests); starting
the project's own server for a test and showing it in a Browser tab; handing a failed run
(or a failed Actions run, `web/src/Runs.tsx`) to an agent with what it printed; what CI says
as part of an item's status. Keep to what works for any agent and needs no XCiteDB.

This is a design item: no code. Ask the user where the choice is theirs.
