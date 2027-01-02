# Crosswise

A self-hosted assistant for Claude, GPT or both, where with both they check each other's work. Agents can run commands in
your projects after your approval, you watch them in a live terminal and preview, and you can
reach it all from your phone over Tailscale.

> Early work in progress. Crosswise is a working name.

![A coding task in the shop project: Claude made the change, the tests passed and GPT's review passed, ready to merge](docs/screens/task.webp)

## What it does

- **Two models check each other.** With both AIs set up, one model does the task, and the other
  vendor's model reviews it in a fresh context. With one, it reviews its own work in a fresh session. It sees only the ask, the result and the evidence the result relied on.
  If the reviewer still disagrees after one revision, you see both views and decide. On **Auto**,
  the review runs only where it's worth its tokens: big or risky changes, and answers you
  double-check.
- **Every write waits for you.** Commands, comments and anything else that changes something
  pause for your approval, with the other model's review of the proposed action beside it.
- **Commands in your projects.** Agents can run tests, builds and dev servers in folders you list.
- **Live terminal and preview.** Watch each command's output as it runs, and open a dev server an
  agent started right inside the app, at desktop or phone width.
- **A task queue.** Give coding tasks in any project; up to three run at the same time, each in
  its own folder and checked by tests and the other model before you merge it.
- **Phone access over Tailscale.** Reach Crosswise from your phone on your own tailnet only,
  never the public internet.
- **Notifications.** Your phone and computers hear when a task needs you, is ready, or stopped,
  even with the app closed.
- **A workspace for your projects.** Home shows what needs you across every project; each project
  has one box to ask about it or give it a change, with its tasks, answers, changes, terminal and
  preview.
- **Live view.** A small 3D office: each running task gets a desk, and the AIs are little people at
  work. The one checking stands beside the desk, a note shows what it found to fix, and the desk
  light shows the tests (green passing, amber running, red failing). Finished work rests on the
  couch for a while. Click anyone for a short summary, with Open task and Stop. On a phone the desks
  are numbered, with the list under them.
- **Notes and a morning brief.** Tell it how you like things done, and get a daily brief from GitHub.

## Screenshots

These use made-up demo projects.

**Home:** what needs you across every project, and each project at a glance.

![Home, with one task ready to merge, two projects and a recent answer](docs/screens/home.webp)

**Live view:** each running task gets a desk. Here GPT checks Claude's cart fix, GPT writes a
changelog, and a finished task rests on the couch.

![The live office, with two desks at work and a finished task on the couch](docs/screens/office.webp)

**Settings:** pick Claude, GPT or both, by your plan's sign-in or an API key, each checked live.

![Settings, with Claude and GPT both signed in](docs/screens/settings.webp)

**On your phone:** a project's tasks, and the office with its list.

<p>
  <img src="docs/screens/phone-project.webp" width="300" alt="A project's tasks on a phone: one ready to merge, one being reviewed, one up next">
  <img src="docs/screens/phone-office.webp" width="300" alt="The live office on a phone, with numbered desks and the list under them">
</p>

## How I use it

I run Crosswise on my Mac with my Claude Code and Codex sign-ins, so it needs no API keys, and
open it from my phone over Tailscale. From the phone I start tasks, approve the commands the agents
want to run, and check the result in the terminal and preview.

## Quick start

**Node 22.19 or newer** (check with `node -v`; with nvm, `nvm install` in the folder reads
`.nvmrc`), pnpm 10 and git.

```sh
git clone https://github.com/Mitanshu21/crosswise.git
cd crosswise
pnpm start
```

Then open `http://127.0.0.1:8787`. `pnpm start` is also how you start it every time: it installs
and builds only when something changed, then says how it reaches each model and starts the server.

**Your AIs.** You need Claude, GPT or both, and you pick them in the app, under **Settings, Your
AIs**. Nobody needs both subscriptions. For each one, choose how Crosswise reaches it:

- **Subscription:** your Claude Pro or Max plan through Claude Code, or your ChatGPT plan through
  Codex, signed in on this computer (`claude auth login`, `codex login`). On a Mac, the Codex
  inside the ChatGPT app is found too. Only these can make code changes in the task queue. The
  CLI sign-ins are for personal use on your own computer.
- **API key:** an Anthropic or OpenAI key, paid per use. It can answer and review, but not edit
  code.
- **Off.**

Each AI is checked live: a subscription by the CLI's own sign-in status, a key by asking its API
for the list of models, which costs nothing. When one doesn't work, Settings says why and the
command that fixes it. **Save and restart** saves your choice and restarts Crosswise in a few
seconds to use it; commands running in Terminal stop, and a running task starts again. Changes are
made only on the computer that runs Crosswise, never from your phone. The choice is kept in
`~/.crosswise/start.json` and keys in `~/.crosswise/keys.json`, readable by you alone.

With nothing chosen, `pnpm start` uses what it finds: an API key in the environment, then a CLI
you're signed in to, or an `ant auth login` sign-in for Claude. With nothing at all, it still
starts, and Home asks you to set up an AI. What you set in the environment, such as
`ANTHROPIC_API_KEY` or `CROSSWISE_ONE_AI`, wins over the app, and Settings says so:

```sh
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
export OPENAI_API_KEY=...
pnpm start
```

**With only one AI.** If `pnpm start` finds only one, it still runs: that AI reviews its own work
in a fresh session that sees the ask, the result and its evidence, never how the work was
reached; for a code change it gets the diff and the test results but not the editor's own summary.
Its reviewer is told to look for what's wrong. It still catches less than a second AI, since a model shares blind spots with its own kind,
so every such task says **Same-AI review**, and Settings shows how to add the other.

To use it from your phone, with Tailscale on this computer, open **Use on your phone** in the app
and press **Turn on phone access**. Crosswise restarts in a few seconds and shares itself with
your own devices on your tailnet only, never the internet. It's remembered, and **Turn off phone
access** stops it. From a terminal, `pnpm start --phone` and `pnpm start --no-phone` do the same.

Turning it on finds this computer's Tailscale name and your login, makes an access token (kept in
`~/.crosswise/token`; the browser you pressed it in keeps it too), and runs the `tailscale serve`
commands. It leaves alone any port Serve already uses for something else, and offers the next
port to try. If it can't finish, Crosswise starts without phone access and the guide shows what
Tailscale said, with its link when Serve needs turning on. The button works only on the computer
that runs Crosswise, started with `pnpm start`.
The details are in [On your phone, over Tailscale](#on-your-phone-over-tailscale).

You can also run the server yourself with your own settings, after `pnpm install` and
`pnpm build`: `node apps/server/dist/main.js`.

Add your projects in the app. Any setting from [Configuration](#configuration) still works with
`pnpm start`, and wins over what it picks:

```sh
CROSSWISE_PROJECTS=/path/to/project pnpm start
```

## Using it

**Chats.** Type what you want done and press Enter; Shift+Enter starts a new line. On a phone,
Enter adds a line and the button sends. The doer works on it, the reviewer checks it, and the board
shows both. Every model call counts against your token budget for the task. A chat that ends
without an answer says why and has **Ask again**.

**Approvals.** When an agent wants to do something that changes anything, the task stops and
shows the action with the other model's review. Nothing runs until you approve it.

**Projects.** Your project folders come from `CROSSWISE_PROJECTS` and from the ones you add in the
app with **Add project**, which lists the git projects it finds in your home folder and asks once
before adding one. An added folder must be the top folder of a git project inside your home
folder, not a hidden one or one inside another project. Removing an
added project waits until nothing runs in it and its queued tasks are merged or discarded, and it
also removes the commands you allowed there. Adding is on when Crosswise listens on this machine
only; `CROSSWISE_ADD_PROJECTS=0` turns it off.

**Commands.** In your project folders, agents can run commands, such as
tests, a build or a dev server. Some run without asking:

- **Reading inside the project:** `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `rg`, `find`,
  `tree`, and `git status`, `log`, `diff`, `show` and `blame`. Crosswise reads each one as `/bin/sh`
  would, and asks instead when it has a pipe, `;`, a redirect, a variable or a glob, names a file
  outside the project (also through a link), or uses a flag that writes, runs a program or follows
  links, such as `find -exec` or `rg --pre`. git reads ask in a repository whose own settings make
  git run a program, such as `core.fsmonitor`.
- **The project's test and build commands:** `pnpm test`, `npm run build`, `yarn lint`,
  `cargo test`, `go test ./...`, `make test` and the like, and the test and setup commands you set
  in **Project settings**.

Anything else asks, with **Allow once** first, then **Always allow…** and **Deny**. Always
allow asks two things, and starts on the narrowest answer to each:

- **What:** exactly this command, word for word, or a pattern of its first two words, such as
  `pnpm test *`, which also covers plain words after them. A pattern still asks for anything with
  shell syntax or a glob, anything that always asks, places outside the project, and flags that run
  another program, such as `-exec`. `node *` or `python -c *` is never offered.
- **Where:** in this project, or in all projects, including ones you add later.

Always allow isn't offered for commands that delete files or data, install, push or fetch, use the
network, run as another user, throw away uncommitted work, or reach outside the project; those ask
every time. You can see and remove what you allowed under **Settings**.

**Approvals.** Each project picks how its commands are approved, under **Project settings**,
**Approvals**. A change applies at once, to running tasks too.

- **Ask**, the default: you approve each command in chats, and coding tasks run only the commands
  above and the ones you allowed.
- **Auto:** the other AI checks each command with the ask and what led to it, and runs it when it
  finds it routine and safe and is sure enough. When it has doubts, a chat asks you and a coding
  task goes without the command. Each check costs a short review's tokens. With one AI, a fresh
  session of it checks.
- **Trusted:** commands run without asking and without a check. A script the AI writes then runs
  as you and can do what you can, so use it only where you'd let it change things freely.

In every mode, reads and tests never ask. Commands that always ask still do in chats, and are
refused in coding tasks. Each chat and coding task lists the commands that ran without asking,
and who let them. Approval cards show what a command is for, in the AI's own words, beside the
command itself and the other AI's view of it.

**The workspace.** **Home** lists what needs you, approvals and coding tasks to merge or look at,
then your projects and recent chats. Each project's page shows its branch, files not committed and
commits not pushed, with **Push**, and these tabs:

- **Tasks:** one box, then the project's coding tasks as a plain list (needs you, working, up next,
  done) with its **Answers** beside them on a wide screen and below them on a phone. Open a task
  to see its progress, checks and changes.
- **Changes:** the files not committed and the commits `origin` doesn't have.
- **Terminal:** every command run in it, with live output, and a way to stop one. It shows output
  only: nothing typed there reaches the command.
- **Preview:** below.

**The project box.** Ask about the project or describe a change in the one box at the top of
**Tasks**, and press **Send**; there's nothing to choose. A question is answered right there, in
the project: the answer opens in place, with **← Back** to the list. A change becomes a task in
the queue. The box decides from your words, and says under it which it will do before you send.
If an answer should have been a change, **Make this change** on it makes it a task in one press.
Both models can read the project's code, list its files and search it, held to its folder; files
that usually hold secrets, such as `.env` files and private keys, are never read or searched. You
can also pick a project in the ask box on **Home**.

**Who does it, and who reviews.** Claude does the work when it can here, otherwise GPT. A
review is a second AI call that reads the whole diff or answer, so Crosswise reviews only where
it's worth the tokens. **Review** beside **Send** sets when, for that message, and starts on the
project's setting:

| Choice     | What's reviewed                                                            | What it costs                                    |
| ---------- | -------------------------------------------------------------------------- | ------------------------------------------------ |
| **Auto**   | Big or risky changes. Answers wait for **Double-check**                    | A review's tokens only where one is worth it     |
| **Always** | Every change and every answer                                              | A review's tokens every time                     |
| **Off**    | Nothing: only the tests check a change, and the task says **Not reviewed** | No review tokens; with no tests, no check at all |

On **Auto**, a change skips the review when the tests passed and it's small: up to 20 lines in up
to 3 files, or documentation (`.md`, `docs/`, the license or changelog) up to 200 lines. A change
is always reviewed when it's bigger, has no tests to check it, deletes a file, changes a file that
isn't text, or touches dependency lists, CI, secrets files, or a path about sign-in, sessions,
tokens, payments, billing, permissions or migrations. A change that fails its tests goes back to
the AI with their output instead of a review. Each task says which, and why, such as "Review
skipped: 4 lines in 1 file, tests passed", and shows the tokens it used.

An answer on **Auto** isn't reviewed, to save tokens. **Double-check** on it has the reviewer read
the answer and what it rested on, once, and says whether it agrees or what it found wrong. An
action that would change something is always reviewed and waits for your approval.

The reviewer is the other AI: two different models share fewer blind spots, so one catches more
of what the other missed. **Project settings** can make it the same AI in a fresh session, which
catches less and is marked **Same-AI review**, and set the project's own starting choice.

**Preview.** Shows a dev server an agent started, such as `npm run dev`, live in the app, at full
width or a phone's. Crosswise notices the local address the command prints, like
`http://localhost:5173/`, and shows it through its own port, `CROSSWISE_PREVIEW_PORT`.

**Notes.** In **Settings**, tell Crosswise about yourself and how you like things done. Every new
task reads them, and only you can change them: nothing a model reads or writes can.

**Morning brief.** With the GitHub tools on, **Brief me now** in **Chats** starts a brief, and
`CROSSWISE_BRIEF_AT` starts one every day. Each brief is a real run of both models.

## Task queue

Add coding tasks like a to-do list, in any of your projects, and Crosswise starts them in order,
with the other vendor's model checking each one. Up to three run at the same time, across all
projects, each in a folder of its own; pick from 1 to 5 in **Settings**, **Tasks at once**. More
finish sooner but use your AI plan's limits faster. A task that waits for a free place says so.
Tasks in the same project that change the same lines can conflict when you merge the second:
Crosswise leaves your project as it was and offers to redo it on the latest code. It is on when
at least one of Claude Code or Codex is signed in (`CROSSWISE_CLAUDE_CODE=1` or
`CROSSWISE_CODEX=1`) and works in your project folders.

For each task:

1. **Its own folder.** Crosswise makes a git worktree and branch for it, under
   `~/.crosswise/worktrees`, from the commit your project is on. It waits while your project has
   uncommitted changes, and starts by itself once they're committed. The task shows how many
   files and which ones, and says when they keep changing, as when an editor, a dev server or
   another agent is writing there. **Use last commit** starts it now from your last commit
   without those files, and leaves them as they are; merging it later still needs them committed
   or stashed. Crosswise never commits your files for you.
2. **The agent edits.** Claude Code gets only its file tools and Codex only its patch tool, both
   held to that folder, with no shell and no web. Commands go through Crosswise, and only the
   ones that run without asking in a project (see **Commands** above: reads inside the task's
   folder and the project's test and build commands), its test and setup commands, and ones you
   allowed for good there run; anything else is refused, since nobody is asked during a task.
   Each command shows in **Terminal**.
3. **Crosswise checks.** It commits the change, runs the project's test command, and the other
   vendor's model reviews the real diff with the test output, when the review choice calls for one
   (see **Who does it, and who reviews** above).
4. **One more try.** If the tests fail or the reviewer objects, the agent gets one more try with
   the reasons. Failing again stops the task, with its folder kept for you to look at.
5. **You merge.** A ready task merges into the branch it started from, in your project folder, on
   your tap, when that branch is checked out with nothing uncommitted. **Push** sends that branch
   to `origin`, never forced.

**Changing a task after you give it.** Open it; the box under it, **Add to this task**, takes
more instructions at any point until it's merged, and says before you send what will happen. A
task still waiting starts with them. A running one stops its current try and starts again with
them, keeping its work so far in its folder; that try doesn't count as a send-back. A ready or
stopped one goes back in line to make the change on its own branch, then is tested and reviewed
again, with two tries and its own token limit for that round. The reviewer checks the change
against the task and everything you added. A task that hasn't started also has **Edit**, to
rewrite it. After you give a task, the line under the box has **Open it**, for when you think
of something straight away. To change something already merged, give a new task.

Add and follow tasks on the project's **Tasks** tab. Each row shows where the task is and one line
about it; a task that is Waiting or Stopped says why, such as "Review failed twice" or "Codex
isn't installed here", with the fix one press away, and a ready task can
be merged from the row. Every row in **Needs you** has **Remove**, which takes it off the list;
one with work in it asks once more first, since removing deletes its folder and branch. A task
that made no changes offers **Ask instead**, which asks it as a question in the project and
removes the task. A question that went to the queue anyway, as with an older version, shows
as **Answered** under Done, with its reply as the answer, and doesn't wait on you. Open a task to
see its stages, how many files it
changed with lines added and removed, the test result, the review and the diff. A project with no
commits yet waits for its first one. Pause and resume the queue beside the project page on a wide
screen, or in **Settings**.

**Review of changes**, in each project's settings, is described above.

Set each project's test command, and a setup command such as `pnpm install` for a fresh folder,
in **Project settings**. Both run without asking, in every task folder, so set only commands you
trust there. Crosswise commits with the project's git hooks off. Changes to CI settings, secrets
files and dependency lists are flagged on the task.

Spend is capped in tokens, counted from what each CLI reports when it finishes. A task that
passes `CROSSWISE_QUEUE_TASK_TOKENS` stops. When the queue passes
`CROSSWISE_QUEUE_RUN_TOKENS` since you last resumed it, it pauses, and the tasks it was on wait to
start again. Cache reads count, so the numbers run high; the defaults, 5,000,000 and 30,000,000,
are starting points to change, not estimates. The queue is kept in `~/.crosswise/queue.json`, and
a task cut off by a restart starts again from its last commit.

## Notifications

Crosswise can tell your phone and computers when a task needs you, is ready, or stopped, even
with the app closed. Turn it on under **Settings**, **Notifications**, on each device, or with
**Turn on** on Home the first time. Each device picks what it hears about:

- **Needs you:** a command waits for your OK, or a task waits on you.
- **Ready:** an answer is ready, or a change is ready to merge.
- **Stopped:** a task stopped, or an answer couldn't be finished.

Tap a notification to open its task. Nothing shows while Crosswise is open in front of you, and a
newer notification about the same task replaces the last one. While you're using Crosswise on any
device, a **Ready** notification waits 2 minutes before it goes to your other devices, and isn't
sent at all if you open the task in that time or already have it open. **Needs you** and
**Stopped** go at once. **Send a test** checks the whole
way, from this computer through your browser's push service to the device. Settings also lists
the other devices that get them, so you can remove one.

- **Where it works:** Chrome, Edge, Firefox and Safari on a computer, at `http://127.0.0.1` or the
  `https://` Tailscale link. On Android, in Chrome or the installed app. On iPhone and iPad, only
  in the app added to the Home Screen (iOS 16.4 or later). The `http://` fallback link can't have
  them, because browsers allow notifications only over HTTPS.
- **If none arrive:** on Android, check that Chrome, or the installed app, may show notifications
  and isn't kept from running in the background by battery saving. On a computer, check the
  system's notification settings for your browser, and Focus or Do Not Disturb.
- **What leaves this computer:** each notification goes to your browser's push service (Google
  for Chrome, Mozilla for Firefox, Apple for Safari, Microsoft for Edge) encrypted for that one
  device, so the service can't read it. It holds a task's title and the first line of its ask.
  Crosswise posts only to those services' addresses, and sends nothing until you turn
  notifications on for a device. Its signing key and the devices are kept in
  `~/.crosswise/notifications.json`, readable only by you.

## Your own sign-ins

Calls through Claude Code or Codex count against your plans' limits and start a process each. The
CLI gets none of its own tools and runs none of your settings, hooks or plugins: it gets
Crosswise's tools only, through a Model Context Protocol server on 127.0.0.1 that needs a fresh
token each time, so every write still waits for your approval here. Usage is known only when the
CLI finishes, so the token budget can't stop a run partway. It is for personal local use only:
Anthropic doesn't allow apps to offer claude.ai login to other people, so anyone else needs API
keys.

## Storage

Tasks live in memory unless `CROSSWISE_DATABASE_URL` points at Postgres; the table is created on
first start. Use one server per database. Notes and morning briefs are kept there too; without a
database a restart forgets briefs already run. Database tests run when
`CROSSWISE_TEST_DATABASE_URL` points at a scratch database.

## Security notes

- **Commands run as you**, with your permissions, so an approved command can do anything you can.
  Settings whose names look like secrets (`*_KEY`, `*_TOKEN`, `*_PASSWORD`, `*_URL` and similar)
  are left out of their environment so they aren't picked up by accident, but a command that goes
  looking can still find them.
- **A command you allowed for good** runs whatever the folder's scripts and Makefile say at that
  time, including changes an agent made, and only in a folder with its own `package.json`,
  `Cargo.toml`, `go.mod` or `Makefile`, so it never picks one up from a folder above.
- **Processes.** Commands run with `/bin/sh` in their own process group. Stopping a command, or
  its task, stops that group; a program that moved itself out of the group keeps running. A server
  an agent started keeps running until it is stopped or Crosswise exits; if Crosswise crashes, you
  stop it yourself.
- **Terminal limits.** Crosswise keeps the last 512,000 characters of each command's output and
  the 50 most recent finished commands; the terminal opens with the last 256,000 characters. After
  a dropped connection it picks up where it left off, and on a slow link it skips older output to
  stay current, marking the gap.
- **The preview is another origin**, so its pages can't read your token or call the Crosswise API.
  It forwards only to ports a running command printed, passes WebSockets for live reload, and,
  with `CROSSWISE_TOKEN` set, lets in only a browser the app sent there. It exists only with
  `CROSSWISE_PROJECTS`, speaks plain HTTP, and needs its port free and reachable wherever the app
  is opened. Every dev server shares its origin, so service workers are off there.
- **Commands only work while Crosswise listens on localhost**, and need `CROSSWISE_TOKEN` when
  `CROSSWISE_ALLOWED_HOSTS` is set.
- **Behind a reverse proxy**, list its host name in `CROSSWISE_ALLOWED_HOSTS` and have it pass the
  browser's Host through (`proxy_set_header Host $host;` in nginx): a browser's Origin must match
  the Host the server sees, port included.

## On your phone, over Tailscale

The quickest way: open **Use on your phone** in the app. It checks each step live (Tailscale on
this computer, Crosswise shared with your devices, Tailscale on your phone), says what to do for
any that fails, and then shows the link with a QR code. The QR code carries your access token
after `#`, which browsers never send to a server, so your phone signs in by itself; show it only
to your own phone. It checks when you open it, when you come back to it and when you press Check
again, and in between only for two minutes while a step waits on you. It changes Tailscale only
when you press Turn on or Turn off phone access, and never turns Funnel on.

Crosswise stays on this machine, and [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)
makes it reachable from your other devices on your tailnet only, over HTTPS. Never use Funnel for
it: that would put it on the public internet, and Crosswise refuses Funnel traffic anyway.

```sh
CROSSWISE_TOKEN=$(openssl rand -hex 24) \
CROSSWISE_TAILSCALE=mac.tail1234.ts.net CROSSWISE_TAILSCALE_USERS=you@example.com \
CROSSWISE_PROJECTS=/path/to/project node apps/server/dist/main.js
tailscale serve --bg --https=443 http://127.0.0.1:8787
tailscale serve --bg --https=8443 http://127.0.0.1:8788    # the preview, with CROSSWISE_PROJECTS
```

Then open `https://mac.tail1234.ts.net/` on your phone and enter the token once. Crosswise prints
these commands with your ports when it starts. `CROSSWISE_TAILSCALE` is this machine's Tailscale
name, shown by `tailscale status`, and `CROSSWISE_TAILSCALE_USERS` lists the Tailscale logins that
may come in that way. Any request that came through Serve, whatever Host it names, gets in only
when Serve says it comes from one of them, and the API still needs the token. Serve removes any
identity a browser sends and gives none to Funnel or tagged devices, so those are refused.
Use only these `--https` commands: `--tcp` or `--tls-terminated-tcp` would pass requests on
without that identity. `CROSSWISE_HOST` stays 127.0.0.1, and `CROSSWISE_TAILSCALE` can list more
than one name, comma-separated. `tailscale serve reset` turns off everything Serve shares. While `CROSSWISE_TAILSCALE` is set, Crosswise treats any
request with `X-Forwarded-Host` or `X-Forwarded-Proto` as one through Serve, so put no other proxy
in front of it then.

### Install it as an app

Opened at the `https://` link, Crosswise can be installed on your phone's home screen, where it
opens full screen like any other app. On Android, in Chrome's menu choose **Add to Home screen**
or **Install app**. On an iPhone, in Safari tap **Share**, then **Add to Home Screen**. The
installed app keeps the token you entered, so you enter it only once.

Without a connection it still opens, with the last page it loaded, and says it's reconnecting.
It keeps only the page and the app's own files. Tasks, approvals, your token and everything else
under `/api` always come from your computer and are never stored on the phone. The fallback link
below is `http`, so phones don't offer to install from it.

### If your phone can't open the link

First, on the computer:

- **Serve must be enabled for your tailnet.** If `tailscale serve` says `Serve is not enabled on your
  tailnet`, open the link it prints and enable it, with HTTPS certificates. Leave Funnel off.
- **Port 443 may be taken.** Another program on the computer, such as a web server in Docker, can
  hold port 443. Your phone may still get through while the link fails on the computer itself. To
  use another port, set `CROSSWISE_TAILSCALE_PORT=8444`, run the `tailscale serve` commands
  Crosswise then prints, and open `https://mac.tail1234.ts.net:8444/`.

If the link works on the computer but not on the phone, the phone probably can't look up the name:
only Tailscale's own DNS knows it. Check that Tailscale is connected, then try the link after each step:

1. **Android's Private DNS:** in Settings, search for Private DNS and choose Off or Automatic.
2. **Chrome's secure DNS:** Settings, Privacy and security, Use secure DNS, off.
3. **Tailscale's DNS:** in the Tailscale app's settings, turn on Use Tailscale DNS, then turn
   Tailscale off and on.

**The fallback link.** Crosswise also prints a link by the computer's Tailscale address, like
`http://100.101.102.103:8787/`, which needs no name lookup. Opened there, the app says if the
normal link doesn't work on that device. The same rules hold as for the normal link:

- It listens on the Tailscale address only, so it isn't offered to your local network or the
  internet, and Funnel can't reach it.
- Serve doesn't answer by address, so Crosswise asks Tailscale itself (`tailscale whois`) whose
  device each connection comes from. Only the logins in `CROSSWISE_TAILSCALE_USERS` get in; tagged
  devices and any address Tailscale doesn't know are refused, and an identity a browser claims is
  ignored. The API still needs the token.
- It is `http`, encrypted by Tailscale but with no certificate. **Open it only with Tailscale on:**
  without it, another network could answer at that address. For that reason the browser keeps the
  token only until you close the tab, and the normal link is the better one whenever it works.

It needs the `tailscale` command on the `PATH`, and the address when Crosswise starts, so start
Tailscale first. A firewall on the computer may ask to let `node` accept connections.
`CROSSWISE_TAILSCALE_IP=0` turns it off.

## Develop

```sh
pnpm install
pnpm check   # lint, build, typecheck, tests
```

`pnpm --filter @crosswise/web e2e` runs the app in a real browser, at a desktop and a phone size,
against a stand-in server with fixed data, so no model is called. It needs Chromium from
`pnpm --filter @crosswise/web exec playwright install chromium`; CI runs it on every change.

`pnpm --filter @crosswise/web shots` takes the pictures above from the built app, with made-up
demo data (`CROSSWISE_DEMO=1` on the stand-in server), into `apps/web/test-results/readme`.
Convert each to lossless WebP (`cwebp -lossless -z 9`) in `docs/screens`.

To work on the app with hot reload, run `pnpm --filter @crosswise/web dev` beside the server and
open `http://localhost:5173`; it sends `/api` calls to the server.

## Configuration

| Variable                            | Default                           | What it does                                                                                                                                                          |
| ----------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CROSSWISE_OPENAI_MODEL`            | `gpt-6.3-astra`                   | GPT model for both doing and reviewing                                                                                                                                |
| `CROSSWISE_ANTHROPIC_MODEL`         | `claude-opus-5-6`                 | Claude model                                                                                                                                                          |
| `CROSSWISE_CLAUDE_CODE`             | none                              | `1` runs Claude through your signed-in Claude Code CLI, for personal local use only                                                                                   |
| `CROSSWISE_CODEX`                   | none                              | `1` runs GPT through your signed-in Codex CLI, for personal local use only                                                                                            |
| `CROSSWISE_ONE_AI`                  | none                              | `claude` or `gpt` uses only that AI, which reviews its own work in a fresh session; `none` starts with none; `pnpm start` sets it from Settings                       |
| `CROSSWISE_HOST` / `CROSSWISE_PORT` | `127.0.0.1` / `8787`              | Where the API listens                                                                                                                                                 |
| `CROSSWISE_TOKEN`                   | none                              | Bearer token for every `/api` call; required off localhost                                                                                                            |
| `CROSSWISE_ALLOWED_HOSTS`           | none                              | Extra host names the API answers to, comma-separated (for a LAN name or reverse proxy)                                                                                |
| `CROSSWISE_WEB_DIR`                 | `apps/web/dist`                   | The built app to serve; without a build, only the API runs                                                                                                            |
| `CROSSWISE_DATABASE_URL`            | none                              | Postgres to keep tasks across restarts; without it they live in memory                                                                                                |
| `CROSSWISE_GITHUB_TOKEN`            | none                              | Turns on the GitHub tools. A fine-grained token with read access to contents, issues and pull requests; add write access to Issues or Pull requests to let it comment |
| `CROSSWISE_GITHUB_REPOS`            | none                              | Repositories the GitHub tools may touch, comma-separated `owner/name`                                                                                                 |
| `CROSSWISE_BRIEF_AT`                | none                              | Starts a morning brief from GitHub every day at this 24-hour time, such as `08:30`; needs the GitHub token                                                            |
| `CROSSWISE_TIMEZONE`                | the server's                      | Time zone for the brief, such as `Asia/Kolkata`                                                                                                                       |
| `CROSSWISE_PROJECTS`                | none                              | Absolute folders, comma-separated, that agents may run commands in; each command waits for your approval                                                              |
| `CROSSWISE_ADD_PROJECTS`            | on                                | `0` keeps the projects to `CROSSWISE_PROJECTS`, with none added while Crosswise runs                                                                                  |
| `CROSSWISE_PROJECTS_FILE`           | `~/.crosswise/projects.json`      | Where the projects you added are kept                                                                                                                                 |
| `CROSSWISE_QUEUE`                   | on                                | `0` turns off the task queue                                                                                                                                          |
| `CROSSWISE_QUEUE_FILE`              | `~/.crosswise/queue.json`         | Where the task queue is kept                                                                                                                                          |
| `CROSSWISE_WORKTREES`               | `~/.crosswise/worktrees`          | Where each queued task gets its own folder                                                                                                                            |
| `CROSSWISE_QUEUE_TASK_TOKENS`       | `5000000`                         | Tokens one queued task may spend, both models and both tries                                                                                                          |
| `CROSSWISE_QUEUE_RUN_TOKENS`        | `30000000`                        | Tokens the queue may spend before it pauses itself                                                                                                                    |
| `CROSSWISE_RULES_FILE`              | `~/.crosswise/command-rules.json` | Where the commands you allowed for good are kept                                                                                                                      |
| `CROSSWISE_PUSH_FILE`               | `~/.crosswise/notifications.json` | Where the devices that get notifications, and the key they're sent with, are kept                                                                                     |
| `CROSSWISE_PREVIEW_PORT`            | app port + 1                      | With `CROSSWISE_PROJECTS`, where the dev server preview listens, on the same host as the app                                                                          |
| `CROSSWISE_TAILSCALE`               | none                              | This machine's Tailscale name, like `mac.tail1234.ts.net`, to reach Crosswise through `tailscale serve`; needs `CROSSWISE_TOKEN`                                      |
| `CROSSWISE_TAILSCALE_USERS`         | none                              | Tailscale logins let in that way, comma-separated; needed with `CROSSWISE_TAILSCALE`                                                                                  |
| `CROSSWISE_TAILSCALE_PORT`          | `443`                             | The HTTPS port `tailscale serve` gives the app                                                                                                                        |
| `CROSSWISE_TAILSCALE_IP`            | on                                | `0` turns off the fallback link by this machine's Tailscale address                                                                                                   |
| `CROSSWISE_TAILSCALE_PREVIEW_PORT`  | `8443`                            | The HTTPS port `tailscale serve` gives the preview                                                                                                                    |

## Layout

| Path                 | What it holds                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| `packages/core`      | Event bus, provider interface, agent loop with approvals, cross-check engine.                                |
| `packages/providers` | Claude and GPT adapters on the official SDKs. Keys come from the environment.                                |
| `packages/github`    | GitHub tools: list and read pull requests, issues and files, search, and comment (only after your approval). |
| `packages/shell`     | Runs commands in your project folders, the command tools, and the commands you allowed for good.             |
| `apps/server`        | HTTP API (tasks, approvals, a live event stream) that also serves the built app.                             |
| `apps/web`           | Vite + React app, with a 3D live view that loads only when opened.                                           |

`apps/web/scripts/size.mjs` fails the build if a chunk passes its gzip budget.

## License

[MIT](LICENSE)
