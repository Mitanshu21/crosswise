import type { Tool } from "@crosswise/core";
import { z } from "zod";
import { GitHubClient, type GitHubClientOptions } from "./client.js";

export interface GitHubToolsOptions extends GitHubClientOptions {
  /** When set, the tools only touch these repositories ("owner/name"). */
  repos?: readonly string[];
}

/** Longest text a tool hands back, so one big file or thread can't fill the model's context. */
const MAX_OUTPUT = 60_000;
const MAX_BODY = 4_000;

/** owner/name, where the name isn't "." or "..". */
export const REPO_PATTERN = /^[A-Za-z0-9-]{1,39}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

const repo = z
  .string()
  .regex(REPO_PATTERN, "use owner/name")
  .describe('The repository as "owner/name"');
const number = z.number().int().positive().describe("The pull request or issue number");
const limit = z
  .number()
  .int()
  .min(1)
  .max(50)
  .default(20)
  .describe("How many to return, at most 50");
const state = z.enum(["open", "closed", "all"]).default("open");

interface User {
  login: string;
}
interface Label {
  name: string;
}
interface PullSummary {
  number: number;
  title: string;
  state: string;
  draft?: boolean;
  user: User | null;
  updated_at: string;
  html_url: string;
  head: { ref: string };
  base: { ref: string };
}
interface Pull extends PullSummary {
  body: string | null;
  merged: boolean;
  mergeable_state?: string;
  additions: number;
  deletions: number;
  changed_files: number;
  requested_reviewers?: User[];
}
interface PullFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
}
interface Issue {
  number: number;
  title: string;
  state: string;
  user: User | null;
  updated_at: string;
  html_url: string;
  body?: string | null;
  labels: Array<Label | string>;
  comments: number;
  pull_request?: unknown;
  repository_url?: string;
}
interface Comment {
  user: User | null;
  created_at: string;
  body?: string;
}
interface Content {
  type: string;
  name: string;
  path: string;
  size: number;
  encoding?: string;
  content?: string;
}

const clip = (text: string, max = MAX_BODY) =>
  text.length > max ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters]` : text;
const who = (user: User | null) => (user ? `@${user.login}` : "a deleted user");
const labels = (list: Issue["labels"]) =>
  list.map((l) => (typeof l === "string" ? l : l.name)).filter(Boolean);
const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/**
 * GitHub tools for the agent: six reads that run on their own, and one write (a comment)
 * that waits for the person's approval.
 */
export function githubTools(options: GitHubToolsOptions): Tool[] {
  const client = new GitHubClient(options);
  const allowed = options.repos?.map((r) => r.trim().toLowerCase()).filter(Boolean);
  const inScope = (name: string) => !allowed?.length || allowed.includes(name.toLowerCase());
  const scopeNote = allowed?.length ? ` Only these repositories: ${allowed.join(", ")}.` : "";

  function define<S extends z.ZodObject>(
    spec: {
      name: string;
      description: string;
      readOnly: boolean;
      schema: S;
      repoOf?: (input: z.infer<S>) => string;
    },
    run: (input: z.infer<S>, signal: AbortSignal | undefined) => Promise<string>,
  ): Tool {
    const schema = spec.schema.strict();
    const { $schema: _drop, ...inputSchema } = z.toJSONSchema(schema, { io: "input" });
    const parse = (input: unknown): z.infer<S> => {
      const parsed = schema.safeParse(input ?? {});
      if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
      const target = spec.repoOf?.(parsed.data as z.infer<S>);
      if (target && !inScope(target))
        throw new Error(`${target} isn't one of the allowed repositories`);
      return parsed.data as z.infer<S>;
    };
    return {
      name: spec.name,
      description: spec.description + scopeNote,
      inputSchema,
      readOnly: spec.readOnly,
      check(input) {
        try {
          parse(input);
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
      async run(input, { signal }) {
        return clip(await run(parse(input), signal), MAX_OUTPUT);
      },
    };
  }

  return [
    define(
      {
        name: "github_list_pull_requests",
        description: "Lists pull requests in a repository, most recently updated first.",
        readOnly: true,
        schema: z.object({ repo, state, limit }),
        repoOf: (i) => i.repo,
      },
      async ({ repo, state, limit }, signal) => {
        const pulls = await client.get<PullSummary[]>(
          `/repos/${repo}/pulls?state=${state}&sort=updated&direction=desc&per_page=${limit}`,
          signal,
        );
        if (pulls.length === 0)
          return `No ${state === "all" ? "" : `${state} `}pull requests in ${repo}.`;
        return pulls
          .map(
            (p) =>
              `#${p.number} ${p.draft ? "[draft] " : ""}${p.title} (${p.state}, by ${who(p.user)}, ` +
              `${p.head.ref} into ${p.base.ref}, updated ${p.updated_at}) ${p.html_url}`,
          )
          .join("\n");
      },
    ),
    define(
      {
        name: "github_get_pull_request",
        description:
          "Reads one pull request: its description, status, reviewers and changed files.",
        readOnly: true,
        schema: z.object({ repo, number }),
        repoOf: (i) => i.repo,
      },
      async ({ repo, number }, signal) => {
        const [pull, files] = await Promise.all([
          client.get<Pull>(`/repos/${repo}/pulls/${number}`, signal),
          client.get<PullFile[]>(`/repos/${repo}/pulls/${number}/files?per_page=100`, signal),
        ]);
        const status = pull.merged ? "merged" : pull.draft ? "draft" : pull.state;
        const reviewers = (pull.requested_reviewers ?? []).map(who).join(", ") || "none";
        return [
          `#${pull.number} ${pull.title}`,
          `Status: ${status}${pull.mergeable_state ? `, mergeable: ${pull.mergeable_state}` : ""}`,
          `By ${who(pull.user)}, ${pull.head.ref} into ${pull.base.ref}, updated ${pull.updated_at}`,
          `Review requested from: ${reviewers}`,
          `Changes: ${pull.changed_files} files, +${pull.additions} -${pull.deletions}`,
          pull.html_url,
          "",
          clip(pull.body?.trim() || "(no description)"),
          "",
          "Files:",
          ...files.map((f) => `${f.filename} (${f.status}, +${f.additions} -${f.deletions})`),
          ...(pull.changed_files > files.length
            ? [`and ${pull.changed_files - files.length} more`]
            : []),
        ].join("\n");
      },
    ),
    define(
      {
        name: "github_list_issues",
        description:
          "Lists issues (not pull requests) in a repository, most recently updated first.",
        readOnly: true,
        schema: z.object({ repo, state, limit }),
        repoOf: (i) => i.repo,
      },
      async ({ repo, state, limit }, signal) => {
        // The issues endpoint also returns pull requests; fetch extra so filtering leaves enough.
        const items = await client.get<Issue[]>(
          `/repos/${repo}/issues?state=${state}&sort=updated&direction=desc&per_page=${Math.min(100, limit * 2)}`,
          signal,
        );
        const issues = items.filter((i) => !i.pull_request).slice(0, limit);
        if (issues.length === 0)
          return `No ${state === "all" ? "" : `${state} `}issues in ${repo}.`;
        return issues
          .map((i) => {
            const tags = labels(i.labels);
            return (
              `#${i.number} ${i.title} (${i.state}, by ${who(i.user)}, ${i.comments} comments` +
              `${tags.length ? `, labels: ${tags.join(", ")}` : ""}, updated ${i.updated_at}) ${i.html_url}`
            );
          })
          .join("\n");
      },
    ),
    define(
      {
        name: "github_get_issue",
        description: "Reads one issue or pull request conversation: its text and latest comments.",
        readOnly: true,
        schema: z.object({ repo, number }),
        repoOf: (i) => i.repo,
      },
      async ({ repo, number }, signal) => {
        const issue = await client.get<Issue>(`/repos/${repo}/issues/${number}`, signal);
        // Comments come oldest first. Read the last page, and the one before when the last is
        // nearly empty, so the newest comments shown are about a page's worth.
        const pageSize = 30;
        const last = Math.max(1, Math.ceil(issue.comments / pageSize));
        const page = (n: number) =>
          client.get<Comment[]>(
            `/repos/${repo}/issues/${number}/comments?per_page=${pageSize}&page=${n}`,
            signal,
          );
        let comments: Comment[] = [];
        if (issue.comments > 0) {
          const lastPage = await page(last);
          const before = last > 1 && lastPage.length < 10 ? await page(last - 1) : [];
          comments = [...before, ...lastPage].slice(-pageSize);
        }
        const tags = labels(issue.labels);
        return [
          `#${issue.number} ${issue.title} (${issue.state}, by ${who(issue.user)})`,
          ...(tags.length ? [`Labels: ${tags.join(", ")}`] : []),
          issue.html_url,
          "",
          clip(issue.body?.trim() || "(no description)"),
          ...(issue.comments > comments.length
            ? ["", `(${issue.comments - comments.length} earlier comments not shown)`]
            : []),
          ...comments.flatMap((c) => [
            "",
            `${who(c.user)} on ${c.created_at}:`,
            clip(c.body?.trim() || "(empty)", 2_000),
          ]),
        ].join("\n");
      },
    ),
    define(
      {
        name: "github_search",
        description:
          'Searches issues and pull requests with GitHub search syntax, such as "is:pr is:open review-requested:@me".',
        readOnly: true,
        schema: z.object({
          query: z.string().min(1).max(256).describe("GitHub search query"),
          limit,
        }),
      },
      async ({ query, limit }, signal) => {
        let q = query;
        if (allowed?.length) {
          // Crosswise adds the repositories itself, so the query may not name any scope.
          if (/(repo|org|user|owner)\s*:/i.test(query)) {
            throw new Error(
              `Leave repo:, org: and user: out; search covers ${allowed.join(", ")} by itself`,
            );
          }
          // GitHub's 256-character limit leaves qualifiers out, so these don't count against it.
          q = `${query} ${allowed.map((r) => `repo:${r}`).join(" ")}`;
        }
        const result = await client.get<{ total_count: number; items: Issue[] }>(
          `/search/issues?q=${encodeURIComponent(q)}&per_page=${limit}&sort=updated`,
          signal,
        );
        const repoOf = (i: Issue) => i.repository_url?.split("/").slice(-2).join("/") ?? "";
        // A second guard: never pass on a result from outside the allowed repositories.
        const items = result.items.filter((i) => inScope(repoOf(i)));
        if (items.length === 0) return "Nothing matched.";
        const lines = items.map((i) => {
          const kind = i.pull_request ? "PR" : "issue";
          return `${repoOf(i)}#${i.number} ${i.title} (${kind}, ${i.state}, by ${who(i.user)}, updated ${i.updated_at}) ${i.html_url}`;
        });
        const more = items.length === result.items.length ? result.total_count - items.length : 0;
        return [...lines, ...(more > 0 ? [`and ${more} more`] : [])].join("\n");
      },
    ),
    define(
      {
        name: "github_read_file",
        description: "Reads a text file, or lists a folder, in a repository.",
        readOnly: true,
        schema: z.object({
          repo,
          path: z
            .string()
            .max(1_000)
            .refine(
              (p) => !p.split("/").some((part) => part === ".." || part === "."),
              "no . or .. parts",
            )
            .describe('Path inside the repository; "" for the top folder'),
          ref: z
            .string()
            .max(255)
            .optional()
            .describe("Branch, tag or commit; the default branch if left out"),
        }),
        repoOf: (i) => i.repo,
      },
      async ({ repo, path, ref }, signal) => {
        const clean = path.replace(/^\/+|\/+$/g, "");
        const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
        const content = await client.get<Content | Content[]>(
          `/repos/${repo}/contents/${encodePath(clean)}${query}`,
          signal,
        );
        if (Array.isArray(content)) {
          return content
            .map(
              (c) =>
                `${c.type === "dir" ? `${c.name}/` : c.name}${c.type === "file" ? ` (${c.size} bytes)` : ""}`,
            )
            .join("\n");
        }
        if (content.type !== "file") return `${content.path} is a ${content.type}, not a file.`;
        if (content.size === 0) return `${content.path} is empty.`;
        if (content.encoding !== "base64" || !content.content) {
          return `${content.path} is too large to read here (${content.size} bytes).`;
        }
        const bytes = Buffer.from(content.content, "base64");
        if (bytes.includes(0)) return `${content.path} looks binary (${content.size} bytes).`;
        return bytes.toString("utf8");
      },
    ),
    define(
      {
        name: "github_comment",
        description:
          "Posts a comment on an issue or pull request. Others will see it, so it waits for the person's approval.",
        readOnly: false,
        schema: z.object({
          repo,
          number,
          body: z.string().trim().min(1).max(65_000).describe("The comment, in Markdown"),
        }),
        repoOf: (i) => i.repo,
      },
      async ({ repo, number, body }, signal) => {
        const comment = await client.post<{ html_url: string }>(
          `/repos/${repo}/issues/${number}/comments`,
          { body },
          signal,
        );
        return `Commented: ${comment.html_url}`;
      },
    ),
  ];
}
