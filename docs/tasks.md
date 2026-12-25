# Tasks: the dashboard, the queue and the plans

[← Back to the README](../README.md)

A new project opens with its Tasks tab. It shows what is being done in the
project, what comes next and the plans it belongs to, for you and for the
agents. It has three views: **Overview**, **Board** and **Plans**. An item
opens in a panel beside the view it was picked in (Escape closes it), and so do
the **Settings**. The box at the top adds an item from anywhere, to the plan
that is open if one is.

- **One language for the graphics.** A status has one colour and one shape
  everywhere: a ring for *to do*, a dot in a ring for *doing*, a diamond for
  *to review*, a tick for *done*. A large ring is one thing cut into its parts:
  an item into its steps, a plan into its items. A line is a plan, with its
  items as the stations: how far it is, what it is at and what is left. Point
  at any part to read what it is.

- **Everything is a file.** An item is
  `.lightshell/work/012-fix-the-login-redirect.md` in the project's folder: a
  short heading (title, status, tags, plan) and Markdown below it. A plan is
  `.lightshell/plans/portability.md`. The files are the queue; nothing about it
  is kept anywhere else. Edit them in any editor, keep them in git, read them
  without lightshell. Lines of the heading that lightshell does not know are
  left as they are.
- **Overview: the project's front page.** At the top, in one place: a sentence
  on how it is going; tiles for the code (branch, what is to commit, push and
  pull), the checks on GitHub, the tests and the tasks, each opening the tab
  that deals with it; and a box for what you want done. **Start now** (Enter)
  opens a new session and sends it what you typed; **Add to the queue** keeps
  it for later (`#tag` and `!high` in the first line work as on the board, the
  lines below it are the details). While another session is changing files in
  the project's folder, the box offers the new one a worktree of its own.
- **Waiting for you** lists everything that goes no further without you, the
  most urgent first: a session that stopped for an approval or a question, a
  merge to finish, failing checks on GitHub, tests that failed here, a published
  app that is down or whose functions fail, and work to review. Each has the button that deals with it.
- **What is going on.** Below that are the cards of what an agent is working on
  at this moment, whatever the statuses say: each item whose session is in a
  turn (how many of its steps are done, the step it is on, where things stand
  in a sentence, any problem it ran into), and each agent tab that is working
  without having been given an item. Items marked as being done whose session
  is idle or closed are listed apart, as *started, nobody on it now*. Then
  every active plan as a line, the idle sessions with what each said last, the
  latest commits, what comes next, the tests, what happened last, and, once the
  queue is three days old, how many items were added and finished over time.
  A new project has ways to open a shell, the files or the git changes, and to
  fill the queue from what the project holds.
- **Progress is written in the item.** Under `## Progress`: a task list
  (`- [x] done`, `- [ ] not yet`) for the steps, lines that start with
  `- Problem:` for trouble, and plain text for where things stand. Whoever does
  the work keeps it up to date; the page reads it. An agent tab shows the same
  in a strip at its top: the plan, the item, the bar and the current step.
  A step once recorded as finished stays in the list, in its place and its
  words, even when a later report of the agent leaves it out or sums it up;
  the steps still to do are the agent's plan and can change.
- **Seen, not only said.** Every agent reports its tool calls to lightshell,
  so an item being worked on also shows what its session is seen doing in the
  turn: what it was asked, what it last said in the conversation, its last few
  calls, how many there were, which files it changed and what failed.
  This costs nothing and needs nothing from the agent.
- **Moving or stuck?** A card of work under way answers what "how are you
  doing?" asks. Its steps are the parts and milestones of the work, with the
  one it is on marked; a problem line says what is holding it up, what was
  tried and what is tried next. Beside what the agent wrote, lightshell shows
  what it measured itself: how long the work has been on the same step, how
  long a problem has been open, a command run again and again in the turn
  (and how often it failed), and how long no file has changed. *Ask how it
  is going* has a working Claude record all of that now, at its next step,
  without stopping. A long turn that changes no file (a hunt for a bug)
  gets its item after a dozen tool calls.
- **Asked when it says nothing.** An agent is asked to record where its item
  stands at three moments: when it begins (half a minute into the work, with
  nothing recorded yet), when a turn that changed things ends with steps still
  open or nothing recorded, and after it has worked for a while (five minutes
  of work unless you set otherwise) since the last record. Not per step: a
  report costs a round of the model. Claude is told in the middle of a long turn, and held once at
  the end of one, by hooks of its SDK. Any other agent gets one more message
  when its turn is over; neither that message nor the answer is in the
  conversation, and the answer is written to the item. Turn it off, or change
  the minutes, under Settings (`"report": false`, `"reportAfter": 10` in
  `.lightshell/settings.json`).
- **Board.** Every item is a card. Type what is to be done and press Enter; words that start with
  `#` become tags, and `!high` or `!low` sets its priority. The
  columns are the statuses, the plans or the tags, narrowed to one tag or
  priority if you like. Drag a card to another column to give it that status or
  plan, and up or down in *To do* to change its place in the queue. Items of high priority come
  first and those of low priority last (`priority: high` in the file); the
  arrows move an item among those of its status and priority.
- **Send next, run all.** At its foot, the board names the next item to
  do of what is shown and sends work to the session you pick, an open one or a
  new one. *Send next* gives it that item and sends it at once. *Run all* has
  it work through every item that matches, one after the other, without anyone
  sending them: each is sent when the agent ends its answer with `ITEM DONE`,
  and the run waits for you when it says `ITEM BLOCKED: why`, ends a turn
  without either (it may be asking something), or is stopped. Answer it in its
  tab and the run goes on by itself, or skip to the next item. *send from
  here* on a tag or plan group narrows both to that group. With *commit each*
  the agent commits each item's work (it never pushes); without, the changes
  pile up for you to look at. The session's own permission mode applies. A
  run is kept across a restart of lightshell. An issue can be put in the queue from
  the Issues tab.
- **Plans.** A project usually has several lines of work going (portability,
  speed, a new feature). Each gets a plan: a document saying what is wanted,
  and the items that get it there, in order. A plan is active, paused or done.
- **Sessions pass, plans stay.** A session can be started on a plan or on an
  item at any time: a tab of the agent you pick opens with a briefing built
  from the files (the plan, what is done, the progress and problems of what is
  under way, what comes next, and where to keep the progress written). So a
  session can be closed or cleared when its context is spent, and the next one
  carries on from the files. A tab shows which plan it is on. A session that
  is open already, from before the project had a queue or one that drifted to
  other work, can be put on a plan or said to be the one doing an item, without
  being sent anything.
- **Giving an item to an agent.** In a new worktree on a branch of its own
  (`work-12-fix-the-login-redirect`), or in the project's folder. Nothing is
  sent until you send it. The words are the same for every agent.
- **Reviewing.** An item that waits *to review* opens with a review block:
  the files that differ between where its work started and its checkout now
  (committed or not; the queue's own files left out), *See the changes*,
  which opens exactly that difference in a Changes tab, and the session to
  read what the agent said. For a [backend](xcitedb.md) it also says which
  functions and rules changed, and checks who can do what. Then *Accept: done*, or *Send back* with what is
  still wanted: the item is being done again and its session gets your words
  as a message; with the session closed, the item goes back in the queue with
  your note in its log. In a checkout shared by several items the difference
  holds what all of them changed since this one started.
- **Status follows what happened, not what an agent says.** Giving an item
  makes it *doing*. When the agent's turn ends, the item gets a line saying
  what the turn left (commits, changed files) and, if it left anything, waits
  *to review*. When its commits are in the default branch it is *done*. You can
  set any status by hand; where that disagrees with git (marked done with
  nothing merged), the item says so.
- **Tests.** Say once which command runs the project's tests (it is found for
  npm, cargo, go, make and pytest projects); it is kept in
  `.lightshell/settings.json`. Run it from the Overview or from an item, in the
  project's folder or in the worktree where the work is. The last result is
  kept per checkout: passed or failed, when, at which commit, what it printed,
  and whether the checkout has changed since. Items being worked on in that
  checkout get a line about each run.
- **A project that was not built this way.** *Look for task lists*, under
  Settings (and on the Overview while the queue is empty), looks
  through the repository for documents that hold task lists or call themselves
  a plan, roadmap or to-do list, and counts the TODO and FIXME comments.
  Looking changes nothing. Each document can be brought in as a plan, with an
  item for each of its open tasks; bringing it in again later adds only what is
  new. For what takes reading and judgement (the history, half-done branches,
  which TODOs are real work), *Scan and fill the queue* opens a session of the
  agent you pick with that request written out.
- **Asking is queueing.** The queue is not only what was formally put in it:
  asking an agent in its tab to do something is queueing it. An agent that is
  asked for work that changes the project makes an item for it and takes it
  before it starts, or takes up again the item the request carries on with.
  Should it not, lightshell does: when a session with no item being done
  writes its first file of the project in a turn, an item is made from what
  you asked and given to that session. A question that is only answered makes
  no item.
- **What is agreed in a session reaches the queue.** A plan you approve in a
  Claude tab (its *Plan only* mode) is saved as a plan of the project, the tab
  is put on it, and Claude is told to add its steps as items and to take each
  as it comes to it; approving a revised plan in the same tab writes over that
  plan. Agents are also told to add what you and they settle on for later as
  items, and can write a plan down themselves. Loose ideas nobody agreed to
  are not added. A project needs no queue for this: the first plan or item
  written in a session starts one.
- **Something broken along the way.** A failing test or a bug an agent
  notices is one of three kinds. What its own change broke is part of its
  work: it fixes it. What it did not cause but belongs to the item (the item
  cannot be finished or checked without it, or it is in the code the item is
  about) it fixes as part of the item too, as a step in the item's progress;
  when that would be large or is yours to decide, it adds an item of high
  priority and says its own item waits for it. For what has nothing to do
  with the item, Settings say what happens (`"found": "fix"` in
  `.lightshell/settings.json`): *add it to the queue and carry on* (the
  default), or *fix it right away when it is small*, in which case the fix is
  an item of its own that the agent adds and takes, so it shows as being
  done while it is at it. An item an agent adds says which session added it
  and while at what, and what agents added in the last day is listed on the
  Overview as *Found along the way*.
- **For the agents.** Claude tabs in a project that has a queue get tools for
  it: list the queue and the plans, read the briefing of a plan or item, write
  down progress, add a note, add an item (for work found along the way that
  is out of scope), and take an item: told in its tab to "do the next one" or
  to work on something that is in the queue, an agent takes the item first, so
  it shows as being done by that session. An agent that records progress on an
  item nobody has takes it the same way. Any other agent does the same by reading and writing the
  files; the briefing tells it how.

The queue belongs to the project, not to a branch: it is read from the
project's own folder, also for work that goes on in a worktree.

## Keeping the queue on GitHub too

For a project on GitHub, Settings can turn on *Keep the items and plans as
GitHub issues too* (`"github": { "mirror": true }` in
`.lightshell/settings.json`). It is off unless you turn it on, and turning it
on says how many issues it will open.

- Each open item and each plan gets one issue: its title, its text, its
  progress as a task list; a plan's issue lists its items. Changes to the files
  reach the issues within a minute.
- Finishing an item closes its issue. Closing an issue on GitHub finishes the
  item, and reopening it puts the item back in the queue. Nothing else is taken
  from GitHub: the files stay what the queue is.
- An issue that was there before its item (one put in the queue from the
  Issues tab) keeps its own words; only open or closed is shared.
- Agents never write to GitHub themselves. They add to the queue, and the
  queue is mirrored.
- A commit message drafted for work on an item's branch names its issue.

With the files in git and the issues on GitHub, others who clone the project
see the same plans, queue and progress, with or without lightshell.
