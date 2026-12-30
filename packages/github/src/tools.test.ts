import type { Tool } from "@crosswise/core";
import { describe, expect, it, vi } from "vitest";
import type { GitHubError } from "./client.js";
import { githubTools } from "./tools.js";

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch that answers from a table of routes and records every call. */
function fakeGitHub(routes: Record<string, unknown | ((call: Call) => Response)>) {
  const calls: Call[] = [];
  const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const path = url.replace("https://api.github.com", "");
    const key = `${call.method} ${path}`;
    const route = routes[key];
    if (route === undefined)
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    if (typeof route === "function") return (route as (c: Call) => Response)(call);
    return new Response(JSON.stringify(route), { status: 200 });
  });
  return { fetch: fetchFn as unknown as typeof fetch, calls };
}

const tool = (tools: Tool[], name: string) => {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name}`);
  return found;
};

const user = { login: "alice" };
const pull = {
  number: 7,
  title: "Fix login",
  state: "open",
  draft: false,
  user,
  updated_at: "2026-12-29T10:00:00Z",
  html_url: "https://github.com/o/r/pull/7",
  head: { ref: "fix-login" },
  base: { ref: "main" },
};

describe("githubTools", () => {
  it("offers six reads and one write, with JSON schemas the models can use", () => {
    const tools = githubTools({ token: "t", fetch: fakeGitHub({}).fetch });
    expect(tools.map((t) => [t.name, t.readOnly])).toEqual([
      ["github_list_pull_requests", true],
      ["github_get_pull_request", true],
      ["github_list_issues", true],
      ["github_get_issue", true],
      ["github_search", true],
      ["github_read_file", true],
      ["github_comment", false],
    ]);
    const schema = tool(tools, "github_comment").inputSchema;
    expect(schema).not.toHaveProperty("$schema");
    expect(schema).toMatchObject({
      type: "object",
      required: ["repo", "number", "body"],
      additionalProperties: false,
    });
  });

  it("lists pull requests with the headers GitHub wants", async () => {
    const gh = fakeGitHub({
      "GET /repos/o/r/pulls?state=open&sort=updated&direction=desc&per_page=20": [pull],
    });
    const out = await tool(
      githubTools({ token: " secret ", fetch: gh.fetch }),
      "github_list_pull_requests",
    ).run({ repo: "o/r" }, {});
    expect(out).toBe(
      "#7 Fix login (open, by @alice, fix-login into main, updated 2026-12-29T10:00:00Z) https://github.com/o/r/pull/7",
    );
    expect(gh.calls[0]?.headers).toMatchObject({
      authorization: "Bearer secret",
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
    });
  });

  it("reads a pull request with its files, and says when more files exist", async () => {
    const gh = fakeGitHub({
      "GET /repos/o/r/pulls/7": {
        ...pull,
        body: "Fixes the redirect.",
        merged: false,
        mergeable_state: "clean",
        additions: 12,
        deletions: 3,
        changed_files: 3,
        requested_reviewers: [{ login: "bob" }],
      },
      "GET /repos/o/r/pulls/7/files?per_page=100": [
        { filename: "src/login.ts", status: "modified", additions: 10, deletions: 3 },
        { filename: "src/login.test.ts", status: "added", additions: 2, deletions: 0 },
      ],
    });
    const out = await tool(
      githubTools({ token: "t", fetch: gh.fetch }),
      "github_get_pull_request",
    ).run({ repo: "o/r", number: 7 }, {});
    expect(out).toContain("Status: open, mergeable: clean");
    expect(out).toContain("Review requested from: @bob");
    expect(out).toContain("Fixes the redirect.");
    expect(out).toContain("src/login.ts (modified, +10 -3)");
    expect(out).toContain("and 1 more");
  });

  it("leaves pull requests out of the issue list", async () => {
    const gh = fakeGitHub({
      "GET /repos/o/r/issues?state=open&sort=updated&direction=desc&per_page=4": [
        {
          number: 1,
          title: "Bug",
          state: "open",
          user,
          updated_at: "u",
          html_url: "h1",
          labels: [{ name: "bug" }],
          comments: 2,
        },
        {
          number: 2,
          title: "A PR",
          state: "open",
          user,
          updated_at: "u",
          html_url: "h2",
          labels: [],
          comments: 0,
          pull_request: {},
        },
      ],
    });
    const out = await tool(githubTools({ token: "t", fetch: gh.fetch }), "github_list_issues").run(
      { repo: "o/r", limit: 2 },
      {},
    );
    expect(out).toBe("#1 Bug (open, by @alice, 2 comments, labels: bug, updated u) h1");
  });

  it("reads an issue with its newest comments", async () => {
    const gh = fakeGitHub({
      "GET /repos/o/r/issues/5": {
        number: 5,
        title: "Crash",
        state: "open",
        user,
        updated_at: "u",
        html_url: "h",
        body: "It crashes.",
        labels: [],
        comments: 31,
      },
      "GET /repos/o/r/issues/5/comments?per_page=30&page=1": Array.from({ length: 30 }, (_, i) => ({
        user: { login: "carol" },
        created_at: `c${i}`,
        body: `Comment ${i + 1}`,
      })),
      "GET /repos/o/r/issues/5/comments?per_page=30&page=2": [
        { user: { login: "bob" }, created_at: "c", body: "Still broken" },
      ],
    });
    const out = await tool(githubTools({ token: "t", fetch: gh.fetch }), "github_get_issue").run(
      { repo: "o/r", number: 5 },
      {},
    );
    // The last page held one comment, so the page before it fills out the newest 30.
    expect(out).toContain("(1 earlier comments not shown)");
    expect(out).not.toContain("Comment 1\n");
    expect(out).toContain("Comment 2");
    expect(out.trimEnd().endsWith("@bob on c:\nStill broken")).toBe(true);
  });

  it("reads a text file, lists a folder, and won't dump a binary", async () => {
    const gh = fakeGitHub({
      "GET /repos/o/r/contents/src/a%20b.ts?ref=dev": {
        type: "file",
        name: "a b.ts",
        path: "src/a b.ts",
        size: 9,
        encoding: "base64",
        content: Buffer.from("const x=1").toString("base64"),
      },
      "GET /repos/o/r/contents/": [
        { type: "dir", name: "src", path: "src", size: 0 },
        { type: "file", name: "README.md", path: "README.md", size: 120 },
      ],
      "GET /repos/o/r/contents/logo.png": {
        type: "file",
        name: "logo.png",
        path: "logo.png",
        size: 4,
        encoding: "base64",
        content: Buffer.from([137, 80, 0, 1]).toString("base64"),
      },
    });
    const read = tool(githubTools({ token: "t", fetch: gh.fetch }), "github_read_file");
    expect(await read.run({ repo: "o/r", path: "/src/a b.ts", ref: "dev" }, {})).toBe("const x=1");
    expect(await read.run({ repo: "o/r", path: "" }, {})).toBe("src/\nREADME.md (120 bytes)");
    expect(await read.run({ repo: "o/r", path: "logo.png" }, {})).toContain("looks binary");
  });

  it("checks input before anything runs, so no one approves a call that can't work", () => {
    const tools = githubTools({ token: "t", fetch: fakeGitHub({}).fetch });
    const comment = tool(tools, "github_comment");
    expect(comment.check?.({ repo: "o/r", number: 1, body: "Looks good" })).toBeUndefined();
    expect(comment.check?.({ repo: "o/r", number: 1, body: "   " })).toBeDefined();
    expect(comment.check?.({ repo: "not a repo", number: 1, body: "x" })).toContain("owner/name");
    expect(comment.check?.({ repo: "o/r", number: 1, body: "x", extra: 1 })).toBeDefined();
    expect(tool(tools, "github_read_file").check?.({ repo: "o/r", path: "a/../../etc" })).toContain(
      "..",
    );
  });

  it("posts a comment and returns its link", async () => {
    const gh = fakeGitHub({
      "POST /repos/o/r/issues/7/comments": { html_url: "https://github.com/o/r/pull/7#c1" },
    });
    const out = await tool(githubTools({ token: "t", fetch: gh.fetch }), "github_comment").run(
      { repo: "o/r", number: 7, body: "  Thanks!  " },
      {},
    );
    expect(out).toBe("Commented: https://github.com/o/r/pull/7#c1");
    expect(gh.calls[0]?.body).toEqual({ body: "Thanks!" });
    expect(gh.calls[0]?.headers["content-type"]).toBe("application/json");
  });

  it("keeps to the allowed repositories, in direct calls and in search", async () => {
    const gh = fakeGitHub({
      [`GET /search/issues?q=${encodeURIComponent("is:open repo:o/r")}&per_page=20&sort=updated`]: {
        total_count: 3,
        items: [
          {
            number: 1,
            title: "T",
            state: "open",
            user,
            updated_at: "u",
            html_url: "h",
            labels: [],
            comments: 0,
            repository_url: "https://api.github.com/repos/o/r",
          },
        ],
      },
    });
    const tools = githubTools({ token: "t", fetch: gh.fetch, repos: ["O/R"] });
    expect(tool(tools, "github_list_issues").check?.({ repo: "other/repo" })).toContain(
      "isn't one of the allowed",
    );
    await expect(
      tool(tools, "github_comment").run({ repo: "other/repo", number: 1, body: "x" }, {}),
    ).rejects.toThrow(/allowed/);
    const search = tool(tools, "github_search");
    expect(await search.run({ query: "is:open" }, {})).toBe(
      "o/r#1 T (issue, open, by @alice, updated u) h\nand 2 more",
    );
    for (const query of [
      "is:open org:evil",
      "repo:evil/x",
      "(repo:evil/x)",
      "is:pr REPO:o/r",
      "user : evil",
      "-repo:o/r",
    ]) {
      await expect(search.run({ query }, {})).rejects.toThrow(/Leave repo:, org: and user: out/);
    }
    expect(tool(tools, "github_comment").description).toContain("Only these repositories: o/r.");
    expect(gh.calls).toHaveLength(1);
  });

  it("drops search results from outside the allowed repositories", async () => {
    const item = (repo: string, number: number) => ({
      number,
      title: `T${number}`,
      state: "open",
      user,
      updated_at: "u",
      html_url: `h${number}`,
      labels: [],
      comments: 0,
      repository_url: `https://api.github.com/repos/${repo}`,
    });
    const gh = fakeGitHub({
      [`GET /search/issues?q=${encodeURIComponent("bug repo:o/r")}&per_page=20&sort=updated`]: {
        total_count: 2,
        items: [item("o/r", 1), item("evil/x", 2)],
      },
    });
    const search = tool(
      githubTools({ token: "t", fetch: gh.fetch, repos: ["o/r"] }),
      "github_search",
    );
    expect(await search.run({ query: "bug" }, {})).toBe(
      "o/r#1 T1 (issue, open, by @alice, updated u) h1",
    );
  });

  it("says a file is empty, and refuses . and .. as a repository name", async () => {
    const gh = fakeGitHub({
      "GET /repos/o/r/contents/empty.txt": {
        type: "file",
        name: "empty.txt",
        path: "empty.txt",
        size: 0,
        encoding: "base64",
        content: "",
      },
      "GET /repos/o/r/contents/huge.bin": {
        type: "file",
        name: "huge.bin",
        path: "huge.bin",
        size: 5_000_000,
        encoding: "none",
        content: "",
      },
    });
    const read = tool(githubTools({ token: "t", fetch: gh.fetch }), "github_read_file");
    expect(await read.run({ repo: "o/r", path: "empty.txt" }, {})).toBe("empty.txt is empty.");
    expect(await read.run({ repo: "o/r", path: "huge.bin" }, {})).toBe(
      "huge.bin is too large to read here (5000000 bytes).",
    );
    expect(read.check?.({ repo: "o/..", path: "x" })).toContain("owner/name");
    expect(read.check?.({ repo: "o/.", path: "x" })).toContain("owner/name");
    expect(read.check?.({ repo: "o/.github", path: "x" })).toBeUndefined();
  });

  it("turns GitHub's errors into plain sentences", async () => {
    const reset = 1_800_000_000;
    const gh = fakeGitHub({
      "GET /repos/o/a/pulls/1": () => new Response("{}", { status: 401 }),
      "GET /repos/o/b/pulls/1": () =>
        new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
        }),
      "GET /repos/o/d/pulls/1": () =>
        new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit" }), {
          status: 403,
          headers: { "retry-after": "60" },
        }),
      "GET /repos/o/c/pulls/1": () =>
        new Response(
          JSON.stringify({ message: "Resource not accessible by personal access token" }),
          { status: 403 },
        ),
    });
    const get = tool(githubTools({ token: "t", fetch: gh.fetch }), "github_get_pull_request");
    const failure = (repo: string) =>
      get.run({ repo, number: 1 }, {}).then(
        () => {
          throw new Error("expected a failure");
        },
        (e: GitHubError) => e,
      );
    expect((await failure("o/a")).message).toBe(
      "GitHub rejected the token. It may have expired or been revoked.",
    );
    expect((await failure("o/b")).message).toBe(
      `GitHub's rate limit is used up until ${new Date(reset * 1000).toISOString()}.`,
    );
    expect((await failure("o/c")).message).toBe(
      "The token isn't allowed to do this: Resource not accessible by personal access token",
    );
    expect((await failure("o/missing")).message).toBe("Not found, or the token can't see it.");
    expect((await failure("o/d")).message).toBe(
      "GitHub asked to slow down; try again in 60 seconds.",
    );
  });

  it("gives up on a slow GitHub, and stops when the task is cancelled", async () => {
    const hanging = vi.fn(
      (_: unknown, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    ) as unknown as typeof fetch;
    const slow = tool(
      githubTools({ token: "t", fetch: hanging, timeoutMs: 20 }),
      "github_list_issues",
    );
    await expect(slow.run({ repo: "o/r" }, {})).rejects.toThrow("GitHub didn't answer in time");

    const controller = new AbortController();
    const cancelled = tool(githubTools({ token: "t", fetch: hanging }), "github_list_issues");
    const pending = cancelled.run({ repo: "o/r" }, { signal: controller.signal });
    controller.abort(new Error("Cancelled by the person"));
    await expect(pending).rejects.toThrow("Cancelled by the person");
  });

  it("cuts very long output", async () => {
    const big = "x".repeat(70_000);
    const gh = fakeGitHub({
      "GET /repos/o/r/contents/big.txt": {
        type: "file",
        name: "big.txt",
        path: "big.txt",
        size: big.length,
        encoding: "base64",
        content: Buffer.from(big).toString("base64"),
      },
    });
    const out = await tool(githubTools({ token: "t", fetch: gh.fetch }), "github_read_file").run(
      { repo: "o/r", path: "big.txt" },
      {},
    );
    expect(out.length).toBeLessThan(61_000);
    expect(out).toContain("[cut: 10000 more characters]");
  });

  it("needs a token", () => {
    expect(() => githubTools({ token: "  " })).toThrow("A GitHub token is required");
  });
});
