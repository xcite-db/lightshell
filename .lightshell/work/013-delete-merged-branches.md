---
title: Delete the branches that are merged
status: todo
tags: chore
created: 2026-12-23T20:05:30.000Z
---

Every branch is merged into `main`; none holds work. Left over: local `github-integration`
and `per-network-lan-access`; on origin `license-readme-meters`, `per-network-lan-access`,
`subagents-sidebar`, `subagents-worktrees-tabs`. Check with `git branch -a --merged main`
and delete them. Deleting on origin is for the user to say yes to.
