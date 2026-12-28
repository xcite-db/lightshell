# Installing, running and updating

[← Back to the README](../README.md)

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
| | `LIGHTSHELL_CODEX` | `codex` found on `PATH`; for [Codex tabs](agents.md#codex-tabs) |
| | `LIGHTSHELL_AGENTS` | none; files of [other agents](agents.md#other-agents) to offer beside Claude |
| | `LIGHTSHELL_AGENT_IDLE` | `30`, `15` under 16 GB of memory, `8` under 8 GB; minutes after which an agent's idle process is let go, `0` for never |
| | `LIGHTSHELL_BROWSER_IDLE` | `15`, `10` under 16 GB, `5` under 8 GB; minutes after which a Browser tab nobody looks at is closed, `0` for never |
| | `LIGHTSHELL_LOW_MEMORY` | 15% of the machine's memory, at most `1536`; megabytes left below which idle things go after a minute, `0` to switch that off |
| | `LIGHTSHELL_SMALL_MODEL` | `haiku`; the model for small jobs such as commit messages, empty for the default one |
| | `LIGHTSHELL_XCITEDB_URL` | `https://xcitedb.net`; the server for [XCiteDB](xcitedb.md), if you run your own |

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

## Updating and restarting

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
no agent starts by itself: a list above the tabs names the sessions that were
cut off, in all projects, with **Resume** for each and **Resume all**. A session
stays in the list, also through further restarts, until it is resumed, gets a
message, or is dismissed; one that fails as it is resumed comes back to it.

Rebooting the computer is a restart like any other, provided lightshell is
started again afterwards: by hand, or at boot as a service (see below).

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

## Running it as a service on Linux

`contrib/lightshell.service` is a systemd unit that starts lightshell at boot
for one user and restarts it if it stops. The steps are at the top of that
file. Set a password before enabling it.
