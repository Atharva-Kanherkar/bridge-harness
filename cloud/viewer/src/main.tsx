// First: Excalidraw builds its font faces when its chunk loads, which can come
// before drawingCanvas's own import of this module runs, and the FontFace
// shim in here has to be in place by then.
// oxlint-disable-next-line import/no-unassigned-import
import "./drawingAssets";
import { createRoot } from "react-dom/client";
import { followSystemTheme } from "../../admin/src/theme";
import { App } from "./App";
import { readBoot } from "./boot";
// oxlint-disable-next-line import/no-unassigned-import -- loads the @font-face rules, exports nothing
import "@/fonts";
// The stylesheet is a side effect by design: Vite turns it into a <link>.
// oxlint-disable-next-line import/no-unassigned-import
import "./viewer.css";

followSystemTheme();
const root = document.getElementById("root");
if (root) createRoot(root).render(<App boot={readBoot()} />);
