# Guide to the tabs

[← Back to the README](../README.md)

GitHub, the Tasks tab and the agent tabs have pages of their own:
[GitHub](github.md), [Tasks](tasks.md), [Claude and other agents](agents.md).

## Projects and tabs

A project is a folder on the server with its own row of tabs. Drag a tab to
move it along the row; the order is kept. Closing a tab asks first only when
something would be lost with it: a history, a running program, or text that was
not saved or sent. Tabs that are in a worktree stand
together, after the project's own. **New project** takes a folder that
exists, makes a new one (with a git repository, and one on GitHub, if you
like), or clones a repository; see [GitHub](github.md). It can also connect
the project to [XCiteDB](xcitedb.md), if you want a database for it.

In the project list, a project shows ● when it has changes to commit, and
↑ and ↓ with the number of commits to push and pull.

**✎** on a project changes its folder. *Rename folder* renames or moves the
folder on disk (within one disk) and the project follows; *Use another*
points the project at a folder that is already there, for one you moved
yourself. Tabs stay at the same place inside the folder, shells start again
there, and git worktrees inside it are mended. No tab may be working at the
time. A Claude conversation is carried along by copying Claude Code's record
of it to where the new path is looked for; if it cannot be resumed, what was
said stays on screen and the next message starts afresh.

**⤓** on a project archives it: it leaves the project list, and the server
stops its shells, agents, browser pages and screen and holds nothing of it in
memory. Its tabs stay in the store with their order, folders, histories and
conversations. **Archived** below the list shows the projects put away;
*Restore* brings one back where it was, and its tabs pick up as after a
restart of the server: shells start again in their folders, and an agent
carries its conversation on with the next message. A project is not archived
while an agent in it is working; for other running commands you are asked
first. Files on disk are not touched.

**Ctrl+K** (or ⌕ beside the tabs) opens a box to type a few letters of a tab
in any project, a file or a branch of this one, one of its open issues, or a
function, rule or setting of its [backend](xcitedb.md#the-backend-tab), and go
there.

### Tabs working together

- **Comment on changes, and send the comments to Claude.** In a Changes tab,
  click a line of a difference and write what should change there. The
  comments collect above the difference; **Send to Claude** writes them, with
  file and line, into the message box of the Claude tab working in that
  checkout (a new one when there is none).
- **Review a turn.** When a Claude turn changed files, its last line has
  **Review the changed files**: the Changes tab opens on what that turn
  changed, apart from what was already uncommitted before it.
- **A warning before pulling the rug.** Switching branch, pulling, stashing,
  discarding, merging or checking out a pull request in a checkout where a
  Claude tab is in the middle of a turn asks first.
- **Ask Claude to fix**, on a failed command in a shell tab, on a pull
  request's failing checks, **Fix this** on what failed on a page or in the
  backend, and **Send to Claude** in a Browser tab (a screenshot and the page's
  console errors). Long details go along as a chip: click it to read them.
- Whatever is handed to Claude is written into its message box and not sent:
  you read it, add to it, and send it.

### Worktrees

In a project that is a git repository, the **Worktrees** menu beside the tabs
lists the repository's worktrees: other checkouts of it, each on its own
branch, so separate pieces of work do not get in each other's way.

- **Create** makes a worktree for a branch name in
  `.claude/worktrees/<name>` inside the project, where Claude Code keeps its
  own. A new branch starts at the current commit; an existing branch is checked
  out as it is.
- Each one shows its uncommitted files, the commits that are not in the default
  branch yet, and the agent tabs working in it; those that did earlier are
  greyed, with when that was. Click a tab's name to go to it.
- **Changes** shows what is in that checkout. **+ Shell**, **+ Claude** and
  **+ Files** open a tab in it. Such a tab stands under the worktree's name.
- **Finish…**, in a worktree's Changes tab, is for when its work is in the
  default branch (its pull request was merged, or you merged it): it removes
  the worktree, closes the tabs opened in it, deletes the branch here and on
  the remote, and pulls the default branch. An agent that went there from
  another folder keeps its tab. It asks again before losing commits that are
  nowhere else.
- **Remove** deletes the worktree's folder and keeps the branch and its
  commits. Tabs open in it go back to the project folder. A worktree with
  uncommitted changes is removed only after a second confirmation.

A tab says where it works. The chip in the tab bar (`⑂ branch ●3 in folder`)
is about the checkout of the tab on screen, and tabs in a worktree stand
together under its branch. A tab also follows its agent: one that goes to work
in another worktree by itself is shown as being there. That is told from the
files it writes and from its shell commands (`cd ../other && make`,
`git -C …`): a file written there is enough, of commands it takes three of the
last five, so a look at another checkout does not move it.

## Shell tabs

Each command is a block with its output, exit status and duration; the tab
keeps its history and working directory across restarts.

- **Tab** completes the word at the cursor: program names for the first word
  of a command, file and folder names elsewhere. Several matches fill in what
  they share and are listed above the line. It does not know per-program
  completions such as git branches.
- **Full-screen programs** (`vim`, `nano`, `htop`, `less`, `man` through
  `less`) take over the tab with a real terminal while they run, and the tab
  returns to blocks when they exit. What they draw is not kept in history.
  `PAGER` is still `cat`, so `git log` prints into the block; run
  `git log | less` when you want paging.
- While a command runs, the line at the bottom sends input to it; Ctrl+C
  stops it and Ctrl+D ends input.
- **Passwords**: when the running command turns the terminal's echo off, as
  `sudo`, `ssh` and `git` do to ask for a password, the line at the bottom
  becomes a field whose typing is hidden. It is not kept in the tab's draft
  or history. Password windows on the server's own desktop (`SSH_ASKPASS`
  and the like) are switched off in shell tabs, so the question always comes
  in the tab, where someone at another computer can answer it.
- **Programs that read single keys** (`ssh` to another machine, `python`,
  `mysql`, a nested shell, menus moved through with arrow keys) get a real
  terminal in the tab as soon as they start reading that way, and keep it
  until they end. Every key goes straight to the program, so over `ssh` the
  other machine's own Tab completion, command history, Ctrl keys and
  password prompts work as in any terminal, and so do `vim` or `less`
  there. When the program ends the tab is blocks again, with what was
  printed kept in the command's block. **⌨ type straight into it**, above
  the line while a command runs, does the same by hand. lightshell asks the
  terminal itself (`stty`) how the program reads, which Windows cannot
  answer: there, a password is recognised by its prompt, and the terminal
  is opened by hand.

## Changes tabs

A Changes tab shows what git says has changed in the project since the last
commit, and has the buttons for what you do with git every day. It refreshes by itself
while it is open, so you can watch what a command or Claude is changing.

When the repository has worktrees or more branches, a row at the top shows all
of them: each checkout with its uncommitted files (●), its commits that are not
in the default branch (+), and the agents working in it; then the branches that
are not checked out anywhere. Pick a checkout and the tab turns to it. Pick a
branch to read what it adds to the default branch, by file or by commit;
**Not in main** does that for the checkout you are in.
When the folder a tab shows is deleted, the tab goes back to the project's folder
and says so.

- **Changed files** are listed at the left; pick one to see its differences.
  Write a message and press **Commit** (Ctrl+Enter). Untick a file to leave
  it out. **Commit and push** does both. **✳ Write message** has Claude
  write the message into the box for you to edit; it gets text and no tools,
  and commits nothing. Besides the ticked changes it is given why they were
  made, as far as lightshell knows: the issue, when the branch is named
  `issue-N-…` (a `Fixes #N` line is added too), and what Claude was asked,
  with its closing words, in the Claude tabs whose turns changed these files
  since the last commit.
- With **auto** ticked (it is at first), the message is written by itself
  when you open the tab with changes and an empty box. Each message is a
  small request to Claude, so it is not written again while the changes stay
  the same, nor while Claude is still working in the checkout. A message you
  typed or edited is never replaced; one you left untouched is written anew
  when the changes are different on your next visit.
- **Discard**, above a file's differences, throws its changes away and goes
  back to the last commit (a new file is deleted). **Stash** puts all
  uncommitted changes aside and leaves the checkout clean; **Unstash** brings
  them back.
- **History** lists the branch's commits, with ↑ on those not pushed yet;
  **History** on a file in a Files tab lists only the commits that changed it.
  Pick one to read its message and what it changed.
- **The branch button** lists the branches; pick one to switch to it. Type a
  name that does not exist to create it, as a branch here or as a worktree
  the tab then turns to. **Delete** removes a branch; one marked
  *merged* has all its commits in the default branch and is deleted on the
  remote too, any other is deleted only after a warning and only here.
- **Fetch**, **Pull** and **Push** show how many commits are waiting each way
  (↓ to pull, ↑ to push). While a Changes tab or the project is on screen,
  lightshell asks the remote for news every few minutes, so the counts are
  true; set `LIGHTSHELL_NO_FETCH=1` to stop that. A push never forces. When
  both sides have new commits, Pull asks whether to merge or rebase.
- **Merge into main** adds the branch's commits to the default branch on this
  computer, wherever that branch is checked out. If the two conflict, nothing
  is merged; **Update from main** brings the conflict into your branch, where
  you settle the files marked **U** and commit, or **Abort merge**. **Ask
  Claude to resolve** opens a Claude tab there with the request written out.
  After a merge that left you on the default branch, the note offers to
  delete the merged branch.
- **Open pull request** pushes the branch and opens one on GitHub; afterwards
  the bar links to it and says whether its checks pass.
- **Publish to GitHub** appears when the repository has no remote: it makes a
  private or public repository on GitHub and pushes to it, or connects to one
  that exists. A folder that is not a repository yet gets **Start a git
  repository here**.

The chip beside the tabs (`⑂ main ●3 ↑1 ↓2`) shows the same for the project's
folder at all times: branch, files not committed, commits to push and to
pull. Click it to open the Changes tab.

## Files tabs

A Files tab lists a folder on the server and previews the file you choose:
images, video, audio, plain text, Markdown (rendered or as source) and HTML
(rendered or as source). Text previews show the first 512 KB. The tab
remembers its folder and file.

The list has a clickable path, a name filter, and sorting by name, size or date.
The Size and Modified columns can be made wider or narrower by dragging the line
at their left edge (double-click puts one back). Modified appears when the list
is wide enough, and shows the time as well as the day when the column has room.
Arrow keys move through it, Enter opens, Backspace goes up a folder. Drag the
divider between the list and the preview to resize them (double-click resets);
the project list on the left resizes the same way.

In a git repository, files with uncommitted changes carry git's mark (M, N for
new) and folders that contain some a ●. The preview of such a file has **Show
changes**, and **History** opens the Changes tab on the commits that changed it.

Text, Markdown and HTML files have an **Edit** button. Ctrl+S saves; Markdown
shows a live rendered preview beside the text. Line endings and a byte-order
mark are kept as they were. If the file changed on disk while you were editing,
the save stops and asks before overwriting. Files over 2 MB, or not UTF-8, open
for viewing only.

**New file**, **New folder** and **Upload** act on the folder shown; files
can also be dropped on the list. Each row has **Rename** and **Delete** (shown
on hover). Delete removes a folder with everything in it and cannot be undone,
so it asks first. An upload does not replace an existing file.

A file that is a program (marked executable, or a script such as `.sh`, `.py`
or `.js`) also has **▶ Run**. It shows the command first, to change or add
arguments to, and on **Run** runs it in that folder, in a shell tab named
“run”. The same tab serves the next run; a second one is opened only while
something is still running in the first.

File paths in shell output and in Claude's replies are links: click one to open
it in the project's Files tab (one is made if needed), with its preview. Paths
may be relative to the command's folder, carry a `:line` suffix, or be bare
names printed by a command such as `ls some/dir`. Tool calls that touch a file
get an "Open file" link. The server checks that the path exists, so text that
only looks like a path just reports that nothing was found.

The other tabs are linked the same way:

- **Web addresses** in shell output, Claude's replies and Markdown previews
  open in the project's Browser tab (one is made if needed). Ctrl+click or
  middle-click opens the address in a new window of your own browser instead.
- **Commands** in Claude's replies and Markdown previews go to a shell tab's
  command line: a code block of commands gets an "Open in shell" button, and
  inline code that reads as a command, such as `npm run build`, can be
  clicked. The command is not run; it waits for Enter. It goes to a shell tab
  that is not running anything, preferably one in the same folder, and to a
  new shell tab when all are busy. In a block with `$ ` prompts only the
  prompted lines are taken.

File contents are served from `/fs/<ticket>/...`, where the ticket is a random
name for one folder that is only handed out over the authenticated WebSocket
and is forgotten when the server stops. Every such response is sent with
`Content-Security-Policy: sandbox`, so an HTML file from disk can run its
scripts but cannot reach lightshell's access token. Anyone who can sign in to
lightshell can read every file the server's user can read; the shell tabs
already allow that.

## Browser tabs

A Browser tab shows a web page that runs in a browser **on the server**, with
your mouse and keyboard passed through. Because it runs there, `localhost` in
it is the development machine: type `localhost:3000` to open the app you are
working on, from whichever computer you are sitting at.

When something on the page goes wrong (an error in its code, a request that
fails), a red pill beside the address says so. Click it to read what happened
and to hand it to an agent. With [XCiteDB](xcitedb.md), the page can also be
shown as a test person.

Claude and Codex tabs in the same project can drive that page. They get tools to open
an address, read the page (text plus a numbered list of what can be clicked),
click, type, press keys, scroll, run JavaScript, read the console and the
problems, and take a screenshot. An agent uses the project's first Browser tab and makes one if there is
none, so you can watch what it does and take over at any point. Looking at the
page needs no approval; Claude asks before actions like for any other tool.

- The server needs Chrome, Chromium or Edge installed. It is found
  automatically; set `LIGHTSHELL_BROWSER` to its program file otherwise, and
  `LIGHTSHELL_BROWSER_ARGS` for extra options (for example `--no-sandbox` in
  some containers). The browser starts with the first Browser tab and stops
  when the last one closes.
- It keeps its own profile (cookies, sign-ins) in `browser-profile` inside the
  data folder, separate from your normal browser.
  A Chromium installed as a snap (the usual one on Ubuntu) may not write to
  hidden folders, so for it the profile is in `~/snap/chromium/common/lightshell`.
- The tab reopens its last address after a restart.
- Only `http` and `https` addresses are opened. Links that would open a new
  window open in the same tab. Downloads are refused, and page dialogs
  (alert, confirm) are accepted automatically and noted in the console.
- Paste works with Ctrl+V. Copying out of the page, on-screen keyboards and
  input methods that compose characters are not supported yet.

## Display tabs

A Display tab is a screen on the server for programs that open windows, for
when lightshell is used from another computer and the server's own screen is
out of sight. Run a program in a shell tab and its window opens there: the
project's screen is started with the first command, and when a window opens you
are taken to the Display tab, which is made if there is none. The window takes
this computer's mouse and keyboard, pasted text included.

**Start the screen** in a Display tab does so by hand, at the size of the tab
or one you choose, and the bar above it runs a program in the “run” shell tab.
Agent tabs send their windows to the screen when it was there before their
session started. **Copy shell setup** gives the line that makes a terminal
outside lightshell do so.

To have windows open on the server's own desktop instead, start lightshell with
`LIGHTSHELL_WINDOWS=desktop`, or set `DISPLAY` (and `WAYLAND_DISPLAY`) back in
one shell tab: what you set there stays. A program that hands over to a copy of
itself already running on the desktop, as web browsers do, may still open there.

**Fit** shrinks the screen to the tab, **1:1** shows it at its own size.
**Stop** ends the screen and the programs on it, as does closing the project's
last Display tab; the next command in a shell tab starts a new one. On a phone or tablet a tap clicks, a drag drags, a long press
is a right click, two fingers scroll, and **⌨** brings up the keyboard.

This needs a Linux server with Xvfb installed (`sudo apt install xvfb`); the
tab says so when it is missing, and windows then open wherever the server's
own programs do. On a server short of memory the screen is started only once
the project has a Display tab. The screen is not accelerated, so programs
draw with the processor; sound and the clipboard are not carried, and the
screen keeps the size it was started with. When `openbox` is installed
(or the window manager named in `LIGHTSHELL_WM`; `none` for none) windows have
a title bar and can be moved and resized. Only the parts of the picture that
change are sent, which suits ordinary programs better than video.
