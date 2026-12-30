/** A small GitHub REST client: just what the tools need, with clear errors and a timeout. */

export interface GitHubClientOptions {
  /** A fine-grained token with read access, plus Issues: write for comments. */
  token: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

export class GitHubClient {
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: GitHubClientOptions) {
    if (!options.token.trim()) throw new Error("A GitHub token is required");
    this.#token = options.token.trim();
    this.#baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.#request<T>("GET", path, undefined, signal);
  }

  post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    return this.#request<T>("POST", path, body, signal);
  }

  async #request<T>(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const response = await this.#fetch(`${this.#baseUrl}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.#token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "crosswise",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch((error: unknown) => {
      if (signal?.aborted) throw signal.reason;
      if (timeout.aborted) throw new GitHubError(0, "GitHub didn't answer in time");
      throw new GitHubError(
        0,
        `Couldn't reach GitHub: ${error instanceof Error ? error.message : error}`,
      );
    });
    if (!response.ok) throw new GitHubError(response.status, await describe(response));
    try {
      return (await response.json()) as T;
    } catch {
      if (signal?.aborted) throw signal.reason;
      if (timeout.aborted) throw new GitHubError(0, "GitHub didn't answer in time");
      throw new GitHubError(0, "GitHub sent an answer that couldn't be read");
    }
  }
}

/** Turns a failed response into a sentence a model and a person can act on. */
async function describe(response: Response): Promise<string> {
  let detail = "";
  try {
    const body = (await response.json()) as { message?: unknown };
    if (typeof body.message === "string") detail = body.message;
  } catch {
    // Not JSON; the status says enough.
  }
  const retryAfter = Number(response.headers.get("retry-after"));
  if ((response.status === 403 || response.status === 429) && retryAfter > 0) {
    return `GitHub asked to slow down; try again in ${retryAfter} seconds.`;
  }
  const remaining = response.headers.get("x-ratelimit-remaining");
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  if (
    (response.status === 403 || response.status === 429) &&
    (remaining === "0" || response.status === 429)
  ) {
    const when =
      Number.isFinite(reset) && reset > 0 ? ` until ${new Date(reset * 1000).toISOString()}` : "";
    return `GitHub's rate limit is used up${when}.`;
  }
  switch (response.status) {
    case 401:
      return "GitHub rejected the token. It may have expired or been revoked.";
    case 403:
      return `The token isn't allowed to do this${detail ? `: ${detail}` : "."}`;
    case 404:
      return "Not found, or the token can't see it.";
    case 422:
      return `GitHub refused the request${detail ? `: ${detail}` : "."}`;
    default:
      return `GitHub answered ${response.status}${detail ? `: ${detail}` : ""}`;
  }
}
