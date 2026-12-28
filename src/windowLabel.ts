// Naming an attached window: pure, so the desktop and the phone name it alike.

type NamedWindow = { appName: string; windowTitle: string };

/** The window's title, or "" when it only repeats the app's name, as Bridge's own does. */
export function distinctTitle(window: NamedWindow): string {
  const title = window.windowTitle.trim();
  return title === window.appName.trim() ? "" : title;
}

/** "Safari · PAY-19 · Linear", or the app alone when the title adds nothing. */
export function windowLabel(window: NamedWindow): string {
  const title = distinctTitle(window);
  return title ? `${window.appName} · ${title}` : window.appName;
}
