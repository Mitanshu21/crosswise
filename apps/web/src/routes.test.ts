import { describe, expect, it } from "vitest";
import { parseRoute, type Route, routeHash } from "./routes";

describe("routes", () => {
  it("round-trips every page through the address", () => {
    const routes: Route[] = [
      { page: "home" },
      { page: "needs" },
      { page: "live" },
      { page: "settings" },
      { page: "chats" },
      { page: "chats", id: "t 1/é" },
      { page: "project", folder: "/Users/mit/code/my app", tab: "tasks" },
      { page: "project", folder: "/Users/mit/code/shop", tab: "tasks", task: "q-1" },
      { page: "project", folder: "/Users/mit/code/shop", tab: "tasks", answer: "c 1" },
      { page: "phone" },
      { page: "project", folder: "/code/shop", tab: "changes" },
      { page: "project", folder: "/code/shop", tab: "terminal" },
      { page: "project", folder: "/code/shop", tab: "preview" },
    ];
    for (const route of routes) expect(parseRoute(routeHash(route))).toEqual(route);
    expect(routeHash({ page: "project", folder: "/a/b", tab: "tasks" })).toBe("#/p/%2Fa%2Fb/tasks");
  });

  it("falls back to Home or the Tasks tab on an address it doesn't know", () => {
    expect(parseRoute("")).toEqual({ page: "home" });
    expect(parseRoute("#/nowhere")).toEqual({ page: "home" });
    // A folder must be a full path, and bad escapes don't throw.
    expect(parseRoute("#/p/relative/tasks")).toEqual({ page: "home" });
    expect(parseRoute("#/p/%E0%A4%A/tasks")).toEqual({ page: "home" });
    expect(parseRoute("#/p/%2Fcode/other")).toEqual({
      page: "project",
      folder: "/code",
      tab: "tasks",
    });
    // The Chat tab is gone: its old links open the project's Tasks tab, where its chats are.
    expect(parseRoute("#/p/%2Fcode/chat")).toEqual({
      page: "project",
      folder: "/code",
      tab: "tasks",
    });
    expect(parseRoute("#/p/%2Fcode/tasks/a/")).toEqual({
      page: "project",
      folder: "/code",
      tab: "tasks",
    });
    // Only the Tasks tab opens a task.
    expect(parseRoute("#/p/%2Fcode/changes/q1")).toEqual({
      page: "project",
      folder: "/code",
      tab: "changes",
    });
  });
});
