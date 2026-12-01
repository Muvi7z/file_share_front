import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { ConfirmationProvider } from "./Confirmation";
import "./styles.css";
import "./night-library.css";
import "./liquid-glass.css";
import "./classic.css";
import "./admin-library.css";
import "./player.css";
import "./auth.css";
import "./settings-hub.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ConfirmationProvider><App /></ConfirmationProvider>
  </StrictMode>
);

if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}
