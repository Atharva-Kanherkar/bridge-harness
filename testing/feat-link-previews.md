# Test contract: every shared link has a good preview

Sent in WhatsApp, Slack, X or iMessage, no link of Bridge's shows a white card.

| | What must hold | Where it is checked |
| --- | --- | --- |
| L1 | A note's card has its title and summary over a scene, holds nothing else, and a page keeps its scene | `src/linkCard.test.ts` |
| L2 | It is there before the link can be copied; an upload that fails or hangs never blocks sharing | `src/linkCard.test.ts`, `ShareDialog.test.tsx` |
| L3 | A page published while no window was open gets its card after the next start, once | `src/linkCard.test.ts` |
| L4 | `/a/` shows the page's card only while its public link is on and counts, and never the token | `cloud/pages/test/meta-embed.test.ts` |
| L5 | A private page and an id that names nothing get the same card, with no title, summary, organization or author | `cloud/pages/test/meta-embed.test.ts` |
| L6 | An invite link shows a Bridge card and uses nothing up | `cloud/pages/test/meta-embed.test.ts`, `private-auth.test.ts` |
| L7 | Looking up a card is counted per address, and past the limit the page still opens | `cloud/pages/test/rate-limit.test.ts` |
