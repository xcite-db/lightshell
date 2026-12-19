# lightshell

A persistent, browser-based development shell. A server runs on the development
machine; the web client shows projects, each with its own tabs. A shell tab is a
real shell whose commands are shown as blocks. A Claude tab is a conversation
with a Claude agent working in the project directory. A Files tab browses the
server's files and previews them. A Changes tab shows what git says has
changed. A Browser tab shows a page running in a
browser on the server, which you and Claude can both drive. Everything (tabs, history,
output, conversations, working directory) is stored in LMDB, so it is still there
after a restart or from another computer.

## Run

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

### Using it from another computer

By default only the computer running the server can connect. To reach it from
elsewhere, set a password once and start the server with `--lan`:

```
npm start -- --set-password
npm start -- --lan
```

The server then listens on every network interface and prints the addresses to
open. The sign-in box takes the password (or the access token); the browser
remembers the sign-in, so you type it once per browser.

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
- `--lan` is short for `--host 0.0.0.0`. Your firewall may ask to allow it.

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

## Changes tabs

A Changes tab shows what git says has changed in the project since the last
commit: the branch, how far it is ahead or behind, and the changed and new
files. Pick a file to see its differences. It refreshes by itself while it is
open, so you can watch what a command or Claude is changing. It only reads:
staging, committing and discarding are done in a shell tab.

## Claude tabs

Claude tabs run through the Claude Agent SDK, which drives the Claude Code
executable on the server. That executable uses its own sign-in and settings:
sign in once with `claude` in a terminal on the server (or set
`ANTHROPIC_API_KEY` before starting lightshell). lightshell does not read or
store those credentials.

- Replies stream in; tool calls are shown as collapsible entries with their input and result.
- In *Ask first* mode, edits and commands wait for Allow, Always allow or Deny in the tab.
- *Accept edits* applies file edits without asking, *Plan only* changes nothing, and in *Auto* a safety check run by Claude Code approves routine actions by itself and asks only when it cannot decide. Modes that skip every check are not offered.
- Type `/` for the slash commands of the server's Claude Code, including your own commands and skills: `/compact` summarizes the conversation to free up context, `/clear` starts over, `/context` and `/usage` report on the session. Their output appears in the conversation. Commands that open a dialog in Claude Code's terminal (such as `/config` or `/permissions`) have nothing to show here.
- The Model menu switches model for the messages that follow; *Default* is whatever Claude Code is set to. The list appears once a Claude tab has run on this server.
- Each tab keeps its agent session id, so the conversation resumes after a server restart.
- When Claude asks a multiple-choice question, the tab shows a form; pick options or type your own answer.
- Attach images with the Image button, by pasting, or by dropping them on the message box (up to 8 per message; large ones are scaled down in the browser).
- A message sent while Claude is working is queued and delivered when the turn ends. Queued messages can be removed, and are lost if the server restarts.

A dot marks a tab where Claude finished or is waiting for an answer, or a
command that ran over ten seconds ended, while you were looking elsewhere; the
count is also in the browser tab's title. Tick **Notify me** in the sidebar for
desktop notifications as well. Browsers allow those only over HTTPS or on
`localhost`, so the box is not shown on a plain-HTTP network address.

Anthropic's terms for the Agent SDK apply. In particular, a product offered to
other people may not use claude.ai sign-in without Anthropic's approval; use
API keys for that.

## Files tabs

A Files tab lists a folder on the server and previews the file you choose:
images, video, audio, plain text, Markdown (rendered or as source) and HTML
(rendered or as source). Text previews show the first 512 KB. The tab
remembers its folder and file.

The list has a clickable path, a name filter, and sorting by name, size or date.
Arrow keys move through it, Enter opens, Backspace goes up a folder. Drag the
divider between the list and the preview to resize them (double-click resets);
the project list on the left resizes the same way.

Text, Markdown and HTML files have an **Edit** button. Ctrl+S saves; Markdown
shows a live rendered preview beside the text. Line endings and a byte-order
mark are kept as they were. If the file changed on disk while you were editing,
the save stops and asks before overwriting. Files over 2 MB, or not UTF-8, open
for viewing only.

**New file**, **New folder** and **Upload** act on the folder shown; files
can also be dropped on the list. Each row has **Rename** and **Delete** (shown
on hover). Delete removes a folder with everything in it and cannot be undone,
so it asks first. An upload does not replace an existing file.

File paths in shell output and in Claude's replies are links: click one to open
it in the project's Files tab (one is made if needed), with its preview. Paths
may be relative to the command's folder, carry a `:line` suffix, or be bare
names printed by a command such as `ls some/dir`. Tool calls that touch a file
get an "Open file" link. The server checks that the path exists, so text that
only looks like a path just reports that nothing was found.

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
- `server/src/store.ts`: storage interface and its LMDB implementation (tables and key layout are described at the top)
- `server/src/shell.ts`: one PTY shell per tab, cut into command blocks by shell-integration markers
- `server/src/claude.ts`: one agent session per Claude tab
- `server/src/complete.ts`: tab completion for shell tabs
- `server/src/files.ts`: folder listings, file contents, file changes and uploads for Files tabs
- `server/src/git.ts`: changed files and differences for Changes tabs
- `server/src/browser.ts`: the server-side browser behind Browser tabs
- `server/src/browsertools.ts`: the browser tools given to Claude tabs
- `server/src/auth.ts`: access token, password and wrong-guess limits
- `server/src/net.ts`: which clients may use plain HTTP
- `server/src/selfsign.ts`: the certificate made for `--https`
- `server/src/manager.ts`: projects, tabs, running commands and conversations
- `server/src/index.ts`: HTTP, WebSocket and authentication
- `web/src`: React client; `ansi.ts` renders terminal output as text, `Term.tsx` is the terminal for full-screen programs
- `contrib/lightshell.service`: systemd unit
- `.github/workflows/test.yml`: runs the smoke test on Linux and Windows

## Not there yet

- Per-program tab completion (git branches, npm scripts)
- Reattaching to a full-screen program from a second browser shows it only after it redraws
- Environment variables are not restored after a restart (the working directory is)
- zsh and fish
- Files tabs: moving files between folders, downloading folders, PDF preview, live refresh when files change
- Changes tabs: staging, committing, discarding
- Claude tabs: slash commands that need Claude Code's terminal dialogs, attachments other than images
