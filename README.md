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

## Layout

| Path                 | What it holds                                                                 |
| -------------------- | ----------------------------------------------------------------------------- |
| `packages/core`      | Event bus, provider interface, agent loop with approvals, cross-check engine. |
| `packages/providers` | Claude and GPT adapters on the official SDKs. Keys come from the environment. |
