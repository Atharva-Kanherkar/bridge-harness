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
| W3 | CSS an earlier version kept apart from its theme is worn and edited as part of it (what leaves this Mac: R1) | `themes/tests.rs` |
| W4 | A shared page shows the picture and the CSS before the theme is added, and adding brings both | `SharedTheme.test.tsx`, `cloud/viewer/src/App.test.tsx` |
| W5 | The public list refuses a picture or CSS of one's own: in the dialog, in the core and in the cloud, for a new theme and a new version | `ShareTheme.test.tsx`, `cloud_sync/tests/theme_lists.rs`, `cloud/test/theme-lists.test.ts` |
| W6 | A team's picture is open to its admins only until the theme is approved, then to its members, never to anybody else | `cloud/test/theme-lists.test.ts` |
| W7 | A picture is a JPEG, PNG or WebP of 10 MB or less with the bytes its name says; any other is refused by the cloud and by the Mac that reads it | `cloud/test/theme-lists.test.ts`, `cloud_sync/tests/theme_lists.rs` |
| W8 | A theme never gets on a list without its picture | `cloud/test/theme-lists.test.ts`, `cloud_sync/tests/theme_lists.rs` |
| W9 | A picture counts once toward the owner's space. One no theme used for a day goes, with its bytes; one that waits, is listed or was removed stays | `cloud/test/theme-lists.test.ts` |
| W10 | Two accounts, for real: one shares a theme with a picture and CSS by link and to a team, the other gets the same theme | by hand, on a preview of the cloud |

## Added after review

| | What must hold | Where it is checked |
| --- | --- | --- |
| R1 | CSS that was saved while it stayed on this Mac stays there until the person says otherwise: no link, list, exported file or copy carries it unasked. Changing the CSS in the editor, or ticking the box in the Share dialog, says otherwise | `themes/tests.rs`, `cloud_sync/tests/theme_lists.rs`, `ShareTheme.test.tsx`, `ThemeEditor.test.tsx` |
| R2 | Opening the Share dialog changes nothing of a page that is there. It says when the page has an older version, and a press updates it. The CSS can be read in the dialog | `cloud_sync/tests/shared_themes.rs`, `ShareTheme.test.tsx` |
| R3 | Of the text of a theme only its checked picture is ever taken for an image to send. CSS that names `assets/...` sends nothing | `cloud_sync/tests/notes.rs` |
| R4 | A theme's own picture comes from the person's own notes only, with the ending its type has. Nothing is sent before everything here was checked, and an update goes to the list its listing is on | `cloud_sync/tests/theme_lists.rs`, `cloud_sync/tests/shared_themes.rs` |
| R5 | A theme's CSS sets no variable Bridge uses, set or not; nothing is `!important`; sizes are at most 32px; no border image and no lines through text; only known kinds of rules pass, declarations nested after a rule and the roots themselves included | `src/themes/wornCss.test.ts`, and by hand in Chromium and WebKit with hostile CSS |
| R6 | Every card that asks or warns inside the chat keeps its own look, and a message on its way looks like one that arrived | `src/components/AgentConversation.test.tsx` |
| R7 | A day's pictures are counted before anything is stored, also when they come at once. A picture sent again is not kept longer. Unused pictures have a limit of their own | `cloud/test/theme-lists.test.ts` |
| R8 | Bytes without a row are always collected, and a picture with a row never is. The sweep runs again after it failed | `cloud/test/theme-lists.test.ts` |
| R9 | The picture is there in the same step that lists the theme | `cloud/test/theme-lists.test.ts` |
| R10 | An app older than 1.137 does not pair, so it cannot save a theme without its CSS | `handshake.rs` |
| R11 | A theme with 64 KB of CSS can be shared and listed | `themes/share_tests.rs`, `cloud/test/theme-lists.test.ts`, `src/themes/shared.test.ts` |
| R12 | A picture from a list is read up to 10 MB, on a Mac that never synced too, and is what its name says | `cloud_sync/tests/theme_lists.rs` |
| R13 | A trial of a waiting theme is its own, and ends when the theme is decided about. The CSS field starts fresh for each theme. Pictures looked at do not pile up, and one that could not be read is asked for again | `ThemesPage.test.tsx`, `ThemeEditor.test.tsx`, `src/themes/pictures.test.ts` |

## Not in here

- The public list. Somebody would have to look at every picture first.
- Animations, and CSS for the rest of Bridge.
- CSS that an agent writes in a chat.
- The picture in a theme file: a file is text, so the picture goes beside it.
