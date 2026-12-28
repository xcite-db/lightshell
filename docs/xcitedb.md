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

Functions, access rules, sign-in settings, agents, plugins and the rest are
files in your project's `xcitedb` folder: the *control plane*. The Backend tab
shows how these files compare with what runs in the sandbox and live, and is
where you look at them, change them and deploy them. The data itself is not
shown here; use XCiteDB's own site for that.

### What is deployed

The tab opens with everything that differs, for the sandbox and for live:

| It says | Which means |
|---|---|
| **not deployed yet** | It is in your files only |
| **the files differ** | You or an agent changed the file since it was deployed |
| **changed on the server** | Somebody changed it there, not through your files |
| **no longer in the files** | Its file was deleted; the server still has it |
| **only on the server** | It was made there and never had a file |
| **XCiteDB would refuse it** | With the reason, and how to put it right |
| **the file does nothing** | XCiteDB does not read a file of this name |

Click one to see the lines that differ. For something that was changed or made
on the server you choose: deploy your files over it, or press **Take what live
has** (**Bring it into the files**) to have the server's version in your files.

- **Deploy to sandbox** brings this checkout's files to its sandbox.
- **Deploy to live…** first lists what would change, and asks. What only the
  server has stays there unless you tick it. If the files or live changed since
  you looked, nothing is deployed and you are shown the new list.

Data is never touched by deploying. If XCiteDB refuses part of a deploy, the
tab says what did go through and what did not.

### Looking around, and changing things

The list on the left has all of the control plane, with a box to search it.
Common settings, such as which sites may use the backend, how people sign in
and what a function may reach, have a form; everything has its file to edit. Saving changes
the file, and nothing else in it. It takes effect when you deploy.

**Secrets** lists the passwords and keys your functions and plugins name, and
whether they are set. A value you type goes straight to XCiteDB, never into a
file, and cannot be read back.

A function's page also has **Try it**, which calls it in the sandbox, and its
latest runs with errors and logs. **Live runs** shows how it did for your users.

**Who can do what** tries every place that has data or a rule, as a visitor and
as another signed-in person, and lists what is unsafe. It is a help, not a
proof: it does not look inside your functions or at rules that depend on what a
document holds. Below it you can ask about one case, such as whether Alice may
change `/posts/1`, in the sandbox or live, and are told which rule decides.

### When something goes wrong

**What went wrong** lists the functions that failed and the requests that were
refused in the last seven days, in the sandbox or live. The same thing again
and again is one entry. Open it for the error, what the function logged, and
what XCiteDB says would help.

- **Why?** tells which rule or setting refused a request.
- **Fix this** writes a message with all of it for your agent. A live user's
  email address is left out; read the rest before you send it, as errors and
  logs can hold data of your users.
- **Run it on a copy of live…** calls the function again in a copy of live that
  is thrown away afterwards, as a visitor or as the person it failed for. It
  sees the live data as it is now, with the live code or with the code in your
  files, so you can see whether a fix works before you deploy it. Nothing it
  does reaches live, and nothing is sent to other services, by mail or to the
  person. (XCiteDB can copy only live in this way, not a sandbox.)

XCiteDB does not keep what a function was called with. lightshell remembers it
for calls made from the Backend and Browser tabs, until it restarts; for others
you fill it in.

### Versions of a function

A function's page has **Versions**: the code of its last deploys, what differs,
and a way back. Going back changes what runs at once, in the sandbox or live,
and leaves your files alone, so the next deploy from lightshell brings the code
of your files again. Only the code goes back, not the function's settings.
XCiteDB does not hand code out; lightshell shows the differences when it finds
that code in git or deployed it itself.

### Tests

A test is a call of a function with what should come of it. Try a function in
the sandbox and press **Keep as a test…**, or ask your agent for some. Each
runs against your files as they are, in a session of its own that begins empty
apart from Alice, Bob and the data the test names. **Publish** runs them first,
and stops when one fails.

They are files, one for each function, such as `xcitedb/calls/addPost.json`:

```json
{
  "calls": [
    {
      "name": "A post can be added",
      "as": "Alice",
      "input": { "title": "Hello" },
      "before": { "/settings": { "open": true } },
      "expect": { "answer": { "by": "{{Alice}}" } },
      "data": { "/posts/hello": { "title": "Hello" }, "/drafts/hello": null }
    }
  ]
}
```

| Part | Means |
|---|---|
| `as` | `Alice` or `Bob`; without it, somebody not signed in |
| `before` | Data that is there before the call |
| `expect` | `{"answer": …}`: what the answer has at least. `{"error": "…"}`: it fails, saying this. Without it: it works |
| `data` | What is there afterwards, at least; `null` for what must not be there |
| `outside` | The profile that answers for other services |
| `{{Alice}}`, `{{Bob}}` | Their user ids, which differ each time |
| `{{any}}` | Some value, whichever |

Nothing is sent to **other services** in a test. For a function that needs one,
make a set of made-up answers under **Tests**: for each host, an answer you
write, a refusal, or the real service. XCiteDB calls this a *profile* and takes
it from the live project, so press **Put it on live** first; only tests that
name it use it. What plugins answer, such as an AI model, can be recorded
instead: that runs all tests with the real secrets and really asks the plugins,
which can cost money.

### Projects set up without lightshell

A project that has an `xcitedb` folder and keys of its own works too, whatever
its variables are called. lightshell leaves its key files as they are:

- The app goes on using its own keys. A sandbox made in the Backend tab is for
  deploying to and trying functions in; the Browser tab cannot show the app as
  Alice there.
- To compare with live, lightshell needs a live secret key. It uses the one in
  the project's `.env` or `.env.local`, or asks you for one and keeps it in its
  own folder.
- If the project has a deploy command of its own, the tab names it. Deploying
  from the tab does not run it.

### Where you work already

- **Browser tabs** can show the page as a test person. When a request or a
  function fails, a pill says so, with the reason and the function's log, and
  **Fix this** hands it all to your agent.
- **Changes tabs** and the review of a task say in plain words which functions
  and rules changed; a review also checks who can do what.
- **Tasks** shows the published app, and functions that fail there.
- **Ctrl+K** finds every part of the control plane.
- **Claude and Codex** have [tools for all this](agents.md#tools-for-the-backend).

## Publish

**Publish** is there when the project has a site, with or without XCiteDB. The
site goes to [Vercel](https://vercel.com), to your own account: install its
command line tool (`npm install -g vercel`) and sign in (`vercel login`) once.
Vercel's free plan is for
[personal, non-commercial use](https://vercel.com/docs/limits/fair-use-guidelines).

The panel first shows what would change and what the access check found. The
button then

1. runs the project's tests and the [calls kept as tests](#tests), and builds the
   site; if any of these fails, nothing is published;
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
