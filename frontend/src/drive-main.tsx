import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { DriveApp } from "./drive-app.tsx";
import "./drive.css";

const root = document.getElementById("root");
if (!root) throw new Error("Application root element was not found");

createRoot(root).render(<StrictMode><DriveApp /></StrictMode>);
