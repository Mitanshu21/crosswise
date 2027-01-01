import { useEffect, useState } from "react";

export const PROJECT_TABS = ["tasks", "chat", "changes", "terminal", "preview"] as const;
export type ProjectTab = (typeof PROJECT_TABS)[number];

/** Where the app is. Kept in the address after #, so Back and a saved link both work. */
export type Route =
  | { page: "home" }
  | { page: "needs" }
  | { page: "live" }
  | { page: "chats"; id?: string }
  | { page: "settings" }
  | { page: "phone" }
  | { page: "project"; folder: string; tab: ProjectTab; task?: string };

const decode = (part: string | undefined): string | undefined => {
  if (!part) return undefined;
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
};

export function parseRoute(hash: string): Route {
  const [page, ...rest] = hash.replace(/^#\/?/, "").split("/");
  switch (page) {
    case "needs":
    case "live":
    case "settings":
    case "phone":
      return { page };
    case "chats": {
      const id = decode(rest[0]);
      return id ? { page, id } : { page };
    }
    case "p": {
      const folder = decode(rest[0]);
      if (!folder?.startsWith("/")) return { page: "home" };
      const tab = PROJECT_TABS.find((t) => t === rest[1]) ?? "tasks";
      const task = tab === "tasks" ? decode(rest[2]) : undefined;
      return task ? { page: "project", folder, tab, task } : { page: "project", folder, tab };
    }
    default:
      return { page: "home" };
  }
}

export function routeHash(route: Route): string {
  switch (route.page) {
    case "home":
      return "#/";
    case "chats":
      return route.id ? `#/chats/${encodeURIComponent(route.id)}` : "#/chats";
    case "project":
      return `#/p/${encodeURIComponent(route.folder)}/${route.tab}${route.task ? `/${encodeURIComponent(route.task)}` : ""}`;
    default:
      return `#/${route.page}`;
  }
}

export const navigate = (route: Route) => {
  const hash = routeHash(route);
  if (location.hash !== hash) location.hash = hash;
};

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(location.hash));
  useEffect(() => {
    const read = () => setRoute(parseRoute(location.hash));
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  return route;
}

export const folderName = (folder: string) => folder.split("/").filter(Boolean).at(-1) ?? folder;
