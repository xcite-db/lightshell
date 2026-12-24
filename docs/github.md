# GitHub

[← Back to the README](../README.md)

GitHub is reached through the GitHub command line tool, [`gh`](https://cli.github.com),
on the server: install it and run `gh auth login` once in a shell tab.
lightshell keeps no GitHub password or token of its own, and acts as whoever
`gh` is signed in as. Pushing and pulling use git itself, with the SSH key or
credential helper it is set up with; a key that needs a passphrase has to be
in an agent the server can reach, because there is nobody to type it.

- **New project** can make a new folder with a git repository and a
  repository on GitHub in one go, or clone one (`owner/name`, or an address).
- **Issues tabs** list the repository's issues, open or closed, with search.
  Read an issue and its comments, comment, close or reopen it, or write a new
  one. **Ask Claude to work on it** makes a branch named after the issue (in
  a new worktree, or in the checkout you are in) and opens a Claude tab with
  the request written out, for you to read and send.
- **Pull requests**, the other half of an Issues tab, lists them with their
  checks. Open one to read its description, reviews and the comments made on
  lines, see what it changes, and comment. **Merge pull request** merges it
  on GitHub as a merge commit, squashed or rebased (pull afterwards to have
  it here); **Check out here** switches the checkout to its branch; **Ask
  Claude to address the review** opens a Claude tab with the request drafted.
  Each check is listed; when one fails, **Show the failing log** prints what
  its GitHub Actions run printed, and **Ask Claude to fix the checks** drafts
  the request. While a project has an Issues tab, your open pull requests are
  looked at every two minutes, and the tab is marked when one was reviewed,
  its checks finished, or it was merged or closed.
- **Actions**, the third part of an Issues tab, lists the latest runs of the
  repository's GitHub Actions workflows: what each ran for, the workflow,
  branch, what set it off, who, when and how long it took. The list can be
  narrowed to one branch or one workflow. Open a run to see its jobs and
  their steps; a job that failed opens by itself, and **Its failing log**
  prints what its failing steps printed. **Re-run failed jobs**, **Re-run
  all jobs** and **Cancel run** ask first. **Ask an agent to fix this**
  drafts the request, with the end of the log, in an agent tab of the
  checkout that is on the run's branch; **Open workflow file** shows the
  workflow in a Files tab.
- **Run workflow…** starts a workflow that has a manual trigger
  (`workflow_dispatch`). Pick the workflow and the branch; the form asks for
  the inputs its file declares on that branch on GitHub (text, numbers,
  ticks and choices, with their defaults).
- While a project has an Issues tab, its runs are looked at every two
  minutes, and every twenty seconds while one you set off (by a push, or by
  hand) is going. When such a run finishes the tab is marked, with a
  notification if you asked for them. When the last runs on the branch you
  are on failed, the project gets a red ✗ in the sidebar and a chip beside
  the branch in the tab bar; the chip opens the run.
- **A branch named for an issue** (`issue-12-…`, as **Ask Claude to work on
  it** names them) stays tied to it: its Changes tab has a button to the
  issue and **+ Fixes #12** beside the commit message, a pull request opened
  from it says “Closes #12”, and the issue shows the branch or worktree, the
  Claude tabs there and the pull request.
- **File an issue**, in a Browser tab, starts one with the page's address and
  console errors. `gh` cannot attach pictures, so the screenshot is copied to
  your clipboard to paste into the issue on GitHub.
