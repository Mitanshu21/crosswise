import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aiSetup, checkKey } from "./ai.js";

const ANTHROPIC = "sk-ant-api03-0123456789abcdefWXYZ";
const OPENAI = "sk-proj-0123456789abcdefghijQRST";

describe("the AIs Crosswise uses", () => {
  let dir: string;
  let runs: string[];
  let fetched: Array<{ url: string; headers: Record<string, string> }>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "crosswise-ai-"));
    runs = [];
    fetched = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const setup = (
    now: Parameters<typeof aiSetup>[0]["now"],
    {
      env = {},
      code = 0,
      stdout = "",
      status = 200,
    }: { env?: NodeJS.ProcessEnv; code?: number | null; stdout?: string; status?: number } = {},
  ) =>
    aiSetup({
      dir,
      now,
      env,
      canRestart: true,
      run: async (program, args) => {
        runs.push([program, ...args].join(" "));
        return { code, stdout };
      },
      fetchStatus: async (url, headers) => {
        fetched.push({ url, headers });
        return status;
      },
    });

  it("checks a subscription with the CLI's own sign-in status, which costs nothing", async () => {
    const both = {
      claude: { route: "subscription" as const, program: () => "/bin/claude" },
      gpt: { route: "subscription" as const, program: () => "/bin/codex" },
    };
    const signedIn = await setup(both, {
      stdout: '{"loggedIn":true,"authMethod":"claude.ai"}',
    }).view();
    expect(runs).toEqual(["/bin/claude auth status", "/bin/codex login status"]);
    expect(signedIn.sides.map((side) => side.check)).toEqual([
      { ok: true, detail: "Claude Code is signed in." },
      { ok: true, detail: "Codex is signed in." },
    ]);
    const out = await setup(both, { code: 1 }).view();
    expect(out.sides[0]?.check).toEqual({
      ok: false,
      detail: "Claude Code isn't signed in.",
      fix: "Run claude auth login in a terminal on this computer.",
    });
    expect(out.sides[1]?.check?.fix).toBe("Run codex login in a terminal on this computer.");
    // An older CLI without the status command: say so, don't claim it's signed out.
    expect((await setup(both, { code: 2 }).view()).sides[0]?.check).toEqual({
      ok: false,
      detail: "Couldn't check Claude Code's sign-in.",
      fix: "Update Claude Code, then check again.",
    });
    const byKey = await setup(both, { stdout: '{"loggedIn":true,"authMethod":"api_key"}' }).view();
    expect(byKey.sides[0]?.check?.detail).toBe(
      "Claude Code is signed in with an API key, so its use is billed to that key.",
    );
  });

  it("says when the CLI isn't installed, and how to get it", async () => {
    const view = await setup({
      claude: { route: "subscription", program: () => undefined },
      gpt: { route: "off" },
    }).view();
    expect(runs).toEqual([]);
    expect(view.sides[0]?.check).toEqual({
      ok: false,
      detail: "Claude Code isn't installed on this computer, or isn't on the PATH.",
      fix: "Install Claude Code from code.claude.com, then run claude auth login in a terminal.",
    });
    expect(view.sides[1]).toEqual({ id: "gpt", route: "off" });
  });

  it("checks an API key by listing models, which is free, and says when it's refused", async () => {
    const keys = { claude: { route: "key" as const }, gpt: { route: "key" as const } };
    const env = { ANTHROPIC_API_KEY: ANTHROPIC, OPENAI_API_KEY: OPENAI };
    const ok = await setup(keys, { env }).view();
    expect(fetched).toEqual([
      {
        url: "https://api.anthropic.com/v1/models",
        headers: { "x-api-key": ANTHROPIC, "anthropic-version": "2023-06-01" },
      },
      { url: "https://api.openai.com/v1/models", headers: { authorization: `Bearer ${OPENAI}` } },
    ]);
    expect(ok.sides[0]?.check?.detail).toBe(
      "Your Anthropic API key works. Its use is billed to that key.",
    );
    expect((await setup(keys, { env, status: 401 }).view()).sides[1]?.check).toEqual({
      ok: false,
      detail: "OpenAI refused the API key.",
      fix: "Check the key in the OpenAI dashboard, or paste a new one.",
    });
    expect((await setup(keys, { env, status: 503 }).view()).sides[0]?.check?.detail).toBe(
      "Couldn't reach Anthropic to check the key.",
    );
    // An ant sign-in has no key to check.
    expect((await setup(keys).view()).sides[0]?.check).toEqual({
      ok: true,
      detail: "Uses your Anthropic sign-in.",
    });
  });

  it("looks once and uses that for a few seconds, so opening Settings twice runs nothing twice", async () => {
    let at = 0;
    const ai = aiSetup({
      dir,
      now: {
        claude: { route: "subscription", program: () => "/bin/claude" },
        gpt: { route: "off" },
      },
      env: {},
      canRestart: true,
      clock: () => at,
      run: async (program) => {
        runs.push(program);
        return { code: 0, stdout: "" };
      },
    });
    await ai.view();
    await ai.view();
    expect(runs).toHaveLength(1);
    at = 20_000;
    await ai.view();
    expect(runs).toHaveLength(2);
  });

  it("saves a choice for the next start, with keys readable only by you", async () => {
    writeFileSync(join(dir, "start.json"), JSON.stringify({ phone: true }));
    const ai = setup({
      claude: { route: "subscription", program: () => "/bin/claude" },
      gpt: { route: "subscription", program: () => "/bin/codex" },
    });
    const view = await ai.save({
      claude: { route: "off" },
      gpt: { route: "key", key: `  ${OPENAI}  ` },
    });
    expect(JSON.parse(readFileSync(join(dir, "start.json"), "utf8"))).toEqual({
      phone: true,
      ai: { claude: "off", gpt: "key" },
    });
    expect(JSON.parse(readFileSync(join(dir, "keys.json"), "utf8"))).toEqual({ openai: OPENAI });
    expect(statSync(join(dir, "keys.json")).mode & 0o777).toBe(0o600);
    // The app sees the change waiting for a restart, and only the key's last four characters.
    expect(view.sides).toMatchObject([
      { id: "claude", route: "subscription", next: "off" },
      { id: "gpt", route: "subscription", next: "key", savedKey: "QRST" },
    ]);
    expect(JSON.stringify(view)).not.toContain(OPENAI);
    // Forgetting a key removes it.
    await ai.save({ gpt: { route: "subscription", key: null } });
    expect(JSON.parse(readFileSync(join(dir, "keys.json"), "utf8"))).toEqual({});
  });

  it("refuses a choice that can't work, and changes nothing", async () => {
    const ai = setup(
      {
        claude: { route: "key" },
        gpt: { route: "subscription", program: () => "/bin/codex" },
      },
      { env: { CROSSWISE_AI_FIXED: "claude=ANTHROPIC_API_KEY", ANTHROPIC_API_KEY: ANTHROPIC } },
    );
    await expect(ai.save({ claude: { route: "off" } })).rejects.toThrow(
      "ANTHROPIC_API_KEY in the environment Crosswise starts with decides Claude, so change it there.",
    );
    await expect(ai.save({ gpt: { route: "key" } })).rejects.toThrow(
      "Paste OpenAI's API key to use GPT with a key.",
    );
    const bare = setup({
      claude: { route: "subscription", program: () => "/bin/claude" },
      gpt: { route: "off" },
    });
    await expect(bare.save({ claude: { route: "off" } })).rejects.toThrow(
      "Keep at least one AI on: Crosswise needs one to work.",
    );
    await expect(bare.save({ claude: { route: "bogus" as "off" } })).rejects.toThrow(
      "route must be subscription, key or off",
    );
    expect(() => readFileSync(join(dir, "start.json"))).toThrow();
    // The environment's side shows who decides it.
    expect((await ai.view()).sides[0]?.fixedBy).toBe("ANTHROPIC_API_KEY");
  });

  it("catches a pasted key that can't be right", () => {
    expect(checkKey("claude", ` ${ANTHROPIC}\n`)).toBe(ANTHROPIC);
    expect(() => checkKey("claude", OPENAI)).toThrow("That looks like an OpenAI key.");
    expect(() => checkKey("gpt", ANTHROPIC)).toThrow("That looks like an Anthropic key.");
    expect(() => checkKey("gpt", "sk-short")).toThrow("doesn't look like an API key");
    expect(() => checkKey("gpt", "sk-proj-0123 456789abcdefghij")).toThrow(
      "doesn't look like an API key",
    );
  });
});
