# lightshell

**A home for your coding projects, and for the AI agents working on them, in
your browser.**

lightshell runs on your own computer and opens as a web page. Each project gets
a row of tabs: ask an AI agent such as Claude to build or fix something, watch
how it is going, look at what it changed, and keep a list of what comes next.
Everything is still there when you come back, after a restart or from another
device.

![The Tasks tab of a project: two finished pieces of work waiting for review, and one that Claude is working on, with its steps](docs/images/overview.png)

*A project at a glance: what waits for you, what an agent is doing right now, and
what is next.*

[Get started](#get-started) · [What you can do](#what-you-can-do) ·
[Questions](#questions) · [Documentation](#documentation)

## Why lightshell?

AI coding agents can work for minutes or hours by themselves. With several of
them at it, in several projects, it gets hard to tell what each one is doing,
which one is stuck waiting for you, and what has changed. lightshell puts all of
that in one place:

- **See what is going on.** Each piece of work shows its steps, the one it is
  on, and any problem it ran into.
- **Know when you are needed.** Questions, approvals, failed tests and finished
  work are listed under *Waiting for you*.
- **Stay in charge.** You choose how much an agent may do without asking, and
  can look through its changes before you keep them.
- **Leave and come back.** Close the page, restart the computer or pick up your
  tablet: your tabs, history and conversations are kept.

It is free, open source, and runs on Linux, macOS and Windows.

## What you can do

### Ask an agent to do the work

Say what you want in plain words. The agent reads the project, makes the changes
and tells you what it did. Claude is supported out of the box;
[Codex](docs/agents.md#codex-tabs), OpenAI's agent, works too if you have it
installed.

<img src="docs/images/claude.png" width="720" alt="A conversation in which the user reports a problem, and Claude finds the cause, fixes it and explains what changed">

### Keep track of what is next

Write down ideas and tasks, set what matters most, and hand them to an agent one
at a time, or let it work through the list. Larger efforts can have a plan of
their own.

![A board with columns for tasks to do, being done, to review and done](docs/images/board.png)

### See exactly what changed

Removed lines are red and added ones are green. If you like the result, save it
with a click; Claude can even write the description. This uses git, the standard
tool for keeping the history of a project, without you having to know its
commands.

![The Changes tab: the list of changed files beside the lines that were added and removed](docs/images/changes.png)

### Use a terminal that remembers

Every command is kept with its output, so you can scroll back to what you ran
last week.

<img src="docs/images/shell.png" width="720" alt="A shell tab showing two commands, each with its output below it">

### And more

| Tab | What it is for |
|---|---|
| **Files** | Look through folders, preview pictures and documents, and edit text |
| **Browser** | See the web page or app you are building; your agent can click through it too |
| **Issues** | Work with a project's issues, pull requests and automatic checks on GitHub |
| **Backend** | See what is deployed, change it and deploy it, find out what went wrong and test functions, for an app on [XCiteDB](docs/xcitedb.md), if you use it |
| **Display** | Use programs with windows from another computer (Linux only) |

When your site is ready, **Publish** puts it on the web through your own Vercel
account.

## Get started

You need a computer with Linux, macOS or Windows, and some comfort with typing a
few commands into a terminal. To use Claude, you also need an account with
Anthropic (see [Sign-in and Anthropic's terms](#sign-in-and-anthropics-terms)).

**1. Download and install**

On Linux and macOS, with [git](https://git-scm.com/downloads) installed:

```
git clone https://github.com/xcite-db/lightshell.git
cd lightshell
./install.sh
```

The script finds what is missing and gets it. It asks before it installs
anything that needs an administrator's password.

<details>
<summary><b>On Windows</b></summary>

In PowerShell, install the programs lightshell needs:

```
winget install OpenJS.NodeJS.LTS
winget install Git.Git
winget install GitHub.cli
```

Then open a new PowerShell window, so that it finds them, and run:

```
git clone https://github.com/xcite-db/lightshell.git
cd lightshell
npm install
npm run build
```

</details>

**2. Start it**

```
./start.sh
```

On Windows, use `npm start` instead. It prints a link: open that in your
browser. Keep the terminal window open while you use lightshell.

**3. Sign in to Claude, once**

Skip this if you already use Claude Code on this computer. Otherwise, in another
terminal:

```
npm install -g @anthropic-ai/claude-code
claude
```

Type `/login` and follow the steps. If the terminal answers that `npm` is not
found, `install.sh` has put it in a folder of its own; run this first, in the
same terminal:

```
export PATH="$HOME/.lightshell/tools/node/bin:$PATH"
```

**4. Make your first project**

Click **New project** and pick a folder, or let lightshell make one. Then type
what you would like done and press **Start now**. If you are not sure where to
begin, try *“Explain what this project does”*.

## Questions

**Do I have to be a programmer?**
Not to find your way around: you ask in plain words, and see what happens. But
agents make mistakes, and what they build is code, so it helps to have someone
who can judge the result when it matters.

**What does it cost?**
lightshell is free. The AI agents are not part of it: you use your own account
with Anthropic or OpenAI, at their prices.

**Where does my code go?**
lightshell runs on your computer and has no cloud service or account of its own.
The agents do send what they work with, including parts of your code, to the
company behind them. If you use GitHub, or publish a site to Vercel, that works
as usual.

**Can I use it from my phone or another computer?**
Yes. At first, only the computer it runs on can connect. You can allow your home
or office network and set a password;
[here is how](docs/network.md).

**Can other people get in?**
Only if you allow the network and they have the password. Choose a good one:
whoever signs in can do anything on that computer that you can.

**Is it finished?**
It is young (version 0.1) and changes often. What is still missing is listed
under [Not there yet](docs/development.md#not-there-yet). If something does not
work, please [open an issue](https://github.com/xcite-db/lightshell/issues).

## Sign-in and Anthropic's terms

lightshell is an independent project, not made, endorsed or supported by
Anthropic. It starts the unmodified Claude Code program on your computer, which
uses its own sign-in; lightshell never sees your password.

- **With an API key**, billed per use, you are certainly within Anthropic's
  terms.
- **With a Claude subscription**, the author believes this use is allowed, but
  **Anthropic has not confirmed that**. It is your own decision and at your own
  risk.

Either way, an install is for the person who runs it: do not let others use
Claude through your account. Please read
[the full explanation](docs/agents.md#sign-in-and-anthropics-terms) before you
use Claude tabs.

## Documentation

| Page | What is in it |
|---|---|
| [Installing, running and updating](docs/setup.md) | What is installed, all options, updates, starting with the computer |
| [From another computer or a phone](docs/network.md) | Allowing a network, passwords, HTTPS, VPNs |
| [Guide to the tabs](docs/guide.md) | Projects, Shell, Changes, Files, Browser and Display tabs, worktrees |
| [Tasks](docs/tasks.md) | The dashboard, the board, plans, and how agents report |
| [Claude, Codex and other agents](docs/agents.md) | Permissions, models, sign-in, adding an agent of your own |
| [GitHub](docs/github.md) | Issues, pull requests and Actions |
| [XCiteDB](docs/xcitedb.md) | An optional backend for your app, the Backend tab, and publishing |
| [Working on lightshell itself](docs/development.md) | Development commands, how the code is laid out, what is missing |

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
