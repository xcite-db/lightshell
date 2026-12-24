# lightshell

A persistent, browser-based development shell. A server runs on the development
machine; the web client shows projects, each with its own tabs. A shell tab is a
real shell whose commands are shown as blocks. A Claude tab is a conversation
with a Claude agent working in the project directory. A Files tab browses the
server's files and previews them. A Changes tab shows what git says has
changed and commits, pushes, pulls and merges it. An Issues tab works with the
repository's GitHub issues. A Tasks tab, the first one of a new project, shows what
is being done, what comes next and the plans. A Browser tab shows a page running in a
browser on the server, which you and Claude can both drive. A Display tab shows
a screen on the server for programs that open windows. Everything (tabs, history,
output, conversations, working directory) is stored in LMDB, so it is still there
after a restart or from another computer.

lightshell is made by [XCiteDB](https://github.com/xcite-db). It is free and
open source ([Apache-2.0](#license)). You run it on your
own machine, for yourself. Before using Claude tabs, read
[Sign-in and Anthropic's terms](#sign-in-and-anthropics-terms).

## Install

On Linux and macOS, `install.sh` finds the programs lightshell needs, gets the
missing ones, installs the npm packages and builds:

```
./install.sh
./start.sh
```

| Program | Needed for | How the script gets it |
|---|---|---|
| Node.js 20.19, or 22.12 and later | everything | downloaded into `~/.lightshell/tools` |
| C++ compiler, `make`, `python3` (Linux) | `npm install`, which compiles `node-pty` | system package manager |
| `git` | Changes tabs, branches, worktrees | system package manager |
| `gh` | issues, pull requests, making GitHub repositories | downloaded into `~/.lightshell/tools` |
| Chrome, Chromium or Edge | Browser tabs | Chrome for Testing in `~/.lightshell/tools`; where that cannot start, a system package |
| `openssl` | `--https` with a self-made certificate | system package manager |

What goes into `~/.lightshell/tools` needs no administrator rights, and its
downloads from nodejs.org and github.com are checked against the published
checksums. The system packages are installed with one `sudo` command (apt,
dnf, pacman or zypper), which the script shows and asks about first. On macOS
git and the compiler come with Apple's command line tools
(`xcode-select --install`).

- `./install.sh --check` only reports what is there and what is missing.
- `./install.sh --no-sudo` never runs `sudo`; it prints the commands left for
  you (or an administrator) to run.
- `./install.sh --yes` does not ask before `sudo`.

`start.sh` is `npm start` that also finds a Node.js the script installed. The
server looks in `~/.lightshell/tools/bin` by itself, so shell tabs and Claude
find `gh` there too. Claude Code itself comes with the npm packages.

On Windows, install the programs with `winget`, then build as below (a C++
compiler is not needed there, and Edge serves as the browser):

```
winget install OpenJS.NodeJS.LTS
winget install Git.Git
winget install GitHub.cli
```

## Run

When the programs are already there:

```
npm install
npm run build
npm start
```

The server prints a link containing the access token; open it in a browser.

Options (flags or environment variables):

| Flag | Variable | Default |
|---|---|---|
| `--port` | `LIGHTSHELL_PORT` | `7433` |
| `--host` | `LIGHTSHELL_HOST` | `127.0.0.1` |
| `--data` | `LIGHTSHELL_DATA` | `~/.lightshell/data` |
| | `LIGHTSHELL_SHELL` | bash; on Windows Git Bash, else PowerShell |
| | `LIGHTSHELL_CLAUDE` | `claude` found on `PATH`, else the copy bundled with the Agent SDK |
| | `LIGHTSHELL_TOOLS` | `~/.lightshell/tools`, where `install.sh` puts programs |
| | `LIGHTSHELL_CODEX` | `codex` found on `PATH`; for [Codex tabs](#codex-tabs) |
| | `LIGHTSHELL_AGENTS` | none; files of [other agents](#other-agents) to offer beside Claude |
| | `LIGHTSHELL_AGENT_IDLE` | `30`, `15` under 16 GB of memory, `8` under 8 GB; minutes after which an agent's idle process is let go, `0` for never |
| | `LIGHTSHELL_BROWSER_IDLE` | `15`, `10` under 16 GB, `5` under 8 GB; minutes after which a Browser tab nobody looks at is closed, `0` for never |
| | `LIGHTSHELL_LOW_MEMORY` | 15% of the machine's memory, at most `1536`; megabytes left below which idle things go after a minute, `0` to switch that off |
| | `LIGHTSHELL_SMALL_MODEL` | `haiku`; the model for small jobs such as commit messages, empty for the default one |

**Keeping it light.** An agent's process holds a hundred megabytes or two, so one
that has had nothing to do for a while is let go: no turn under way, no
background task, no question waiting. The next message starts a process that
carries the same conversation on, a second or two slower than usual; anything
allowed "for this session" is asked about again. A Browser tab's page is closed
in the same way when nobody looks at it and no agent uses it, and the browser
itself goes with the last page; the tab opens again at its address. What a tab
shows is sent only to the browsers that have opened it. A machine with less
memory keeps idle things for a shorter time, and when little memory is left
(on Linux and Windows, where the system says how much) they go after a minute.

### Updating and restarting

The server button at the top of the sidebar, beside the name (the connection
dot with a ⚙), opens a small box about the server. The server looks for a
newer lightshell when a browser connects and every six hours (**Look again**
looks now); when one is there the button shows an **Update** pill by itself,
and the box lists what is new. The box also opens from the version at the
foot of the sidebar, and from Ctrl+K by typing “restart” or “update”.

The box has one button, which does what there is to do:

- When a newer version is there it reads **Update and restart**: it brings
  the new version in and starts the server again with the options it was
  started with. In a git checkout that is `git pull --ff-only`, `npm install`
  and `npm run build`, with what they print shown as they run. The server
  keeps running through all of it and stops only when every step went well:
  an update that fails changes nothing about what is running. The page
  reconnects by itself and loads the new client.
- In a checkout whose sources were changed after the last build (you edited
  lightshell, or pulled by hand) it reads **Build and restart**: it runs
  `npm run build` and restarts when that went well.
- Otherwise it reads **Restart**: it only stops the server and starts it
  again. **Restart only**, under the button, does that whenever the button
  offers more.
- While an agent is in the middle of a turn there is also **…when agents
  finish**: the same, once every agent has finished its turn. None starts a new
  one meanwhile, and what you send waits for the server that comes back. The
  wait can be called off, or cut short with **Do it now**. Commands running in
  shell tabs are not waited for.

A restart that cuts an agent off does not end its work: when the server is back
within a quarter of an hour, the agent is told what happened and asked to carry
on, in the same conversation. A command, background task or subagent that was
running at that moment is gone, and the agent starts it again if it still needs
it. After a longer stop, or one that was not asked for (a crash, a power cut),
the tab only says that the turn was cut off.

Both stop everything running in tabs (shells, commands, agents in the middle
of a turn; their history and conversations are kept), so both ask first and
name the tabs that are busy.

An update is refused when lightshell's folder has changes that are not
committed or commits of its own; settle that by hand there. A server started
from a terminal is, after a restart, no longer attached to that terminal: what
it prints goes to `update/server.log` in the data folder, next to
`update/update.log`. Under the systemd unit below, systemd starts it again;
anything else that restarts lightshell when it stops should set
`LIGHTSHELL_SUPERVISED=1`, and then a restart exits with code 75 and starts
nothing itself.

lightshell is not on npm yet. When it is, a copy installed with
`npm install -g` will be updated from the registry by the same button.

### Using it from another computer

By default only the computer running the server can connect. Other computers
are let in one network at a time: you allow a network once, and from then on
the server listens there whenever this computer is on it. On a network you have
not allowed, such as a café's, it does not listen at all.

There are three ways to allow the network the computer is on:

- **On the terminal.** Started in a terminal on a network it has not seen,
  `npm start` asks whether other computers on it may connect. The answer is
  remembered, yes or no, so each network is asked about once.
- **In the web app**, on the computer running the server: **Network** at the
  bottom of the sidebar lists the networks, with Allow, Block and Forget.
- **With `--lan`**, for a server started without a terminal:

  ```
  npm start -- --lan
  ```

  It allows the networks the computer is on at that moment and remembers them.

A wrong answer is easy to change. On the terminal:

```
npm run networks
```

lists the networks with what was decided about each, and lets you allow, block
or forget one (forgetting makes lightshell ask again). It can be run while the
server is running, which follows within a few seconds; blocking a network
cuts the connections made over it. The Network box in the web app does the
same. If someone you do not trust may have signed in while a network was open,
change the password as well: that signs every other browser out.

Other computers sign in with a password, so allowing a network needs one. The
terminal question and `--lan` ask for it when none is set; you can also set it
beforehand:

```
npm start -- --set-password
```

The server prints the address to open for each network it serves, and the
Network box in the sidebar shows it too. When the computer announces a name on
the network (Bonjour, Avahi, Windows), the address uses it, such as
`http://laptop.local:7433/`, which stays the same when the router hands out
another number; the numeric address is shown next to it for devices that do
not find the name. **QR code** in the Network box shows the numeric address as
a code to open with a phone's camera.

The sign-in box takes the password (or the access token); the browser
remembers the sign-in, so you type it once per browser.

- A network is recognised by the hardware address of its router, not by its
  address range, so another network handing out the same `192.168.x.x`
  addresses is still a new one. The server notices within a few seconds when
  the computer moves, and stops listening until that network is allowed too.
- Someone who knows your router's hardware address can imitate your network.
  They still need the password; pick a good one.
- Removing the password closes every network until one is set again.
- Which networks are allowed can be changed only from the computer running
  the server (an SSH tunnel counts).
- `--host <address>` turns all of this off and listens on that one address
  instead; `--host 0.0.0.0` is every network interface, allowed or not. Use it
  when the computer has no router to recognise a network by.
- `--set-password` asks twice without showing the text, stores only a salted
  hash, and exits. In scripts, put the password in `LIGHTSHELL_PASSWORD`.
  `--clear-password` removes it.
- The password can also be set, changed or removed in the web app, from the
  link at the bottom of the sidebar. Changing or removing one asks for the
  current password; the access token does not stand in for it.
- Changing or removing the password replaces the access token, which signs
  every browser out except the one it was changed from.
- After 5 wrong passwords, password sign-in pauses for 30 seconds, doubling up
  to 15 minutes. The access token keeps working meanwhile.
- Your firewall may ask to allow the port.

### Plain HTTP stays on your network

Plain HTTP is answered only for the computer running the server and the
networks it is directly connected to (the same subnet as one of its network
interfaces). A connection from anywhere else, for example through a port
forwarded on your router, gets a refusal that says what to do instead:

- **SSH tunnel**: `ssh -L 7433:localhost:7433 you@server`, then open
  `http://localhost:7433/`. The tunnel arrives as the server's own computer,
  so nothing else is needed.
- **HTTPS**: start the server with `--https`, and it also listens for HTTPS,
  which is accepted from anywhere:

  ```
  npm start -- --lan --https
  ```

  HTTPS uses port 7443 (`--https-port`). With `--https` alone, lightshell
  makes its own certificate (it needs the `openssl` program, which Linux and
  Git for Windows have) and keeps it in `tls` inside the data folder. Browsers
  do not know that certificate, so the first visit shows a warning; the server
  prints the certificate's SHA-256 fingerprint at start-up, and that is what to
  compare before accepting. To avoid the warning, pass a certificate for a
  domain you own, for example one from Let's Encrypt:
  `--cert fullchain.pem --key privkey.pem`. lightshell does not renew those.

If you reach the server over a VPN whose addresses are not on the server's own
subnet (Tailscale, WireGuard), list that network as trusted:
`--trust 100.64.0.0/10`. Several networks are separated by commas.

Two limits to know: on your own network the password still travels
unencrypted, which is the trade this rule makes; and a proxy on your network
that forwards outside traffic to lightshell over plain HTTP makes that traffic
look local.

| Flag | Variable | Default |
|---|---|---|
| `--lan` | | off |
| `--https` | `LIGHTSHELL_HTTPS=1` | off |
| `--cert`, `--key` | `LIGHTSHELL_CERT`, `LIGHTSHELL_KEY` | none |
| `--https-port` | `LIGHTSHELL_HTTPS_PORT` | `7443` |
| `--trust` | `LIGHTSHELL_TRUST` | none |

### Running it as a service on Linux

`contrib/lightshell.service` is a systemd unit that starts lightshell at boot
for one user and restarts it if it stops. The steps are at the top of that
file. Set a password before enabling it.

## Projects and tabs

A project is a folder on the server with its own row of tabs. Drag a tab to
move it along the row; the order is kept. Closing a tab asks first only when
something would be lost with it: a history, a running program, or text that was
not saved or sent. Tabs that are in a worktree stand
together, after the project's own. **New project** takes a folder that
exists, makes a new one (with a git repository, and one on GitHub, if you
like), or clones a repository; see [GitHub](#github).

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
in any project, a file or a branch of this one, or one of its open issues,
and go there.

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
  request's failing checks, and **Send to Claude** in a Browser tab (a
  screenshot and the page's console errors).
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

## GitHub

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

## Tasks tabs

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
  merge to finish, failing checks on GitHub, tests that failed here, and work
  to review. Each has the button that deals with it.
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
  read what the agent said. Then *Accept: done*, or *Send back* with what is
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

### Keeping the queue on GitHub too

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

## Claude tabs

Claude tabs run through the Claude Agent SDK, which drives the unmodified
Claude Code executable on the server. That executable uses its own sign-in and
settings: sign in once with `claude` in a terminal on the server (or set
`ANTHROPIC_API_KEY` before starting lightshell). lightshell does not read or
store those credentials. See
[Sign-in and Anthropic's terms](#sign-in-and-anthropics-terms) below.

- Replies stream in; tool calls are shown as collapsible entries with their input and result. Two or more tool calls in a row fold into one line that says what they were; click it to see them.
- Subagents and background commands that Claude starts are listed in a **Subagents** sidebar, which opens when one starts. Each shows its state, running time, tool calls and tokens. **Show work** shows what it was asked and what it did, **Find in chat** goes to where it was started, **Pause** and **Resume** hold a subagent before its next step, **Background** lets Claude go on while it keeps running, and **Stop** ends it for good. The tab shows how many are still running. When one finishes, Claude may start a turn by itself to deal with the result.
- Meters at the bottom show how full the conversation's **Context** is and, when you are signed in with a subscription plan, how much of the plan's **5 hours** and **Week** allowances is used; hover for the numbers and the reset time. They appear after a tab's first turn and update after each turn. The plan figures come from a part of the Agent SDK that is marked experimental, so those two meters may stop working with a later SDK version.
- In *Ask first* mode, edits and commands wait for Allow, Always allow or Deny in the tab.
- *Accept edits* applies file edits without asking, *Plan only* changes nothing, and in *Auto* a safety check run by Claude Code approves routine actions by itself and asks only when it cannot decide. Modes that skip every check are not offered.
- Type `/` for the slash commands of the server's Claude Code, including your own commands and skills: `/compact` summarizes the conversation to free up context, `/clear` starts over, `/context` and `/usage` report on the session. Their output appears in the conversation. Commands that open a dialog in Claude Code's terminal (such as `/config` or `/permissions`) have nothing to show here.
- The Model menu switches model for the messages that follow; *Default* is whatever Claude Code is set to. The list appears once a Claude tab has run on this server.
- Each tab keeps its agent session id, so the conversation resumes after a server restart.
- When Claude asks a multiple-choice question, the tab shows a form; pick options or type your own answer.
- Attach images with the Image button, by pasting, or by dropping them on the message box (up to 8 per message; large ones are scaled down in the browser).
- A message sent while Claude is working is handed to it at once, and Claude reads it at its next step: after the tool call under way, or when the turn ends if there is no further step. It joins the conversation where it was read. **Queue**, shown beside **Send** while Claude works, holds a message until the turn ends instead. Commands (`/…`), messages sent with **Queue**, and messages to an agent that cannot read mid-turn, wait for the turn to end; those can be removed while they wait. Waiting messages are kept when the server stops, and sent by the one that starts next.

A dot marks a tab where Claude finished or is waiting for an answer, or a
command that ran over ten seconds ended, while you were looking elsewhere; the
count is also in the browser tab's title. Tick **Notify me** in the sidebar for
desktop notifications as well. Browsers allow those only over HTTPS or on
`localhost`, so the box is not shown on a plain-HTTP network address.

### Sign-in and Anthropic's terms

lightshell is not made, endorsed or supported by Anthropic. Claude tabs use
Anthropic's Agent SDK and Claude Code, and Anthropic's terms apply to them.

What lightshell does: it starts the unmodified Claude Code executable on your
machine, which uses whatever sign-in that executable already has. lightshell
has no sign-in screen for Claude, never sees your password or tokens, and
sends your requests nowhere but to that executable. Each person installs
lightshell themselves and uses their own Anthropic account.

There are two ways to sign in, and they do not stand on the same footing:

- **An API key** (`ANTHROPIC_API_KEY`, from the Claude Console, or a supported
  cloud provider). This is what Anthropic tells developers building on the
  Agent SDK to use, and it is certainly allowed. It is billed per use.
- **Your Claude subscription** (signing in with `claude`). Anthropic's
  [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance)
  says: "Anthropic does not permit third-party developers to offer Claude.ai
  login into their own applications, or to route requests through Free, Pro,
  Max, or Ultra plan credentials on behalf of their users." The same page says
  this does not "prevent an end user from signing in to the unmodified Claude
  Code binary with their own Claude subscription". The author reads lightshell
  as the second case, but **Anthropic has not confirmed that**, and it says it
  may enforce these rules without notice. If you use your subscription here,
  that is your own decision and at your own risk; read the page yourself, and
  use an API key if you want to be sure.

Whichever you use:

- An install is for the person who runs it. Do not let other people use
  Claude tabs through your sign-in, and do not offer lightshell to others as a
  hosted service on a subscription. Sharing an account breaks Anthropic's terms.
- Plan limits assume ordinary use by one person.

### Codex tabs

**+ → Codex** opens a tab that talks to Codex, OpenAI's coding agent.
lightshell does not bundle it (the program is several hundred megabytes):
it uses the `codex` installed on the server, with the sign-in that has.

```
npm install -g @openai/codex
codex login
```

Until then the menu entry says "Not installed on this server". Set
`LIGHTSHELL_CODEX` to use a `codex` that is not on `PATH`. As with Claude,
lightshell never sees the sign-in, and OpenAI's terms apply to its use.

Each turn runs `codex exec`, the way OpenAI's own SDK drives it, and the
conversation is a Codex thread that the next turn, or the next start of
the server, takes up again. Replies, reasoning, commands with their output,
file changes, web searches and its to-do list show as in a Claude tab;
pictures can be attached; **Stop**, queued messages, **Review** of what a
turn changed and requests from other tabs work the same.

What is different:

- **No approval buttons.** Run this way Codex cannot stop and ask, so what
  it may do is chosen up front, in **Mode**: *Edit the project* (it changes
  files in the project folder and runs commands there, inside Codex's own
  sandbox, without network), *Edit, with network*, or *Read only*. A mode
  without the sandbox is not offered.
- A reply usually appears when it is complete, not word by word.
- No model picker (Codex uses the model of its own configuration), no
  slash commands, no usage meters, no subagents sidebar, and it cannot
  drive the Browser tab.
- Commit messages are still written by Claude.

### Other agents

A Claude tab is an *agent tab* that happens to run Claude: lightshell itself
knows nothing about how Claude works. Each agent is one module that says
what the agent is called and can do, and opens a session for a tab; the
session takes messages and reports back in lightshell's terms (text, tool
calls, approval requests, the end of a turn). Everything else is shared:
the conversation and its history, queued messages, **Review** of what a
turn changed, requests handed over from other tabs, the tab bar.

Two agents come with lightshell: Claude, and [Codex](#codex-tabs). To add
another:

1. Copy `server/test/echo-agent.ts`, a complete agent of about 80 lines
   that answers by repeating the message, and read `server/src/agents.ts`,
   which describes every part. Only `send`, `interrupt` and `close` must be
   written. Modes, models, pictures, approvals, subagents, usage meters and
   single questions (used for commit messages) are optional, and the tab
   shows only what the agent has.
2. Name the file in `LIGHTSHELL_AGENTS` (several are separated like `PATH`
   entries), or register it beside Claude in `server/src/agents.ts`.

The agent then has its own entry under **+**, and its tabs their own icon,
name and modes. Tabs remember their agent; one whose agent the server no
longer has can still be read, but not carried on. For history's sake agent
tabs have the type `claude` and their messages are named `claude…` in the
protocol, whichever agent they run.

Not shared yet: buttons in other tabs still say "Claude" and open a tab of
the first agent when no agent tab is open in the checkout, and driving the
Browser tab is wired up for Claude only (an agent is handed the page, and
has to offer it to its program itself).

## Display tabs

A Display tab is a screen on the server for programs that open windows, for
when lightshell is used from another computer and the server's own screen is
out of sight. **Start the screen** makes one for the project, at the size of
the tab or one you choose. Type a program in the bar and press **Start**: it
runs in the “run” shell tab and its window opens on the screen, where it takes
this computer's mouse and keyboard, pasted text included. Shell and agent tabs
opened in the project after the screen started send their windows there too;
**Copy shell setup** gives the line that makes an older shell do so.

**Fit** shrinks the screen to the tab, **1:1** shows it at its own size.
**Stop** ends the screen and the programs on it, as does closing the project's
last Display tab. On a phone or tablet a tap clicks, a drag drags, a long press
is a right click, two fingers scroll, and **⌨** brings up the keyboard.

This needs a Linux server with Xvfb installed (`sudo apt install xvfb`); the
tab says so when it is missing. The screen is not accelerated, so programs
draw with the processor; sound and the clipboard are not carried, and the
screen keeps the size it was started with. When `openbox` is installed
(or the window manager named in `LIGHTSHELL_WM`; `none` for none) windows have
a title bar and can be moved and resized. Only the parts of the picture that
change are sent, which suits ordinary programs better than video.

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

Claude tabs in the same project can drive that page. Claude gets tools to open
an address, read the page (text plus a numbered list of what can be clicked),
click, type, press keys, scroll, run JavaScript, read the console and take a
screenshot. It uses the project's first Browser tab and makes one if there is
none, so you can watch what it does and take over at any point. Looking at the
page needs no approval; actions ask like any other tool.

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

## Develop

```
npm run dev:server   # server with reload, port 7433
npm run dev:web      # Vite dev server, proxies /ws to the server
npm test             # end-to-end smoke test against a temporary database
npm run test:claude -w server   # live Claude tab test; uses the signed-in account
```

## Layout

- `server/src/protocol.ts`: WebSocket messages and record shapes, shared with the client
- `install.sh`, `start.sh`: set up a new computer; start with the programs that set-up installed (`server/src/tools.ts` is the server's side of it)
- `server/src/store.ts`: storage interface and its LMDB implementation (tables and key layout are described at the top)
- `server/src/shell.ts`: one PTY shell per tab, cut into command blocks by shell-integration markers
- `server/src/tty.ts`: how the running command reads its keyboard (password, single keys), asked of the terminal
- `server/src/agents.ts`: what an agent is to lightshell, and the list of them
- `server/src/claude.ts`: Claude as an agent, through the Agent SDK
- `server/src/codex.ts`: Codex as an agent, through its command line tool
- `server/test/echo-agent.ts`: a small agent, for the tests and to copy from
- `server/src/complete.ts`: tab completion for shell tabs
- `server/src/files.ts`: folder listings, file contents, file changes and uploads for Files tabs
- `server/src/git.ts`: what Changes tabs show and do (status, differences, commit, branches, push, pull, merge), and worktrees
- `server/src/github.ts`: GitHub through `gh`: repositories, issues, pull requests, workflow runs
- `server/src/suggest.ts`: commit messages written by Claude
- `server/src/update.ts` and `server/updater.mjs`: looking for a newer lightshell, and the program that brings it in and starts the server again
- `server/src/browser.ts`: the server-side browser behind Browser tabs
- `server/src/browsertools.ts`: the browser tools given to Claude tabs
- `server/src/work.ts`: the work queue, kept as files in the project; `server/src/worktools.ts`: the tools Claude tabs get for it; `server/src/worktest.ts`: runs of the project's tests; `server/src/workscan.ts`: the scan of a project for what belongs in the queue; `server/src/workwatch.ts`: what a session is seen doing, and the report it is asked for; `server/src/mirror.ts`: the queue as GitHub issues
- `server/src/auth.ts`: access token, password and wrong-guess limits
- `server/src/net.ts`: which clients may use plain HTTP
- `server/src/selfsign.ts`: the certificate made for `--https`
- `server/src/manager.ts`: projects, tabs, running commands and conversations
- `server/src/index.ts`: HTTP, WebSocket and authentication
- `web/src`: React client; `ansi.ts` renders terminal output as text, `Term.tsx` is the terminal for full-screen programs, `Worktrees.tsx` is the Worktrees menu, `Changes.tsx`, `Issues.tsx`, `Pulls.tsx` and `Runs.tsx` are the git and GitHub tabs, `hub.ts` is how one tab asks something of another, `Palette.tsx` is the Ctrl+K box, `Work.tsx` is the Tasks tab, with its graphics in `WorkViz.tsx`, its side panel in `WorkPanel.tsx` and its styles in `work.css`
- `contrib/lightshell.service`: systemd unit
- `.github/workflows/test.yml`: runs the smoke test on Linux and Windows

## Not there yet

- Per-program tab completion (git branches, npm scripts)
- Reattaching to a full-screen program from a second browser shows it only after it redraws
- Environment variables are not restored after a restart (the working directory is)
- zsh and fish
- Files tabs: moving files between folders, downloading folders, PDF preview, live refresh when files change
- Changes tabs: staging parts of a file, settling conflicts side by side, choosing which stash to bring back
- GitHub: writing a review with comments on lines, pull requests from forks in **Open pull request**, attaching pictures to issues, logs of checks that are not GitHub Actions runs, the log of a run while it runs or of steps that passed, artifacts, secrets and variables, approving deployments
- Claude tabs: slash commands that need Claude Code's terminal dialogs, attachments other than images
- Dragging tabs on touch screens

## License

lightshell's own code is licensed under the Apache License, Version 2.0; see
[LICENSE](LICENSE). Copyright 2026 XCiteDB LLC.

That licence covers lightshell only. `npm install` downloads other packages
under their own licences, mostly MIT, Apache-2.0, ISC and BSD. Two are worth
knowing about:

- `@anthropic-ai/claude-agent-sdk`, and the Claude Code executable it
  includes, are not open source. They are Anthropic's and are used under
  Anthropic's terms. lightshell does not include or redistribute them; npm
  fetches them from Anthropic's package.
- `lightningcss` (MPL-2.0) is used only while building the web client.

"Claude" and "Claude Code" are Anthropic's names. lightshell is an independent
project.

## From the same team

[Safe Seer](https://github.com/xcite-db/safeseer-plugin) is XCiteDB's static
analysis for security and correctness, with findings triaged by your coding
agent.
