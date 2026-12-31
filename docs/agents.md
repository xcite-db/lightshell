# Claude, Codex and other agents

[← Back to the README](../README.md)

## Claude tabs

Claude tabs run through the Claude Agent SDK, which drives the unmodified
Claude Code executable on the server. That executable uses its own sign-in and
settings: sign in once with `claude` in a terminal on the server, or with
`/login` in a Claude tab (or set `ANTHROPIC_API_KEY` before starting lightshell). lightshell does not read or
store those credentials. See
[Sign-in and Anthropic's terms](#sign-in-and-anthropics-terms) below.

- Replies stream in; tool calls are shown as collapsible entries with their input and result. Two or more tool calls in a row fold into one line that says what they were; click it to see them.
- Subagents and background commands that Claude starts are listed in a **Subagents** sidebar, which opens when one starts. Each shows its state, running time, tool calls and tokens. **Show work** shows what it was asked and what it did, **Find in chat** goes to where it was started, **Pause** and **Resume** hold a subagent before its next step, **Background** lets Claude go on while it keeps running, and **Stop** ends it for good. The tab shows how many are still running. When one finishes, Claude may start a turn by itself to deal with the result.
- Meters at the bottom show how full the conversation's **Context** is and, when you are signed in with a subscription plan, how much of the plan's **5 hours** and **Week** allowances is used; hover for the numbers and the reset time. They appear after a tab's first turn and update after each turn. The plan figures come from a part of the Agent SDK that is marked experimental, so those two meters may stop working with a later SDK version.
- In *Ask first* mode, edits and commands wait for Allow, Always allow or Deny in the tab.
- *Accept edits* applies file edits without asking, *Plan only* changes nothing, and in *Auto* a safety check run by Claude Code approves routine actions by itself and asks only when it cannot decide. Modes that skip every check are not offered.
- Type `/` for the slash commands of the server's Claude Code, including your own commands and skills: `/compact` summarizes the conversation to free up context, `/clear` starts over, `/context` and `/usage` report on the session. Their output appears in the conversation. Commands that open a dialog in Claude Code's terminal (such as `/config` or `/permissions`) have nothing to show here.
- Three commands are answered by lightshell itself, at once, also while Claude is working:
  - `/login` runs Claude Code's own sign-in (`claude auth login`) in a shell tab. Open the address it prints; when the browser is on another computer, paste the code it gives you back into the shell tab.
  - `/status` shows the account, version and model, and what the tab is billed to.
  - `/btw <question>` asks something on the side. Claude answers from what is in the conversation, without tools, and nothing of it is added to what Claude remembers. A later `/btw` can follow up on an earlier one, until the tab's Claude process is restarted.
- The Model menu switches model for the messages that follow; *Default* is whatever Claude Code is set to. The list appears once a Claude tab has run on this server.
- Each tab keeps its agent session id, so the conversation resumes after a server restart.
- When Claude asks a multiple-choice question, the tab shows a form; pick options or type your own answer.
- Attach images with the Image button, by pasting, or by dropping them on the message box (up to 8 per message; large ones are scaled down in the browser).
- A message sent while Claude is working is handed to it at once, and Claude reads it at its next step: after the tool call under way, or when the turn ends if there is no further step. It joins the conversation where it was read. Claude is told to answer a question in it right away and then carry on, and is reminded once if it goes on without a word. **Queue**, shown beside **Send** while Claude works, holds a message until the turn ends instead. Commands (`/…`), messages sent with **Queue**, and messages to an agent that cannot read mid-turn, wait for the turn to end; those can be removed while they wait. Waiting messages are kept when the server stops, and sent by the one that starts next.

A dot marks a tab where Claude finished or is waiting for an answer, or a
command that ran over ten seconds ended, while you were looking elsewhere; the
count is also in the browser tab's title. Tick **Notify me** in the sidebar for
desktop notifications as well. Browsers allow those only over HTTPS or on
`localhost`, so the box is not shown on a plain-HTTP network address.

## Subscription or billing per use

When a subscription's sign-in has expired, Claude Code by itself goes on with
whatever else it finds: an API key, or a Claude Console sign-in in
`~/.config/anthropic`. Those are billed per use, and it does not say so.

lightshell does not let that happen unasked. Once a Claude tab has run on a
subscription, Claude is started without those (`ANTHROPIC_API_KEY` and its like
are taken out of its environment, and `ANTHROPIC_CONFIG_DIR` points to an empty
folder), and nothing is sent when it would use a key from its settings all the
same. When the sign-in does not work, the tab asks: **Sign in**, **Try again**
(after signing in elsewhere), or, when there is something to bill, **Bill per
use instead**. Your message is kept and goes on by itself afterwards. Billing
per use holds for that project, until you sign in again.

Commands that Claude runs do not see those variables either, so a script of
yours that needs `ANTHROPIC_API_KEY`, or the `ant` tool's sign-in, has to be
given it some other way (an `.env` file, say) or be run in a shell tab.

If you never used a subscription here, nothing of this applies: Claude Code
uses your API key or cloud provider as before.

## Sign-in and Anthropic's terms

lightshell is not made, endorsed or supported by Anthropic. Claude tabs use
Anthropic's Agent SDK and Claude Code, and Anthropic's terms apply to them.

What lightshell does: it starts the unmodified Claude Code executable on your
machine, which uses whatever sign-in that executable already has. lightshell
has no sign-in screen for Claude (`/login` only runs Claude Code's own, in a
shell tab), never sees your password or tokens, and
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

## Codex tabs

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
  slash commands, no usage meters and no subagents sidebar.
- The tools for the Browser tab and the backend are offered to it over MCP,
  on an address only this computer can use, for as long as a turn takes.
  As nobody can be asked, they are approved beforehand; in *Read only* it gets
  those that only look.
- Commit messages are still written by Claude.

## Tools for the backend

In a project on [XCiteDB](xcitedb.md), Claude and Codex can look at the
backend of the checkout they work in: what is deployed and what differs from the
files, data, functions, rules and logs, and who can do what. They can deploy the
project's files to the sandbox, call a function as a test person, and show the
Browser tab as one. They can see what went wrong in the sandbox, ask which rule
decides, and write and run [tests](xcitedb.md#tests). They change only the
sandbox. Of live they can see how it differs from the files, and which functions
failed in the last day. Deploying to live and publishing are yours alone.

## Other agents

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
   single questions (used for commit messages), and `/login`, `/status` and `/btw`
   are optional, and the tab
   shows only what the agent has.
2. Name the file in `LIGHTSHELL_AGENTS` (several are separated like `PATH`
   entries), or register it beside Claude in `server/src/agents.ts`.

The agent then has its own entry under **+**, and its tabs their own icon,
name and modes. Tabs remember their agent; one whose agent the server no
longer has can still be read, but not carried on. For history's sake agent
tabs have the type `claude` and their messages are named `claude…` in the
protocol, whichever agent they run.

Not shared yet: buttons in other tabs still say "Claude" and open a tab of
the first agent when no agent tab is open in the checkout. The tools for the
Browser tab and the backend are handed to every agent, which has to offer them
to its program itself; `server/src/toolset.ts` serves them over MCP.
