import ReactDOM from "react-dom/client";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "@fontsource-variable/source-serif-4/opsz.css";
import "@fontsource-variable/source-serif-4/opsz-italic.css";
import "@xterm/xterm/css/xterm.css";
import "katex/dist/katex.min.css";
import "./index.css";
import type { ReactNode } from "react";
import { App } from "./App";
import { TooltipProvider } from "@/components/ui/tooltip";
import { dismissBootSplash } from "./bootSplash";
import { installExternalLinkHandler } from "./externalLinks";
import { startOmarchyThemeSync } from "./omarchy";

installExternalLinkHandler();
startOmarchyThemeSync();

if ("__TAURI_INTERNALS__" in window) document.documentElement.dataset.tauri = "";

const params = new URLSearchParams(window.location.search);
const preview = params.get("preview");
const root = ReactDOM.createRoot(document.getElementById("root")!);
const mount = (node: ReactNode) => root.render(<TooltipProvider>{node}</TooltipProvider>);
if (import.meta.env.DEV && preview === "harness-subagents") {
  void import("./previews/HarnessSubagentsPreview").then(({ HarnessSubagentsPreview }) => {
    mount(<HarnessSubagentsPreview />);
    dismissBootSplash();
  });
} else if (import.meta.env.DEV && preview === "design-system") {
  void import("./previews/DesignSystemPreview").then(({ DesignSystemPreview }) => {
    mount(<DesignSystemPreview />);
    dismissBootSplash();
  });
} else if (import.meta.env.DEV && preview === "composer-row") {
  void import("./previews/ComposerRowPreview").then(({ ComposerRowPreview }) => {
    mount(<ComposerRowPreview />);
    dismissBootSplash();
  });
} else if (preview === "right-rail") {
  void import("./previews/RightRailPreview").then(({ RightRailPreview }) => {
    mount(<RightRailPreview />);
    dismissBootSplash();
  });
} else if (params.get("window") === "quick") {
  document.documentElement.dataset.surface = "quick";
  void Promise.all([import("./components/QuickPrompt"), import("./theme"), import("./omarchy")]).then(([{ QuickPrompt }, { followThemeAcrossWindows, applyTheme, applySkin, readThemePreference, readThemeSkin }, { onOmarchyTheme }]) => {
    const paint = () => { applySkin(readThemeSkin()); applyTheme(readThemePreference()); };
    paint();
    followThemeAcrossWindows();
    onOmarchyTheme(paint);
    mount(<QuickPrompt />);
    dismissBootSplash();
  });
} else if (params.get("window") === "meter") {
  document.documentElement.dataset.surface = "meter";
  void import("./components/meter/MeterPanel").then(({ MeterPanel }) => {
    mount(<MeterPanel />);
    dismissBootSplash();
  });
} else {
  mount(<App />);
  dismissBootSplash();
}
