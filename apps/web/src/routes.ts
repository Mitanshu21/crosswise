import { useEffect, useState } from "react";

/** "Chat" was a tab of its own; a project's chats now live on its Tasks tab, and old links go there. */
export const PROJECT_TABS = ["tasks", "changes", "terminal", "preview"] as const;
export type ProjectTab = (typeof PROJECT_TABS)[number];

/** Where the app is. Kept in the address after #, so Back and a saved link both work. */
export type Route =
  | { page: "home" }
  | { page: "needs" }
  | { page: "live" }
  | { page: "chats"; id?: string }
  | { page: "settings" }
  | { page: "phone" }
  | {
      page: "project";
      folder: string;
      tab: ProjectTab;
      /** A queued coding task, opened. */
      task?: string;
      /** A chat about the project, opened in place. */
      answer?: string;
    };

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
      if (tab === "tasks" && rest[2] === "a") {
        const answer = decode(rest[3]);
        return answer ? { page: "project", folder, tab, answer } : { page: "project", folder, tab };
      }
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
      return `#/p/${encodeURIComponent(route.folder)}/${route.tab}${
        route.answer
          ? `/a/${encodeURIComponent(route.answer)}`
          : route.task
            ? `/${encodeURIComponent(route.task)}`
            : ""
      }`;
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

/** Opens a chat where it lives: a project's chat inside its project, any other in Chats. */
export const openChat = (chat: { id: string; project?: string | undefined }) =>
  navigate(
    chat.project
      ? { page: "project", folder: chat.project, tab: "tasks", answer: chat.id }
      : { page: "chats", id: chat.id },
  );
