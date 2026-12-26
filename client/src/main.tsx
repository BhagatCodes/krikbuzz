import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

/**
 * Install the offline shell (PWA).
 *
 * Production only: in dev the Vite server rewrites modules on every change and
 * a service worker would happily serve a stale copy. Registration failure is
 * non-fatal - the app works fully without it.
 */
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((err) => {
      console.warn("[pwa] service worker not registered:", err);
    });
  });
}
