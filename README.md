# Crosswise

A self-hosted proactive assistant where Claude and GPT check each other's work, with a live 3D view of the agents that are running.

> Early work in progress. Crosswise is a working name.

## How it works

- **One model does the task, the other vendor's model reviews it** in a fresh context: it sees only the ask, the result and the evidence the result relied on.
- **One revise round.** If the reviewer still disagrees after the doer revises, you see both views and decide.
- **Every write waits for you.** Sends, posts, payments and deletes pause for your approval.
- **Live view.** Every agent state change goes out as an event; the task board and the 3D view draw from the same stream.

## Develop

Requires Node 22+ and pnpm 10.

```sh
pnpm install
pnpm check   # lint, typecheck, tests, build
```

## Run it

Crosswise needs both vendors: Claude for one side of every check and GPT for the other.

```sh
pnpm install && pnpm build
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
export OPENAI_API_KEY=...
node apps/server/dist/main.js        # the app and API on http://127.0.0.1:8787
```

On your own machine, either side can use the CLI you're signed in to instead of an API key:

```sh
CROSSWISE_CLAUDE_CODE=1 CROSSWISE_CODEX=1 node apps/server/dist/main.js
```

This needs `claude` (Claude Code) and `codex` (after `codex login`) on the `PATH`. Calls count
against your plans' limits and start a process each. The CLI gets none of its own tools and runs
none of your settings, hooks or plugins: it gets Crosswise's tools only, through a Model Context
Protocol server on 127.0.0.1 that needs a fresh token each time, so every write still waits for
your approval here. Usage is known only when the CLI finishes, so the token budget can't stop a
run partway. It is for personal local use only: Anthropic doesn't allow apps to offer claude.ai login to other people,
so anyone else needs API keys.

Tasks live in memory unless `CROSSWISE_DATABASE_URL` points at Postgres; the table is created on
first start. Use one server per database. Database tests run when `CROSSWISE_TEST_DATABASE_URL` points at a scratch database.

With the GitHub tools on, **Brief me now** in the app starts a morning brief, and
`CROSSWISE_BRIEF_AT` starts one every day; each brief is a real run of both models. One that
started in the two hours before the set time counts as that day's, and only one runs at a time.
Without a database a restart forgets briefs already run.

Open **Notes** in the app to tell Crosswise about yourself and how you like things done. Every
new task reads them, they're kept in the database when there is one, and only you can change
them: nothing a model reads or writes can.

`CROSSWISE_PROJECTS` lets agents run commands in those folders, such as tests, a build or a dev
server. Each command waits for your approval, with the other model's review beside it. **Always
allow here** lets that exact command, with that tool, run in that folder without asking again. It
is offered only for a short list of plain build and test commands, such as `pnpm test`,
`npm run dev`, `cargo test`, `make` and `git status`; everything else always asks. A command
allowed this way runs whatever the folder's scripts and Makefile say at that time, including
changes an agent made, and only in a folder with its own `package.json`, `Cargo.toml`, `go.mod` or
`Makefile`, so it never picks one up from a folder above. You can see and remove these under
**Notes**.

Commands run as you, with your permissions, so an approved command can do anything you can.
Settings whose names look like secrets (`*_KEY`, `*_TOKEN`, `*_PASSWORD`, `*_URL` and similar) are
left out of their environment so they aren't picked up by accident, but a command that goes looking
can still find them. They run with `/bin/sh` in their own process group. Stopping a command, or its
task, stops that group; a program that moved itself out of the group keeps running. A server an
agent started keeps running until it is stopped or Crosswise exits; if Crosswise crashes, you
stop it yourself. **Terminal** in the app lists every command with its live output, and stops a
running one. It shows output only: nothing typed there reaches the command. Crosswise keeps the
last 512,000 characters of each command's output and the 50 most recent finished commands; the
terminal opens with the last 256,000 characters. After a dropped connection it picks up where it
left off, and on a slow link it skips older output to stay current, marking the gap.

**Preview** shows a dev server an agent started, such as `npm run dev`, live in the app, at full
width or a phone's. Crosswise notices the local address the command prints, like
`http://localhost:5173/`, and shows that server through its own port, `CROSSWISE_PREVIEW_PORT`
(the app's port plus one). That makes the preview another origin, so its pages can't read your
token or call the Crosswise API. It forwards only to ports a running command printed, passes
WebSockets for live reload, and, with `CROSSWISE_TOKEN` set, lets in only a browser the app sent
there. It exists only with `CROSSWISE_PROJECTS`, speaks plain HTTP, and needs its port free and
reachable wherever the app is opened. Every dev server shares its origin, so service workers are
off there.

Commands only work while Crosswise listens on localhost, need `CROSSWISE_TOKEN`
when `CROSSWISE_ALLOWED_HOSTS` is set.

Behind a reverse proxy, list its host name in `CROSSWISE_ALLOWED_HOSTS` and have it pass the
browser's Host through (`proxy_set_header Host $host;` in nginx): a browser's Origin must match
the Host the server sees, port included.

### On your phone, over Tailscale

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
than one name, comma-separated. `tailscale serve reset` turns it off. While `CROSSWISE_TAILSCALE` is set, Crosswise treats any
request with `X-Forwarded-Host` or `X-Forwarded-Proto` as one through Serve, so put no other proxy
in front of it then.

To work on the app with hot reload, run `pnpm --filter @crosswise/web dev` beside the server and
open `http://localhost:5173`; it sends `/api` calls to the server.

| Variable                            | Default                           | What it does                                                                                                                                                          |
| ----------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CROSSWISE_OPENAI_MODEL`            | `gpt-6.3-astra`                   | GPT model for both doing and reviewing                                                                                                                                |
| `CROSSWISE_ANTHROPIC_MODEL`         | `claude-opus-5-6`                 | Claude model                                                                                                                                                          |
| `CROSSWISE_CLAUDE_CODE`             | none                              | `1` runs Claude through your signed-in Claude Code CLI, for personal local use only                                                                                   |
| `CROSSWISE_CODEX`                   | none                              | `1` runs GPT through your signed-in Codex CLI, for personal local use only                                                                                            |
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
| `CROSSWISE_RULES_FILE`              | `~/.crosswise/command-rules.json` | Where the commands you allowed for good are kept                                                                                                                      |
| `CROSSWISE_PREVIEW_PORT`            | app port + 1                      | With `CROSSWISE_PROJECTS`, where the dev server preview listens, on the same host as the app                                                                          |
| `CROSSWISE_TAILSCALE`               | none                              | This machine's Tailscale name, like `mac.tail1234.ts.net`, to reach Crosswise through `tailscale serve`; needs `CROSSWISE_TOKEN`                                      |
| `CROSSWISE_TAILSCALE_USERS`         | none                              | Tailscale logins let in that way, comma-separated; needed with `CROSSWISE_TAILSCALE`                                                                                  |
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
