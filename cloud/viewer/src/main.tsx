import { createRoot } from "react-dom/client";
import { followSystemTheme } from "../../admin/src/theme";
import { App } from "./App";
import { readBoot } from "./boot";
// The stylesheet is a side effect by design: Vite turns it into a <link>.
// oxlint-disable-next-line import/no-unassigned-import
import "./viewer.css";

followSystemTheme();
const root = document.getElementById("root");
if (root) createRoot(root).render(<App boot={readBoot()} />);
