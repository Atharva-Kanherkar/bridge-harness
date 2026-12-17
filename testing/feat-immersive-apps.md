# feat-immersive-apps

Apps open full screen, the way Settings does, and Agent Fleet's history rail
resizes and folds.

## Expectations

- I1. Opening any app (Terminals, Notes, Usage, Pulls, Reviews, Workflows,
  Trails, Projects, Mission Control, Store, Memory, the Work board, a personal
  app) hides the chat sidebar. It stays mounted, so its search and scroll
  survive the visit.
- I2. The app's title bar holds Home ("Back to chats") and the back/forward
  chevrons, at every window width. There is no "Open navigation" drawer button.
- I3. Home returns to the last chat on screen before the app, even after hopping
  between several apps. The sidebar is back.
- I4. ⌘B inside an app never toggles the hidden sidebar: in Notes it folds the
  page list, in Agent Fleet the history rail, elsewhere nothing.
- I5. Searching all chats from the launcher while in an app goes home first, so
  the search is visible.
- R1. The history rail has a separator that resizes it by drag and by arrow
  keys (Shift for bigger steps, Home/End for the bounds), clamped to 200-480 px,
  default 256, remembered across visits.
- R2. A double click on the separator restores the default width.
- R3. Dragging the edge in past 140 px folds the rail, the same state the toggle
  sets; reopening lands at the width the drag started from.
- R4. The rail's toggle is a panel icon with a tooltip naming ⌘B.

## Tests

- `src/App.test.tsx`: "opens every app full screen without the chat sidebar,
  with Home back to chats" (I1, I2, I3).
- `src/components/AgentFleet.test.tsx`: keyboard resize + persistence (R1),
  drag/double click/fold (R2, R3), toggle request (I4 for Agent Fleet).
