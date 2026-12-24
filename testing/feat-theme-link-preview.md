# Test contract: a theme's link shows the theme

Sent in WhatsApp, Slack, X or iMessage, the link of a theme shows a new chat in
that theme, not the card every page has.

| | What must hold | Where it is checked |
| --- | --- | --- |
| P1 | The image has the theme's drawn colors and its picture, and both halves of a theme that has two | `src/themes/linkPicture.test.ts` |
| P2 | It holds only fixed words: no project, chat or name of the person's | `src/themes/linkPicture.test.ts` |
| P3 | It is 1200x630 and never over the 500 KB Bridge Cloud takes, with film grain and with plain noise | `src/themes/linkPicture.test.ts`, and drawn in Chromium and WebKit |
| P4 | It is there before the link can be copied, as chat apps keep the first one they see. If it cannot be sent, or takes over 8 seconds, the link is made all the same | `ShareTheme.test.tsx` |
| P5 | A link from before gets it when the dialog opens, and an updated page gets a new one | `ShareTheme.test.tsx` |
| P6 | Notes never puts the text card over it, and other pages keep the text card | `src/linkCard.test.ts` |
