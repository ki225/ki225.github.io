import { StrictMode } from "react";
import { BrowserRouter } from "react-router-dom";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App.tsx";

// Keep existing shared hash URLs working, including filters and section links.
const legacy = window.location.hash.match(
  /^#(\/(?:blog|categories|category)(?:[/?#].*)?|\/)$/,
);
if (legacy) {
  const url = new URL(legacy[1], window.location.origin);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  window.location.replace(url.href);
} else {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </StrictMode>,
  );
}
