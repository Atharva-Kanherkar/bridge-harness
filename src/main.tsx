import ReactDOM from "react-dom/client";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
// Notes pages read in Source Serif; a subset loads only once a page draws in it.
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
// Inert outside Tauri and on any desktop without Omarchy.
startOmarchyThemeSync();

if ("__TAURI_INTERNALS__" in window) document.documentElement.dataset.tauri = "";

const params = new URLSearchParams(window.location.search);
const preview = params.get("preview");
const root = ReactDOM.createRoot(document.getElementById("root")!);
// Every window shares one tooltip group, so once a tooltip has shown, the next
// control the pointer reaches shows its own at once instead of waiting again.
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
} else if (import.meta.env.DEV && preview === "themes") {
  void import("./previews/ThemesPreview").then(({ ThemesPreview }) => {
    mount(<ThemesPreview />);
    dismissBootSplash();
  });
} else if (preview === "right-rail") {
  void import("./previews/RightRailPreview").then(({ RightRailPreview }) => {
    mount(<RightRailPreview />);
    dismissBootSplash();
  });
} else if (params.get("window") === "quick") {
  // The floating quick prompt (bridge-deck --quick). Like the meter, it must
  // not mount App: it is one composer that hands its text to the main window.
  document.documentElement.dataset.surface = "quick";
  void Promise.all([import("./components/QuickPrompt"), import("./theme"), import("./omarchy")]).then(([{ QuickPrompt }, { followThemeAcrossWindows, applyTheme, applySkin, readThemePreference, readThemeSkin }, { onOmarchyTheme }]) => {
    const paint = () => { applySkin(readThemeSkin()); applyTheme(readThemePreference()); };
    paint();
    followThemeAcrossWindows();
    // The Omarchy palette arrives after boot and on every theme switch.
    onOmarchyTheme(paint);
    mount(<QuickPrompt />);
    dismissBootSplash();
  });
} else if (params.get("window") === "meter") {
  // The menu-bar meter runs in its own borderless window off the same bundle.
  // It must not mount App: that would boot a second copy of the whole desktop
  // shell — its polling, its subscriptions, its state — behind a 360pt panel.
  document.documentElement.dataset.surface = "meter";
  void import("./components/meter/MeterPanel").then(({ MeterPanel }) => {
    mount(<MeterPanel />);
    dismissBootSplash();
  });
} else {
  mount(<App />);
  dismissBootSplash();
}
