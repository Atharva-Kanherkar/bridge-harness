import { createRoot } from "react-dom/client";
import { App } from "./App";
import { readConfig } from "./config";
import { followSystemTheme } from "./theme";
import "./console.css";

followSystemTheme();
const root = document.getElementById("root");
if (root) createRoot(root).render(<App config={readConfig()} />);
