import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { connect } from "./api";
import { ReconnectContext, StoreContext } from "./hooks";
import { createStore } from "./store";
import "./index.css";

const store = createStore();
let stop = connect(store);
const reconnect = () => {
  stop();
  stop = connect(store);
};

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
