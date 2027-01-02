import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { connect, takeTokenFromLink } from "./api";
import { ReconnectContext, StoreContext } from "./hooks";
import { createStore } from "./store";
import "./index.css";

takeTokenFromLink();
const store = createStore();
let stop = connect(store);
const reconnect = () => {
  stop();
  stop = connect(store);
};

// Installable on the phone: only over HTTPS or on this computer, where browsers allow it.
if (import.meta.env.PROD && isSecureContext && "serviceWorker" in navigator) {
  addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((error) => {
      console.warn("[crosswise] offline support is off:", error);
    });
  });
  // A tapped notification, while the app is open, opens its task here.
  navigator.serviceWorker.addEventListener("message", (event) => {
    const hash = (event.data as { open?: unknown } | null)?.open;
    if (typeof hash === "string" && hash.startsWith("#/")) location.hash = hash;
  });
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root");
createRoot(root).render(
  <StrictMode>
    <StoreContext.Provider value={store}>
      <ReconnectContext.Provider value={reconnect}>
        <App />
      </ReconnectContext.Provider>
    </StoreContext.Provider>
  </StrictMode>,
);
