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

## Run the API

Crosswise needs both vendors: Claude for one side of every check and GPT for the other.

```sh
pnpm install && pnpm build
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
export OPENAI_API_KEY=...
export CROSSWISE_OPENAI_MODEL=...   # a GPT model your OpenAI account can use
node apps/server/dist/main.js        # http://127.0.0.1:8787
pnpm --filter @crosswise/web dev     # the app on http://localhost:5173, proxied to the API
```

| Variable                            | Default              | What it does                                                                           |
| ----------------------------------- | -------------------- | -------------------------------------------------------------------------------------- |
| `CROSSWISE_OPENAI_MODEL`            | none, required       | GPT model for both doing and reviewing                                                 |
| `CROSSWISE_ANTHROPIC_MODEL`         | `claude-opus-5-6`    | Claude model                                                                           |
| `CROSSWISE_HOST` / `CROSSWISE_PORT` | `127.0.0.1` / `8787` | Where the API listens                                                                  |
| `CROSSWISE_TOKEN`                   | none                 | Bearer token for every `/api` call; required off localhost                             |
| `CROSSWISE_ALLOWED_HOSTS`           | none                 | Extra host names the API answers to, comma-separated (for a LAN name or reverse proxy) |

## Layout

| Path                 | What it holds                                                                                                                                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`      | Event bus, provider interface, agent loop with approvals, cross-check engine.                                                                                                                                                          |
| `packages/providers` | Claude and GPT adapters on the official SDKs. Keys come from the environment.                                                                                                                                                          |
| `apps/server`        | HTTP API: tasks, approvals and a live event stream (SSE). No framework.                                                                                                                                                                |
| `apps/web`           | Vite + React app: tasks, answers, both views on a dispute, approvals, and a 3D live view of every running agent (three.js, loaded only when opened). The build fails if a chunk passes its gzip budget in `apps/web/scripts/size.mjs`. |
