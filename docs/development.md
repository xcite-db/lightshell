# Working on lightshell itself

[← Back to the README](../README.md)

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
- `server/src/xcitedb.ts`: connecting a project to XCiteDB, for those who ask for it; `web/src/Xcite.tsx` is its box, and `server/test/fake-xcitedb.ts` a pretend server to try it with
- `server/src/xcitebox.ts`: the keys kept outside projects, and a sandbox for each checkout; `server/src/controlplane.ts`: comparing the `xcitedb` folder with a server, deploying it, and bringing a server's version into the files, through the project's own `@xcitedbs/client`; `server/src/jsontext.ts`: changing one value in a JSON or YAML file and leaving the rest as it is written; `server/src/backend.ts`: the Backend tab's questions, function runs and access checks; `server/src/xciterules.ts`: rules in plain words; `server/src/xcitedebug.ts`: what went wrong, which rule decides, and calls in throwaway test sessions; `server/src/xcitetests.ts`: the calls kept as tests in `xcitedb/calls`; `server/src/backendtools.ts`: the agents' tools for it
- `server/src/publish.ts`: publishing; what is particular to Vercel is one object, `vercel`, so another host is another such object. `server/test/fake-vercel.mjs` stands in for its program (`LIGHTSHELL_VERCEL`)
- `server/src/toolset.ts`: tools written once for all agents, and the MCP address for those that run as another program
- `server/src/suggest.ts`: commit messages written by Claude
- `server/src/update.ts` and `server/updater.mjs`: looking for a newer lightshell, and the program that brings it in and starts the server again
- `server/src/browser.ts`: the server-side browser behind Browser tabs
- `server/src/browserwatch.ts`: what goes wrong on a page; `server/src/browsertools.ts`: the browser tools given to agents
- `server/src/work.ts`: the work queue, kept as files in the project; `server/src/worktools.ts`: the tools Claude tabs get for it; `server/src/worktest.ts`: runs of the project's tests; `server/src/workscan.ts`: the scan of a project for what belongs in the queue; `server/src/workwatch.ts`: what a session is seen doing, and the report it is asked for; `server/src/mirror.ts`: the queue as GitHub issues
- `server/src/auth.ts`: access token, password and wrong-guess limits
- `server/src/net.ts`: which clients may use plain HTTP
- `server/src/selfsign.ts`: the certificate made for `--https`
- `server/src/manager.ts`: projects, tabs, running commands and conversations
- `server/src/index.ts`: HTTP, WebSocket and authentication
- `web/src`: React client; `ansi.ts` renders terminal output as text, `Term.tsx` is the terminal for full-screen programs, `Worktrees.tsx` is the Worktrees menu, `Changes.tsx`, `Issues.tsx`, `Pulls.tsx` and `Runs.tsx` are the git and GitHub tabs, `hub.ts` is how one tab asks something of another, `Palette.tsx` is the Ctrl+K box, `Backend.tsx` is the Backend tab, with one element of it in `BackendPart.tsx` and its forms in `backendForms.ts`, `Publish.tsx` is the Publish panel, `Work.tsx` is the Tasks tab, with its graphics in `WorkViz.tsx`, its side panel in `WorkPanel.tsx` and its styles in `work.css`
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
- Publishing: hosts other than Vercel, a preview for each branch, undoing the backend
- XCiteDB: moving the key for live data to another computer, starter apps, restore points for data, a trace of each step inside a function
- Dragging tabs on touch screens
