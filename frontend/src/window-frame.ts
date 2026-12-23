import { desktopHost } from "./desktop-host.ts";
import "./window-frame.css";

// On Windows the desktop leaves the title row to the page. Pages without the workstation's row get a plain one.
const host = desktopHost()?.workstation;
if (host?.kind === "workspace" && host.menu) document.documentElement.dataset.windowFrame = "page";
