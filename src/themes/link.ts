// The link behind **Add to Bridge** on the web page of a shared theme. The
// shell hands it to the app (src-tauri/src/launch.rs), and the core reads the
// page it names (src-tauri/bridge-core/src/themes/link.rs). It names a page and
// never a server, as any website can open one.

const LINK = /^bridge:\/\/theme\/(?:a\/art_[A-Za-z0-9]{24}|p\/pub_[A-Za-z0-9_-]{43})(?:\/[1-9]\d?)?$/;

export const isThemeLink = (link: string): boolean => LINK.test(link);

/** `page`: `a/<artifact id>` or `p/<public token>`. `number`: which theme of the page, from 1. Null when there is no such link. */
export function themeLink(page: string, number: number): string | null {
  const link = `bridge://theme/${page}${number > 1 ? `/${number}` : ""}`;
  return isThemeLink(link) ? link : null;
}
