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

- makes the project on XCiteDB, and a **sandbox** of it for this checkout: a
  separate, empty copy of the backend, in which nothing reaches live data;
- writes the sandbox's keys to `.env.local`, after making sure that git ignores
  that file;
- installs `@xcitedbs/client` with the package manager the project uses (not in
  a project in another language, such as Python or Go);
- adds a section to `CLAUDE.md`, and to `AGENTS.md` if there is one, that tells
  your agent how to use XCiteDB and how to treat the keys.

Nothing is committed. **Ask Claude to set it up** writes a first request into
an agent tab, for you to read and send.

## Sandbox and live

Beside the tabs it says **Sandbox**: your app, the Browser tab and the agents
work with the sandbox of this checkout. Live data is changed only by your
published app, and by you with **Publish**.

- Each git worktree gets a sandbox of its own, which goes when the worktree is
  removed. When your XCiteDB plan has no room for another, the worktree shares
  the main checkout's.
- A sandbox is made as strict as live, and has two made-up people, Alice and
  Bob, to try things as.
- XCiteDB applies access rules in a sandbox only to requests that ask for it.
  lightshell's Browser tab and checks ask for it. **An ordinary browser outside
  lightshell does not**: there, against the sandbox, everything is allowed.

A project connected before there were sandboxes says **Live data** instead.
Click it, then **Make a sandbox**. That puts the sandbox's keys in `.env.local`
and takes the key for live data out of it.

## The Backend tab

Click **Sandbox**, or use **+ → Backend**.

| Part | What it shows |
|---|---|
| **Data** | What the app saved, as folders and documents |
| **People** | Who signed up. **See the app as Alice** opens the Browser tab signed in as her |
| **Functions** | Each function's runs, errors and logs. **Try it** calls one in the sandbox |
| **Rules** | Who may do what, in plain words |

**Check who can do what** tries every place that has data or a rule, as a
visitor and as another signed-in person, and lists what is unsafe. It is a
help, not a proof: it does not look inside your functions or at rules that
depend on what a document holds.

The switch on the right shows **Live** instead, to look at only.

Functions and rules are files in `./xcitedb`. **Update from files** brings them
into the sandbox; agents do that themselves.

The rest is where you work already:

- **Browser tabs** can show the page as a test person. When a request or a
  function fails, a pill says so, with the reason and the function's log, and
  **Fix this** hands it all to your agent.
- **Changes tabs** and the review of a task say in plain words which functions
  and rules changed; a review also checks who can do what.
- **Tasks** shows the published app, and functions that fail there.
- **Ctrl+K** finds functions, rules, people and top folders of data.
- **Claude and Codex** have [tools for all this](agents.md#tools-for-the-backend).

## Publish

**Publish** is there when the project has a site, with or without XCiteDB. The
site goes to [Vercel](https://vercel.com), to your own account: install its
command line tool (`npm install -g vercel`) and sign in (`vercel login`) once.
Vercel's free plan is for
[personal, non-commercial use](https://vercel.com/docs/limits/fair-use-guidelines).

The panel first shows what would change and what the access check found. The
button then

1. runs the tests and builds the site; if either fails, nothing is published;
2. looks for secret keys in what was built, and stops if it finds one;
3. brings your functions, rules and settings to live, exactly those you were
   shown: if something changed meanwhile, XCiteDB refuses;
4. puts the site on Vercel with the live address and the public key;
5. lets the site's address use the backend, opens it, and says how that went.

Good to know:

- What is published is the files as they are now, committed or not.
- Sandbox data is not published.
- **Go back to the version before** changes the site back, not the functions,
  rules or data. Vercel's free plan goes back one version only.
- Vercel gets the public key and no other. If your site has server code of its
  own that needs a secret key, add that key in Vercel's settings yourself.
- A project that is on Vercel already is not written over by one of the same
  name. To publish to it, run `vercel link` in the project's folder first; that
  command may write over `.env.local`, so keep a copy.

## The keys

| In `.env.local` | For |
|---|---|
| `XCITEDB_API_KEY` | The sandbox: development, and XCiteDB's own tools |
| `VITE_XCITEDB_PUBLIC_KEY` | The browser. The sandbox's here, live's in the published site |
| `XCITEDB_TEST_KEY` | Automated tests. It works only inside a test session |

The key that can change live data is not in the project. It is in
`xcitedb.json` in lightshell's data folder, readable by your user only. This
keeps agents from coming across it; it does not stop a program that goes
looking, as agents run as your user. To deploy from CI, make a key for it on
XCiteDB's site.

If you lose that file, or connect from another computer, lightshell can no
longer publish the backend or make sandboxes for the project.

`.env.local` may also have `XCITEDB_ADMIN_EMAIL` and `XCITEDB_ADMIN_PASSWORD`:
the first user of your live app, whose password XCiteDB shows only once.

Keys that are there are never written over by connecting: to connect a project
anew, remove its `XCITEDB` lines first.

## Your account

Your password goes to XCiteDB and is not kept. The session is held in the
server's memory, so that the next project does not ask again, until you press
**Sign out** or lightshell restarts.
