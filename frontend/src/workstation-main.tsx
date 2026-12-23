import "./window-frame.ts";
import { desktopHost } from "./desktop-host.ts";
import { localFontFamilies, unlistedFonts } from "./word-local-fonts.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.tsx";
import "./styles.css";
import "./product-shell.css";
import "./library-workbench.css";
import "./workbench-theme.css";
import "./theme.css";
import "./workstation-shell.css";

const host = desktopHost()?.workstation;
if (host?.kind==="workspace") {
  const stop=host.subscribeFontCheck?.(async names=>{
    const absent=new Set(unlistedFonts(names, await localFontFamilies()));
    return names.map(name=>!absent.has(name));
  });
  if (stop && import.meta.hot) import.meta.hot.dispose(stop);
}

const root = document.getElementById("root");

if (!root) throw new Error("Application root element was not found");

createRoot(root).render(<StrictMode><App workbench /></StrictMode>);
