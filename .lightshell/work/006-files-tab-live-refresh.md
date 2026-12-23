---
title: Files tabs: show changes to files as they happen
status: todo
tags: files
plan: gaps
created: 2026-12-23T20:05:30.000Z
---

"Not there yet" in `README.md`: live refresh when files change. With agents changing files
all the time, a listing or a preview that is out of date is the gap felt most.

Where: `server/src/files.ts` (listings, contents), `web/src/Files.tsx`. Watch only the folders
and the file that some browser has open, stop watching when none has; do not touch a file that
is being edited in the page beyond saying it changed on disk. Mind Windows and macOS (the
smoke test runs on Linux and Windows).
