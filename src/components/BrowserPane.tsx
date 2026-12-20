import { SimpleBrowser, type SimpleBrowserProps } from "./SimpleBrowser";

export function BrowserPane(browser: SimpleBrowserProps) {
  return <div className="relative h-full min-w-0">
    <SimpleBrowser {...browser} />
  </div>;
}
