import { createContext, useContext, useSyncExternalStore } from "react";
import type { State, Store } from "./store";

export const StoreContext = createContext<Store | null>(null);

/** Reads every project's git status again now, for example right after a push. */
export const GitRefreshContext = createContext<() => void>(() => {});

/** Restarts the live stream, for example after the person enters an access token. */
export const ReconnectContext = createContext<() => void>(() => {});

function useStoreInstance(): Store {
  const store = useContext(StoreContext);
  if (!store) throw new Error("useStore needs a StoreContext provider");
  return store;
}

export function useStore<T>(select: (state: State) => T): T {
  const store = useStoreInstance();
  return useSyncExternalStore(store.subscribe, () => select(store.getState()));
}

export const useDispatch = () => useStoreInstance().dispatch;
