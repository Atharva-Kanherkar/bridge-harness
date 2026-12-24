# Test contract: pictures behind Bridge, and a Themes page

Themes get a place of their own, a picture behind the window, and one way to
share. The numbers are the acceptance criteria.

## What it does

- Settings has a **Themes** page: describe a look and start a chat with it,
  start from a picture, or browse what Bridge, people, a team and VS Code offer.
- Clicking a theme only shows it, on all of Bridge. A bar on top puts it back
  or keeps it. The New chat screen points to the page once.
- A theme can have one picture. Six dark scenes ship with Bridge: Monochrome,
  Blue, Purple, Pink, Red and Orange. Monochrome is on until another is chosen.
  Pictures of scenes that no longer ship as themes stay for copies of them.
- A person adds a picture of their own. Bridge takes colors from it, and the
  person sets how dark, blurred and covered it is and which part stays in view.
- A chat draws a scene as HTML. Bridge renders it once, keeps the still
  picture, never the page, and hands the picture back so the chat can judge it.
- One Share button offers a link, a team and everyone, and says beforehand which
  of them is not possible and why.
- Whoever publishes a theme is named with it if they want to be.

## Criteria

| | What must hold | Where it is checked |
| --- | --- | --- |
| P1 | Text on a panel has at least 4.5 to 1 on any picture, black or white in every spot, however thin the person makes the panel | `src/themes/picture.test.ts` |
| P2 | Both checkers give the same answer for every picture field; a picture is a scene of Bridge's or a stored file, never an address | `src/themes/check.test.ts`, `themes/check_tests.rs` |
| P3 | Trying a theme writes nothing; keeping it is one more click; a failure is said and changes nothing | `ThemesPage.test.tsx`, `App.themes.test.tsx`, `trying.test.ts` |
| P4 | Only the picture of a scene is kept. The page gets no network, and the database is free while it is drawn | `themes/draft_tests.rs` |
| P5 | A scene with words, an error or an endless loop is refused with what to do; without a browser the colors are drafted and the chat is told | `themes/draft_tests.rs` |
| P6 | A person's own picture never reaches the public list (a team's may have it: `feat-share-whole-themes.md`): refused in the dialog, in the core and in the cloud | `ShareTheme.test.tsx`, `cloud_sync/tests/theme_lists.rs`, `cloud/test/theme-lists.test.ts` |
| P7 | A shared page's picture is copied to the reader; without it nothing is added | `SharedTheme.test.tsx` |
| P8 | A name is shown only when it was asked for, never an address, and goes when it is no longer wanted | `cloud/test/theme-lists.test.ts`, `ShareTheme.test.tsx` |
| P9 | Opening Share lets nobody in. A way an organization has turned off says so before anything is pressed | `ShareTheme.test.tsx` |
| P10 | Describing a look fills a new chat and sends nothing | `App.themes.test.tsx` |
| P11 | The hint shows once, and never to somebody with a theme on | `ThemesHint.test.tsx` |
| P12 | The theme evals pass again with the changed tools: E1 to E3 of `feat-themes-evals.md` | by hand |
| P13 | A T3 Code theme opens together with the picture beside it, undimmed; a file that is no theme keeps no picture | `ThemeEditor.test.tsx` |
| P14 | The dock beside the chat shows the picture through glass, like the overview card. Over the chat, in a narrow window, it stays solid. The terminal, code and an open web page stay solid too | `SessionDock.test.tsx` |
| P15 | The shade lies on the spots of the picture it was made for, on every screen: a page entrance leaves no transform behind, and dialogs in the page keep their place | `designSystem.test.ts`; by hand in WebKit and Chromium: all six scenes, and black and white stripes 12, 60 and 200 px wide in light and dark, at least 4.5 to 1 on the dock and the overview card |

## Not in here

- Moving pictures. A still one costs nothing while Bridge is used.
- The public list for a person's own pictures: somebody would have to look at
  every picture first.
- A setting for organizations that allows lists but not public links.
