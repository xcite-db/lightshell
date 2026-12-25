# XCiteDB

[← Back to the README](../README.md)

[XCiteDB](https://xcitedb.net) is a database for apps, with user sign-in,
permissions, version history and functions that run on the server. It is made by
the makers of lightshell. Using it is up to you: lightshell does not need it,
and contacts it only once you ask to connect a project.

## Connect a project

Tick **Connect it to XCiteDB** in the form for a new project, or press
**Ctrl+K** in any project and pick **Connect to XCiteDB…**. (**Don't offer
this** takes the tick box out of the form in that browser; Ctrl+K still has it.)

1. **Sign in, or create an account** with an organization of your own. A new
   account has to confirm its email address: open the link in the email, then
   go on in the same box. Accounts with an authenticator app are asked for its
   code. Passkeys work only on XCiteDB's own site.
2. **Pick an organization** and a name for the project, and press **Connect**.

lightshell then

- makes the project on XCiteDB, with three keys;
- writes them to `.env.local`, after making sure that git ignores that file;
- installs `@xcitedbs/client` with the package manager the project uses (not in
  a project in another language, such as Python or Go);
- adds a section to `CLAUDE.md`, and to `AGENTS.md` if there is one, that tells
  your agent how to use XCiteDB and how to treat the keys.

Nothing is committed. **Ask Claude to set it up** writes a first request into
an agent tab, for you to read and send.

## The keys

| In `.env.local` | For |
|---|---|
| `XCITEDB_TEST_KEY` | Development and tests. It works only inside a test session, so it cannot change live data. |
| `XCITEDB_DEPLOY_KEY` | Deploying. It has full access to live data. |
| `VITE_XCITEDB_PUBLIC_KEY` | The browser. It may be public. |

XCiteDB's own tools and examples read `XCITEDB_API_KEY`. It is left unset, so
that no program uses either secret key by mistake. Give the deployment key to
the one command that deploys: `XCITEDB_API_KEY="$XCITEDB_DEPLOY_KEY" npm run deploy`. The safest
place for it is where you deploy from, such as your CI's secrets; you can then
delete it from this file. An agent that can read the project's files can read
it too.

The file may also have `XCITEDB_ADMIN_EMAIL` and `XCITEDB_ADMIN_PASSWORD`: the
first user of your app, whose password XCiteDB shows only once.

A git worktree has no `.env.local`; copy it from the project's folder. Keys
that are there are never written over: to connect a project anew, remove its
`XCITEDB` lines first.

## Your account

Your password goes to XCiteDB and is not kept. The session is held in the
server's memory, so that the next project does not ask again, until you press
**Sign out** or lightshell restarts.
