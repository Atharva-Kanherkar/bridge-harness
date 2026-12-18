// oxlint-disable-next-line import/no-unassigned-import
import "./drawingAssets";
import { createRoot } from "react-dom/client";
import { followSystemTheme } from "../../admin/src/theme";
import { App } from "./App";
import { readBoot } from "./boot";
// oxlint-disable-next-line import/no-unassigned-import
import "./viewer.css";

followSystemTheme();
const root = document.getElementById("root");
if (root) createRoot(root).render(<App boot={readBoot()} />);
