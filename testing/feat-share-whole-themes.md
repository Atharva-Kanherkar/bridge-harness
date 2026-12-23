# Test contract: share a theme whole, with its picture and CSS

A theme looks the same for whoever gets it. A link or a team's list carries its
picture and its CSS. The list for everyone takes neither, for now.

## What it does

- CSS is part of a theme, in the field T3 Code uses, so T3's themes open whole.
- A theme's CSS changes how the chat and the sidebar look. It loads nothing,
  hides and moves nothing, and never reaches a card that asks for something, a
  dialog or Settings. The editor names what Bridge left out.
- A shared page shows the theme with its picture and lets the reader read the
  CSS, in Bridge and in a browser, before anything is added.
- A team's or organization's list takes both. Its admin sees the picture, can
  read the CSS and can wear the theme before approving it. Until then nobody
  else can open the picture.
- Adding a theme stores the picture on this Mac, so it stays when the page or
  the list is gone.

## Criteria

| | What must hold | Where it is checked |
| --- | --- | --- |
| W1 | Both checkers give the same answer for CSS: no address, no import, no other spelling of one, 64 KB | `src/themes/check.test.ts`, `themes/check_tests.rs` |
| W2 | What reaches the page is a look, inside the chat and the sidebar only; what the check refuses reaches nothing | `src/themes/wornCss.test.ts`, and by hand in Chromium and WebKit |
| W3 | CSS an earlier version kept apart from its theme is read into it, and goes with the next change | `themes/tests.rs` |
| W4 | A shared page shows the picture and the CSS before the theme is added, and adding brings both | `SharedTheme.test.tsx`, `cloud/viewer/src/App.test.tsx` |
| W5 | The public list refuses a picture or CSS of one's own: in the dialog, in the core and in the cloud, for a new theme and a new version | `ShareTheme.test.tsx`, `cloud_sync/tests/theme_lists.rs`, `cloud/test/theme-lists.test.ts` |
| W6 | A team's picture is open to its admins only until the theme is approved, then to its members, never to anybody else | `cloud/test/theme-lists.test.ts` |
| W7 | A picture is a JPEG, PNG or WebP of 10 MB or less with the bytes its name says; any other is refused by the cloud and by the Mac that reads it | `cloud/test/theme-lists.test.ts`, `cloud_sync/tests/theme_lists.rs` |
| W8 | A theme never gets on a list without its picture | `cloud/test/theme-lists.test.ts`, `cloud_sync/tests/theme_lists.rs` |
| W9 | A picture counts once toward the owner's space. One no theme used for a day goes, with its bytes; one that waits, is listed or was removed stays | `cloud/test/theme-lists.test.ts` |
| W10 | Two accounts, for real: one shares a theme with a picture and CSS by link and to a team, the other gets the same theme | by hand, on a preview of the cloud |

## Not in here

- The public list. Somebody would have to look at every picture first.
- Animations, and CSS for the rest of Bridge.
- CSS that an agent writes in a chat.
- The picture in a theme file: a file is text, so the picture goes beside it.
