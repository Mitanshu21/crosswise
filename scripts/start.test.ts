import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chooseModels, nodeTooOld, serveState, start, tailnetSelf, tokenFor } from "./start.mjs";

describe("the checks pnpm start makes", () => {
  it("needs Node 22.19 or newer", () => {
    expect(nodeTooOld("v22.18.0")).toBe(true);
    expect(nodeTooOld("v20.11.1")).toBe(true);
    expect(nodeTooOld("v22.19.0")).toBe(false);
    expect(nodeTooOld("v24.2.0")).toBe(false);
  });

  it("uses what you set, then an API key, then the CLI you're signed in to", () => {
    const none = { has: () => false, antProfile: false };
    const clis = { has: () => true, antProfile: false };
    expect(chooseModels({}, clis)).toEqual({
      set: { CROSSWISE_CLAUDE_CODE: "1", CROSSWISE_CODEX: "1" },
      lines: [
        "Claude: your Claude subscription, through Claude Code",
        "GPT: your ChatGPT plan, through Codex",
      ],
      missing: [],
    });
    expect(chooseModels({ ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k" }, clis).set).toEqual({
      CROSSWISE_AI_FIXED: "claude=ANTHROPIC_API_KEY,gpt=OPENAI_API_KEY",
    });
    expect(chooseModels({ CROSSWISE_CLAUDE_CODE: "0", CROSSWISE_CODEX: "0" }, clis).set).toEqual({
      CROSSWISE_AI_FIXED: "claude=CROSSWISE_CLAUDE_CODE,gpt=CROSSWISE_CODEX",
    });
    expect(
      chooseModels({ OPENAI_API_KEY: "k" }, { has: () => false, antProfile: true }).lines,
    ).toEqual([
      "Claude: the Anthropic API, with your ant sign-in",
      "GPT: the OpenAI API, with your key",
    ]);
    expect(
      chooseModels({}, { has: (name: string) => name === "codex", antProfile: false }),
    ).toEqual({
      set: { CROSSWISE_CODEX: "1", CROSSWISE_ONE_AI: "gpt" },
      lines: [
        "GPT: your ChatGPT plan, through Codex",
        expect.stringContaining("Only GPT is set up, so GPT reviews its own work"),
      ],
      missing: [],
    });
    const missing = chooseModels({}, none);
    expect(missing.set.CROSSWISE_ONE_AI).toBe("none");
    expect(missing.missing).toEqual([
      "Claude: install Claude Code and run claude auth login, or add an Anthropic API key in Settings.",
      "GPT: install Codex and run codex login, or add an OpenAI API key in Settings.",
    ]);
  });

  it("goes by the choice made in the app, under what the environment sets", () => {
    const clis = { has: () => true, antProfile: false };
    // Both CLIs are here, but the app said ChatGPT with a key, and no Claude.
    const picked = chooseModels(
      {},
      { ...clis, saved: { claude: "off", gpt: "key" }, keys: { openai: "sk-o" } },
    );
    expect(picked.set).toEqual({
      CROSSWISE_CODEX: "0",
      OPENAI_API_KEY: "sk-o",
      CROSSWISE_ONE_AI: "gpt",
    });
    expect(picked.lines[0]).toBe("GPT: the OpenAI API, with the key saved in the app");
    // A subscription is used as asked even before its CLI is installed, so the app can say so.
    expect(
      chooseModels({}, { has: () => false, antProfile: false, saved: { claude: "subscription" } })
        .set,
    ).toEqual({ CROSSWISE_CLAUDE_CODE: "1", CROSSWISE_ONE_AI: "claude" });
    // A key asked for but never saved leaves that side off, not on something else.
    expect(chooseModels({}, { ...clis, saved: { claude: "key", gpt: "off" } }).set).toEqual({
      CROSSWISE_ONE_AI: "none",
    });
    // Your own environment still wins, and the app is told so it doesn't offer a change.
    const env = chooseModels(
      { OPENAI_API_KEY: "sk-env", CROSSWISE_ONE_AI: "gpt" },
      { ...clis, saved: { claude: "subscription", gpt: "off" } },
    );
    expect(env.set).toEqual({
      CROSSWISE_AI_FIXED: "claude=CROSSWISE_ONE_AI,gpt=OPENAI_API_KEY",
      CROSSWISE_ONE_AI: "gpt",
    });
  });

  it("reads this machine's Tailscale name and owner", () => {
    const status = (patch: object) =>
      JSON.stringify({
        BackendState: "Running",
        Self: { DNSName: "Mac.tail1234.ts.net.", UserID: 7 },
        User: { "7": { LoginName: "mit@example.com" } },
        ...patch,
      });
    expect(tailnetSelf(status({}))).toEqual({
      name: "mac.tail1234.ts.net",
      login: "mit@example.com",
    });
    expect(tailnetSelf(status({ BackendState: "Stopped" })).error).toContain("isn't connected");
    expect(
      tailnetSelf(
        status({ Self: { DNSName: "ci.tail1234.ts.net.", UserID: 7, Tags: ["tag:ci"] } }),
      ),
    ).toEqual({ name: "ci.tail1234.ts.net", login: undefined });
    expect(tailnetSelf("").error).toContain("no status");
  });

  it("leaves a Serve port alone when it already shares something else", () => {
    const name = "mac.tail1234.ts.net";
    const target = "http://127.0.0.1:8787";
    const web = (handlers: object) =>
      JSON.stringify({
        TCP: { "443": { HTTPS: true } },
        Web: { [`${name}:443`]: { Handlers: handlers } },
      });
    expect(serveState("", name, 443, target)).toEqual({ state: "free" });
    expect(serveState("{}", name, 443, target)).toEqual({ state: "free" });
    expect(serveState(web({ "/": { Proxy: target } }), name, 443, target)).toEqual({
      state: "ours",
    });
    expect(serveState(web({ "/": { Proxy: "http://127.0.0.1:3000" } }), name, 443, target)).toEqual(
      {
        state: "taken",
        what: "it sends to http://127.0.0.1:3000",
      },
    );
    expect(
      serveState(web({ "/": { Proxy: target }, "/docs": { Path: "/srv" } }), name, 443, target)
        .state,
    ).toBe("taken");
    expect(
      serveState(
        JSON.stringify({ TCP: { "443": { TCPForward: "127.0.0.1:22" } } }),
        name,
        443,
        target,
      ).state,
    ).toBe("taken");
  });
});

describe("pnpm start", () => {
  let root: string;
  let home: string;
  let bin: string;
  let steps: string[];
  let runs: string[];
  let served:
    | { main: string; env: Record<string, string | undefined>; restart: () => unknown }
    | undefined;
  let logs: string[];
  let serveStatus: string;
  /** A Serve port whose `serve --bg` fails, as when Serve isn't enabled on the tailnet. */
  let serveFails: number | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "crosswise-start-"));
    home = join(root, "home");
    bin = join(root, "bin");
    for (const dir of ["apps/server/src", "apps/web/src", "packages/core/src", "home", "bin"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "pnpm-lock.yaml"), "");
    writeFileSync(join(root, "apps/server/src/main.ts"), "");
    for (const name of ["git", "claude", "codex", "tailscale"]) writeFileSync(join(bin, name), "");
    steps = [];
    runs = [];
    logs = [];
    served = undefined;
    serveStatus = "{}";
    serveFails = undefined;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const go = (argv: string[] = [], env: Record<string, string> = {}) =>
    start(argv, {
      root,
      home,
      env: { PATH: bin, ...env },
      nodeVersion: "v22.20.0",
      pnpm: ["pnpm"],
      log: (line: string) => logs.push(line),
      step: (_command: string, args: string[]) => {
        steps.push(args.join(" "));
        if (args[0] === "install") mkdirSync(join(root, "node_modules"), { recursive: true });
        if (args[0] === "build") {
          mkdirSync(join(root, "apps/server/dist"), { recursive: true });
          mkdirSync(join(root, "apps/web/dist"), { recursive: true });
          writeFileSync(join(root, "apps/server/dist/main.js"), "");
          writeFileSync(join(root, "apps/web/dist/index.html"), "");
        }
        return 0;
      },
      run: (_command: string, args: string[]) => {
        runs.push(args.join(" "));
        if (args[0] === "status") {
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: "mac.tail1234.ts.net.", UserID: 7 },
              User: { "7": { LoginName: "mit@example.com" } },
            }),
          };
        }
        if (args[0] === "serve" && args[1] === "status") {
          return serveStatus === "fails"
            ? { code: 1, stdout: "", stderr: "flag provided but not defined: -json" }
            : { code: 0, stdout: serveStatus, stderr: "" };
        }
        if (serveFails && args.join(" ").startsWith(`serve --bg --https=${serveFails}`)) {
          return {
            code: 1,
            stdout:
              "Serve is not enabled on your tailnet.\nTo enable, visit: https://login.tailscale.com/f/serve",
            stderr: "spawnSync tailscale ETIMEDOUT",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      serve: (main: string, env: Record<string, string | undefined>, restart: () => unknown) => {
        served = { main, env, restart };
      },
    });

  it("installs and builds a fresh clone, then only what changed", () => {
    expect(go()).toBeUndefined();
    expect(steps).toEqual(["install --frozen-lockfile", "build"]);
    expect(served?.main).toBe(join(root, "apps/server/dist/main.js"));
    expect(served?.env).toMatchObject({ CROSSWISE_CLAUDE_CODE: "1", CROSSWISE_CODEX: "1" });
    expect(served?.env.CROSSWISE_TOKEN).toBeUndefined();

    steps = [];
    go();
    expect(steps).toEqual([]);

    const later = new Date(Date.now() + 60_000);
    utimesSync(join(root, "apps/server/src/main.ts"), later, later);
    steps = [];
    go();
    expect(steps).toEqual(["build"]);

    utimesSync(join(root, "pnpm-lock.yaml"), later, later);
    steps = [];
    go();
    expect(steps).toEqual(["install --frozen-lockfile", "build"]);
  });

  it("restarts when the app asks, with what it saved, skipping the install and build", () => {
    expect(go(["--phone"])).toBeUndefined();
    expect(served?.env.CROSSWISE_RESTART).toBe("1");
    expect(served?.env.CROSSWISE_CODEX).toBe("1");
    const first = served;
    // The app saves a choice, then the server exits asking for a restart.
    writeFileSync(
      join(home, ".crosswise/start.json"),
      JSON.stringify({ phone: true, ai: { claude: "subscription", gpt: "off" } }),
    );
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(root, "apps/server/src/main.ts"), later, later);
    steps = [];
    expect(first?.restart()).toBeUndefined();
    expect(served).not.toBe(first);
    expect(steps).toEqual([]);
    expect(served?.env).toMatchObject({ CROSSWISE_CLAUDE_CODE: "1", CROSSWISE_ONE_AI: "claude" });
    expect(served?.env.CROSSWISE_CODEX).toBeUndefined();
    // Still on the phone, as remembered, though the restart passes no --phone.
    expect(served?.env.CROSSWISE_TAILSCALE).toBe("mac.tail1234.ts.net");
  });

  it("starts without the phone when a restart can't share it, rather than not at all", () => {
    expect(go(["--phone"])).toBeUndefined();
    serveStatus = "fails";
    expect(served?.restart()).toBeUndefined();
    expect(served?.env.CROSSWISE_TAILSCALE).toBeUndefined();
    expect(logs.at(-1)).toContain("Starting without phone access.");
  });

  it("starts with no AI, so the app can set one up, and says where", () => {
    rmSync(join(bin, "codex"));
    rmSync(join(bin, "claude"));
    expect(go()).toBeUndefined();
    expect(served?.env.CROSSWISE_ONE_AI).toBe("none");
    expect(logs.join("\n")).toContain(
      "No AI is set up yet. Open http://127.0.0.1:8787/#/settings to pick Claude, GPT or both, or:",
    );
    expect(go([], { OPENAI_API_KEY: "k" })).toBeUndefined();
    expect(served?.env.CROSSWISE_ONE_AI).toBe("gpt");
    expect(go(["--nope"])).toBe(1);
    expect(logs.at(-1)).toBe("Unknown option --nope. Try pnpm start --help.");
  });

  it("runs with one AI, saying what it costs and how to add the other", () => {
    rmSync(join(bin, "codex"));
    expect(go()).toBeUndefined();
    expect(served?.env).toMatchObject({ CROSSWISE_CLAUDE_CODE: "1", CROSSWISE_ONE_AI: "claude" });
    expect(served?.env.CROSSWISE_CODEX).toBeUndefined();
    expect(logs.join("\n")).toContain(
      "Only Claude is set up, so Claude reviews its own work in a fresh session: a same-AI review, which catches less than a second AI. To add GPT, install Codex and run codex login, or add an OpenAI API key in Settings.",
    );
    // Asked for with both there, only that one is used.
    writeFileSync(join(bin, "codex"), "");
    expect(go([], { CROSSWISE_ONE_AI: "gpt" })).toBeUndefined();
    expect(served?.env).toMatchObject({ CROSSWISE_CODEX: "1", CROSSWISE_ONE_AI: "gpt" });
    expect(served?.env.CROSSWISE_CLAUDE_CODE).toBeUndefined();
  });

  it("finds the Codex inside the ChatGPT app on a Mac", () => {
    rmSync(join(bin, "codex"));
    const app = join(home, "Applications/ChatGPT.app/Contents/Resources/codex-cli/bin");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "codex"), "");
    go([], { OPENAI_API_KEY: "k" }); // installs and builds first
    const mac = (platform: string) => {
      served = undefined;
      return start([], {
        root,
        home,
        platform,
        env: { PATH: bin },
        nodeVersion: "v22.20.0",
        log: (line: string) => logs.push(line),
        step: () => 0,
        serve: (main: string, env: Record<string, string | undefined>) => {
          served = { main, env };
        },
      });
    };
    expect(mac("linux")).toBeUndefined();
    expect(served?.env.CROSSWISE_ONE_AI).toBe("claude");
    expect(mac("darwin")).toBeUndefined();
    expect(served?.env.CROSSWISE_CODEX).toBe("1");
    expect(served?.env.CROSSWISE_ONE_AI).toBeUndefined();
  });

  it("refuses an old Node before touching anything", () => {
    const code = start([], {
      root,
      home,
      env: { PATH: bin },
      nodeVersion: "v20.0.0",
      log: (l: string) => logs.push(l),
    });
    expect(code).toBe(1);
    expect(logs[0]).toContain("Node 22.19 or newer");
  });

  it("opens it to the phone with one flag, and remembers", () => {
    expect(go(["--phone"])).toBeUndefined();
    expect(runs).toEqual([
      "status --json",
      "serve status --json",
      "serve --bg --https=443 http://127.0.0.1:8787",
      "serve --bg --https=8443 http://127.0.0.1:8788",
    ]);
    const token = readFileSync(join(home, ".crosswise/token"), "utf8").trim();
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    expect(statSync(join(home, ".crosswise/token")).mode & 0o777).toBe(0o600);
    expect(served?.env).toMatchObject({
      CROSSWISE_TAILSCALE: "mac.tail1234.ts.net",
      CROSSWISE_TAILSCALE_USERS: "mit@example.com",
      CROSSWISE_TOKEN: token,
      CROSSWISE_SERVE_SET: "1",
    });

    // Next time, with no flag: the same token, and Serve already shares it.
    serveStatus = JSON.stringify({
      Web: {
        "mac.tail1234.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } } },
        "mac.tail1234.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8788" } } },
      },
    });
    runs = [];
    logs = [];
    go();
    expect(runs).toEqual(["status --json", "serve status --json"]);
    expect(served?.env.CROSSWISE_TOKEN).toBe(token);
    // The token shows in the terminal only the time it's made.
    expect(logs.join("\n")).not.toContain(token);
    expect(logs.join("\n")).toContain("Access token: in ~/.crosswise/token.");
  });

  it("remembers another app port given with --phone", () => {
    go(["--phone"], { CROSSWISE_TAILSCALE_PORT: "8444" });
    expect(runs).toContain("serve --bg --https=8444 http://127.0.0.1:8787");
    runs = [];
    go();
    expect(runs).toContain("serve --bg --https=8444 http://127.0.0.1:8787");
    expect(served?.env.CROSSWISE_TAILSCALE_PORT).toBe("8444");
    go(["--phone"]);
    expect(served?.env.CROSSWISE_TAILSCALE_PORT).toBe("8444");
    go(["--phone"], { CROSSWISE_TAILSCALE_PORT: "443" });
    expect(readFileSync(join(home, ".crosswise/start.json"), "utf8")).not.toContain("port");
  });

  it("never takes over a Serve port something else uses", () => {
    serveStatus = JSON.stringify({
      Web: { "mac.tail1234.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
    });
    expect(go(["--phone"])).toBe(1);
    expect(logs.at(-1)).toContain("CROSSWISE_TAILSCALE_PORT=444");
    expect(runs.filter((r) => r.startsWith("serve --bg"))).toEqual([]);
    expect(served).toBeUndefined();
    expect(existsSync(join(home, ".crosswise/start.json"))).toBe(false);
  });

  it("changes nothing in Serve when it can't read Serve's settings", () => {
    serveStatus = "fails";
    expect(go(["--phone"])).toBe(1);
    expect(logs.at(-1)).toContain("flag provided but not defined");
    serveStatus = "not json";
    expect(go(["--phone"])).toBe(1);
    expect(runs.filter((r) => r.startsWith("serve --bg"))).toEqual([]);
    expect(served).toBeUndefined();
  });

  it("stops sharing with --no-phone, removing only its own Serve entries", () => {
    go(["--phone"]);
    serveStatus = JSON.stringify({
      Web: {
        "mac.tail1234.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } } },
        "mac.tail1234.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } } },
      },
    });
    runs = [];
    expect(go(["--no-phone"])).toBeUndefined();
    expect(runs).toEqual(["status --json", "serve status --json", "serve --https=443 off"]);
    expect(served?.env.CROSSWISE_TAILSCALE).toBeUndefined();
    runs = [];
    go();
    expect(runs).toEqual([]);
  });

  it("turns the phone on and off when the app asks with a restart, as the flags do", () => {
    expect(go()).toBeUndefined();
    mkdirSync(join(home, ".crosswise"), { recursive: true });
    expect(served?.env.CROSSWISE_RESTART_FILE).toBe(join(home, ".crosswise/restart.json"));
    writeFileSync(
      join(home, ".crosswise/restart.json"),
      JSON.stringify({ phone: true, port: 8444 }),
    );
    runs = [];
    expect(served?.restart()).toBeUndefined();
    expect(runs).toContain("serve --bg --https=8444 http://127.0.0.1:8787");
    expect(served?.env).toMatchObject({
      CROSSWISE_TAILSCALE: "mac.tail1234.ts.net",
      CROSSWISE_TAILSCALE_PORT: "8444",
    });
    // Used once, then gone, and remembered like --phone.
    expect(existsSync(join(home, ".crosswise/restart.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, ".crosswise/start.json"), "utf8"))).toMatchObject({
      phone: true,
      port: 8444,
    });
    serveStatus = JSON.stringify({
      Web: {
        "mac.tail1234.ts.net:8444": { Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } } },
      },
    });
    writeFileSync(join(home, ".crosswise/restart.json"), JSON.stringify({ phone: false }));
    runs = [];
    expect(served?.restart()).toBeUndefined();
    expect(runs).toContain("serve --https=8444 off");
    expect(served?.env.CROSSWISE_TAILSCALE).toBeUndefined();
  });

  it("takes back what it shared when a later port fails, and tells the app why", () => {
    expect(go()).toBeUndefined();
    mkdirSync(join(home, ".crosswise"), { recursive: true });
    serveFails = 8443;
    writeFileSync(join(home, ".crosswise/restart.json"), JSON.stringify({ phone: true }));
    runs = [];
    expect(served?.restart()).toBeUndefined();
    expect(runs).toContain("serve --bg --https=443 http://127.0.0.1:8787");
    expect(runs).toContain("serve --https=443 off");
    expect(served?.env.CROSSWISE_TAILSCALE).toBeUndefined();
    const error = JSON.parse(served?.env.CROSSWISE_PHONE_ERROR ?? "{}");
    // What Tailscale printed before it timed out, with its link, and the app's own next step.
    expect(error.message).toContain("https://login.tailscale.com/f/serve");
    expect(error.message).toContain("turn on phone access again");
    expect(
      existsSync(join(home, ".crosswise/start.json")) &&
        JSON.parse(readFileSync(join(home, ".crosswise/start.json"), "utf8")).phone,
    ).toBeFalsy();
  });

  it("offers the next port when the app's is taken", () => {
    expect(go()).toBeUndefined();
    mkdirSync(join(home, ".crosswise"), { recursive: true });
    serveStatus = JSON.stringify({
      Web: { "mac.tail1234.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
    });
    writeFileSync(join(home, ".crosswise/restart.json"), JSON.stringify({ phone: true }));
    expect(served?.restart()).toBeUndefined();
    expect(JSON.parse(served?.env.CROSSWISE_PHONE_ERROR ?? "{}")).toEqual({
      message: expect.stringContaining("Tailscale already shares port 443"),
      port: 444,
    });
  });

  it("keeps a token you set and the one it made", () => {
    const file = join(home, "t");
    expect(tokenFor({ CROSSWISE_TOKEN: "mine" }, file)).toEqual({ token: "mine", created: false });
    const made = tokenFor({}, file);
    expect(made.created).toBe(true);
    expect(tokenFor({}, file)).toEqual({ token: made.token, created: false });
  });
});
