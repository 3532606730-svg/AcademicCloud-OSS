import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.tsx";
import "./styles.css";
import "./product-shell.css";
import "./library-workbench.css";
import "./workbench-theme.css";
import "./theme.css";

const root = document.getElementById("root");

if (!root) {
  throw new Error("Application root element was not found");
}

createRoot(root).render(
  <StrictMode>
    <App workbench />
  </StrictMode>,
);
